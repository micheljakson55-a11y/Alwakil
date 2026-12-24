// WhatsApp/Telegram foundations: dormant honesty, webhook
// verification, send refusal without config/approval.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { publicConfig } from "../functions/api/config.js";
import {
  publicMessagingConfig, sendTelegramText, sendWhatsAppText,
  verifyTelegramWebhook, verifyWhatsAppHandshake,
  verifyWhatsAppSignature,
} from "../functions/_connectors/messaging.js";
import { handleWhatsAppWebhook }
  from "../functions/api/connectors/whatsapp.js";
import { handleTelegramWebhook }
  from "../functions/api/connectors/telegram.js";
import { nextOccurrence } from "../functions/_schedules.js";
import { nextScheduleOccurrence } from "../tasks-worker/src/index.js";
import { classifyRequest } from "../functions/_agent/unified.js";

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const WA_ENV = {
  WHATSAPP_ACCESS_TOKEN: "wa-token-secret",
  WHATSAPP_PHONE_NUMBER_ID: "123456",
  WHATSAPP_VERIFY_TOKEN: "verify-me-please",
  WHATSAPP_APP_SECRET: "app-secret-value",
};
const TG_ENV = {
  TELEGRAM_BOT_TOKEN: "123:bot-token-secret",
  TELEGRAM_WEBHOOK_SECRET: "tg-webhook-secret",
};

test("dormant by default; public config exposes booleans only", async () => {
  assert.deepEqual(publicMessagingConfig({}),
    { whatsapp: { enabled: false, official: true },
      telegram: { enabled: false, official: true } });
  const c = publicConfig({ ...WA_ENV, ...TG_ENV });
  assert.equal(c.connectors.whatsapp.enabled, true);
  assert.equal(c.connectors.telegram.enabled, true);
  const text = JSON.stringify(c);
  for (const secret of ["wa-token-secret", "app-secret-value",
    "bot-token-secret", "tg-webhook-secret", "verify-me-please"]) {
    assert.ok(!text.includes(secret), secret);
  }
  const wa = await handleWhatsAppWebhook({
    request: new Request("https://alwakil.pages.dev/api/connectors/whatsapp"),
    env: {} });
  assert.equal(wa.status, 503);
  const tg = await handleTelegramWebhook({
    request: new Request("https://alwakil.pages.dev/api/connectors/telegram",
      { method: "POST", body: "{}" }),
    env: {} });
  assert.equal(tg.status, 503);
});

