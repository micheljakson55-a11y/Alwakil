import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  isExplicitRememberRequest, parseRememberRequest, tryStoreExplicitMemory,
} from "../functions/_agent/memory-fallback.js";
import { memoryFlushCandidates } from "../functions/_memory-substrate.js";
import { listMemories } from "../functions/_db.js";

// Hark #72: "Remember my favorite food is kabsa" was confirmed in
// chat but not stored (memory panel 0); Arabic «تذكر أن…» was stored
// verbatim as the instruction. Explicit remember requests now store
// normalized facts deterministically before any model runs, and the
// confirmation exists only after the store succeeded.

const GID = "guest-memory-72";
function mockKv() {
  const store = new Map();
  return {
    store,
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async put(k, v) { store.set(k, String(v)); },
    async delete(k) { store.delete(k); },
  };
}
const msg = (content) => [{ role: "user", content }];

test("parse: acceptance prompts normalize to facts, ar + en", () => {
  assert.deepEqual(
    parseRememberRequest("Remember my favorite food is kabsa").facts,
    [{ text: "Favorite food: kabsa", kind: "preference", key: "favorite-food" }]);
  assert.deepEqual(
    parseRememberRequest("تذكر أن لوني المفضل هو الأخضر وأن اسم قطتي لؤلؤة").facts,
    [
      { text: "لوني المفضل: الأخضر", kind: "preference", key: "favorite-color" },
      { text: "اسم قطتي: لؤلؤة", kind: "fact", key: "cat-name" },
    ]);
  assert.equal(parseRememberRequest("احفظ أن اسمي عبدالرحمن").facts[0].text,
    "الاسم: عبدالرحمن");
  assert.equal(parseRememberRequest("Please note that I live in Jeddah").facts[0].text,
    "I live in Jeddah");
  assert.equal(parseRememberRequest("Remember that I like coffee").facts[0].kind,
    "preference");
});

test("parse: non-store messages fall through to chat", () => {
  for (const t of [
    "remember to call mom", "Do you remember my name?",
    "ما هو سعر الذهب اليوم؟", "تذكر أن تتصل بأمي غدًا",
    "لا تتذكر هذا", "Remember when we met?",
  ]) assert.equal(parseRememberRequest(t), null, t);
  assert.equal(isExplicitRememberRequest(msg("كم سعر الذهب؟")), false);
  assert.equal(isExplicitRememberRequest(msg("تذكر أني أحب القهوة")), true);
});

test("store: English acceptance 5/5, one deduped entry", async () => {
  const env = { FATEEN_KV: mockKv() };
  for (let i = 0; i < 5; i++) {
    const out = await tryStoreExplicitMemory({
      env, guestId: GID, messages: msg("Remember my favorite food is kabsa"),
    });
    assert.equal(out.saved, true);
    assert.match(out.text, /memory/i);
    assert.equal(out.memories[0].text, "Favorite food: kabsa");
  }
  const all = await listMemories(env, GID);
  assert.equal(all.length, 1);
  assert.equal(all[0].source, "user");
});

test("store: Arabic multi-fact, changed value supersedes by key", async () => {
  const env = { FATEEN_KV: mockKv() };
  const out = await tryStoreExplicitMemory({
    env, guestId: GID,
    messages: msg("تذكر أن لوني المفضل هو الأخضر وأن اسم قطتي لؤلؤة"),
  });
  assert.equal(out.saved, true);
  assert.match(out.text, /حفظت في الذاكرة/);
  assert.doesNotMatch(out.text, /تذكر أن/);
  assert.equal((await listMemories(env, GID)).length, 2);

  await tryStoreExplicitMemory({
    env, guestId: GID, messages: msg("تذكر أن لوني المفضل هو الأزرق"),
  });
  const all = await listMemories(env, GID);
  assert.equal(all.length, 2, "favorite color superseded, not duplicated");
  assert.ok(all.some((m) => m.text === "لوني المفضل: الأزرق"));
});

test("store: honest failure, secrets never stored or confirmed", async () => {
  const noKv = await tryStoreExplicitMemory({
    env: {}, guestId: GID, messages: msg("Remember my favorite food is kabsa"),
  });
  assert.equal(noKv.saved, false);
  assert.match(noKv.text, /couldn't save/i);
  assert.doesNotMatch(noKv.text, /^Saved/);

  const env = { FATEEN_KV: mockKv() };
  const secret = await tryStoreExplicitMemory({
    env, guestId: GID, messages: msg("Remember my password is hunter2"),
  });
  assert.equal(secret.saved, false);
  assert.equal(secret.reason, "sensitive");
  assert.equal((await listMemories(env, GID)).length, 0);

  const arSecret = await tryStoreExplicitMemory({
    env, guestId: GID, messages: msg("احفظ كلمة المرور الخاصة بي 123456"),
  });
  assert.equal(arSecret.saved, false);
  assert.equal((await listMemories(env, GID)).length, 0);

  assert.equal(await tryStoreExplicitMemory({
    env, guestId: GID, messages: msg("كم سعر الذهب اليوم؟"),
  }), null);
});

test("flush candidates are normalized facts, deduped", () => {
  const out = memoryFlushCandidates([
    { role: "user", content: "تذكر أن لوني المفضل هو الأخضر" },
    { role: "assistant", content: "حفظت" },
    { role: "user", content: "Remember my favorite food is kabsa" },
  ], [{ text: "Favorite food: kabsa" }]);
  assert.deepEqual(out, ["لوني المفضل: الأخضر"]);
});

test("wiring: chat stores before background/model routing", () => {
  const chat = readFileSync(
    new URL("../functions/api/chat.js", import.meta.url), "utf8");
  assert.match(chat, /tryStoreExplicitMemory/);
  assert.ok(chat.indexOf("tryStoreExplicitMemory({") <
    chat.indexOf("const backgroundAck"),
    "memory intercept must run before background creation");
  assert.ok(chat.indexOf("tryStoreExplicitMemory({") <
    chat.indexOf("if (agentEnabled && parsed.stream)"),
    "memory intercept must run before the agent route");
});