test("whatsapp handshake + signature; telegram secret header", async () => {
  const url = new URL("https://alwakil.pages.dev/api/connectors/whatsapp" +
    "?hub.mode=subscribe&hub.verify_token=verify-me-please&hub.challenge=42");
  assert.equal(verifyWhatsAppHandshake(WA_ENV, url), "42");
  url.searchParams.set("hub.verify_token", "wrong");
  assert.equal(verifyWhatsAppHandshake(WA_ENV, url), null);

  const body = JSON.stringify({ entry: [] });
  const key = await crypto.subtle.importKey("raw",
    new TextEncoder().encode(WA_ENV.WHATSAPP_APP_SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key,
    new TextEncoder().encode(body));
  const hex = [...new Uint8Array(mac)]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
  assert.equal(await verifyWhatsAppSignature(WA_ENV, body, `sha256=${hex}`),
    true);
  assert.equal(await verifyWhatsAppSignature(WA_ENV, body, "sha256=00"),
    false);
  const ok = await handleWhatsAppWebhook({
    request: new Request("https://alwakil.pages.dev/api/connectors/whatsapp",
      { method: "POST", body,
        headers: { "x-hub-signature-256": `sha256=${hex}` } }),
    env: WA_ENV });
  assert.equal(ok.status, 200);

  const req = (secret) => new Request(
    "https://alwakil.pages.dev/api/connectors/telegram",
    { method: "POST", body: "{}",
      headers: { "x-telegram-bot-api-secret-token": secret } });
  assert.equal(verifyTelegramWebhook(TG_ENV, req("tg-webhook-secret")), true);
  assert.equal(verifyTelegramWebhook(TG_ENV, req("nope")), false);
  assert.equal((await handleTelegramWebhook(
    { request: req("tg-webhook-secret"), env: TG_ENV })).status, 200);
});

test("sending refuses without configuration or approval", async () => {
  await assert.rejects(sendWhatsAppText({}, { to: "9665", text: "hi",
    approved: true }), /whatsapp_not_configured/);
  await assert.rejects(sendTelegramText({}, { chatId: 1, text: "hi",
    approved: true }), /telegram_not_configured/);
  await assert.rejects(sendWhatsAppText(WA_ENV, { to: "9665", text: "hi" }),
    /approval_required/);
  await assert.rejects(sendTelegramText(TG_ENV, { chatId: 1, text: "hi",
    approved: "yes" }), /approval_required/);
  const sent = await sendTelegramText(TG_ENV,
    { chatId: 1, text: "hi", approved: true },
    async () => Response.json({ ok: true, result: { message_id: 7 } }));
  assert.equal(sent.messageId, 7);
});

test("recurrence interval phase survives missed runs (both copies)", () => {
  const daily = { recurrence: "daily", interval: 2, timezone: "Asia/Riyadh",
    localDateTime: "2026-01-01T09:00:00",
    nextRunAt: "2026-01-01T06:00:00.000Z" };
  // Missed Jan 3; asking on Jan 2 must give Jan 3, not Jan 4.
  const after = Date.parse("2026-01-02T06:00:00Z");
  assert.equal(nextOccurrence(daily, after).toISOString(),
    "2026-01-03T06:00:00.000Z");
  assert.equal(nextScheduleOccurrence(daily, after).toISOString(),
    "2026-01-03T06:00:00.000Z");
  const monthly = { recurrence: "monthly", interval: 2,
    timezone: "Asia/Riyadh", localDateTime: "2026-01-15T09:00:00",
    nextRunAt: "2026-01-15T06:00:00.000Z" };
  const feb = Date.parse("2026-02-20T06:00:00Z");
  assert.equal(nextOccurrence(monthly, feb).toISOString(),
    "2026-03-15T06:00:00.000Z");
  assert.equal(nextScheduleOccurrence(monthly, feb).toISOString(),
    "2026-03-15T06:00:00.000Z");
});

test("sensitive connected actions route to approval; creates stay direct", () => {
  for (const text of ["احذف المسودات غير اللازمة في Gmail",
    "أرسل إيميل إلى فلان", "عدّل موعد الاجتماع", "احذف ملف notes من Drive",
    "Delete my Gmail drafts", "Reschedule the meeting event"]) {
    const c = classifyRequest({ text });
    assert.equal(c.requiresApproval, true, text);
    assert.equal(c.background, true, text);
  }
  for (const text of ["أنشئ مسودة إيميل لفلان", "أضف موعد اجتماع بكرة",
    "لخّص آخر رسائل بريدي في Gmail"]) {
    assert.equal(classifyRequest({ text }).requiresApproval, false, text);
  }
});

test("docs/UI wiring: dormant messaging rows, decisions documented", () => {
  const ui = read("account-sync.js") + read("i18n.js");
  assert.match(ui, /connectorWhatsApp/);
  assert.match(ui, /connectorMessagingSoon/);
  assert.ok(!ui.includes("WHATSAPP_ACCESS_TOKEN"));
  assert.ok(!ui.includes("TELEGRAM_BOT_TOKEN"));
  const doc = read("docs/messaging-connectors-setup.md");
  assert.match(doc, /BotFather/);
  assert.match(doc, /Secret/);
  const decisions = read("docs/agent-patterns-and-decisions.md");
  assert.match(decisions, /Muse/);
  assert.match(decisions, /Approval tiers/);
});
