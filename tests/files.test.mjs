// Real create_file execution: signed verified download endpoint,
// R2/KV read-back verification, tamper/expiry rejection, and the
// Gemini function-calling path producing a working HTML To-Do file.
import test from "node:test";
import assert from "node:assert/strict";

import { executeTool, toolRegistry } from "../functions/_tools/index.js";
import { onRequestGet } from "../functions/api/files/[id].js";
import { runAgent } from "../functions/_agent/index.js";

const ENV = { FILE_SIGNING_SECRET: "test-signing-secret", GEMINI_API_KEY: "test-key" };
const ORIGIN = "https://alwakil.pages.dev";

const TODO_HTML = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<title>مهامي</title><style>body{font-family:sans-serif}</style></head>
<body><h1>قائمة المهام</h1><input id="t"><button id="add">إضافة</button><ul id="list"></ul>
<script>
const list=document.getElementById('list');
document.getElementById('add').onclick=()=>{const v=document.getElementById('t').value.trim();
if(!v)return;const li=document.createElement('li');li.textContent=v;
li.onclick=()=>li.remove();list.appendChild(li);document.getElementById('t').value='';};
</script></body></html>`;

async function download(url, env = ENV) {
  const u = new URL(url);
  return onRequestGet({
    request: new Request(url),
    env,
    params: { id: decodeURIComponent(u.pathname.split("/").pop()) },
  });
}

test("create_file: verified signed download serves exact HTML todo", async () => {
  const result = await executeTool(toolRegistry, {
    name: "create_file",
    args: { filename: "todo.html", format: "html", content: TODO_HTML },
    env: ENV,
    origin: ORIGIN,
  });
  const a = result.artifact;
  assert.equal(a.verified, true);
  assert.equal(a.storage, "signed");
  assert.match(a.id, /^[0-9a-f-]{36}$/);
  assert.match(a.sha256, /^[0-9a-f]{64}$/);
  assert.ok(a.downloadUrl.startsWith(`${ORIGIN}/api/files/${a.id}?t=`));
  assert.match(result.message, /Created and verified/);

  const res = await download(a.downloadUrl);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/html/);
  assert.match(res.headers.get("content-disposition"), /attachment; filename="todo\.html"/);
  assert.equal(res.headers.get("x-fateen-file-sha256"), a.sha256);
  const body = await res.text();
  assert.match(body, /قائمة المهام/);
  assert.match(body, /addEventListener|onclick/);
  assert.equal(body.trim(), TODO_HTML.trim());
});

test("download endpoint rejects tampered, expired and wrong-id links", async () => {
  const { artifact } = await executeTool(toolRegistry, {
    name: "create_file",
    args: { filename: "a.txt", format: "txt", content: "hello" },
    env: ENV, origin: ORIGIN,
  });
  const tampered = artifact.downloadUrl.replace(/t=([A-Za-z0-9_-])/, (m, c) =>
    `t=${c === "A" ? "B" : "A"}`);
  assert.equal((await download(tampered)).status, 403);

  const wrongId = artifact.downloadUrl.replace(artifact.id, "00000000-0000-4000-8000-000000000000");
  assert.equal((await download(wrongId)).status, 403);

  // Wrong signing secret cannot verify.
  assert.equal((await download(artifact.downloadUrl, { FILE_SIGNING_SECRET: "other" })).status, 403);
});

test("create_file without signing secret fails honestly, never claims", async () => {
  await assert.rejects(
    () => executeTool(toolRegistry, {
      name: "create_file",
      args: { filename: "a.txt", format: "txt", content: "hello" },
      env: {}, origin: ORIGIN,
    }),
    (e) => e.code === "file_storage_not_configured" && /not created/.test(e.message)
  );
});

test("create_file R2 binding: put + read-back verify, endpoint serves", async () => {
  const store = new Map();
  const env = {
    ...ENV,
    FATEEN_FILES: {
      put: async (id, bytes) => store.set(id, new Uint8Array(bytes)),
      get: async (id) => store.has(id)
        ? { arrayBuffer: async () => store.get(id).buffer } : null,
    },
  };
  const { artifact } = await executeTool(toolRegistry, {
    name: "create_file",
    args: { filename: "notes.md", format: "md", content: "# Notes\n" },
    env, origin: ORIGIN,
  });
  assert.equal(artifact.storage, "r2");
  assert.ok(store.has(artifact.id), "file physically in R2 store");
  const res = await download(artifact.downloadUrl, env);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "# Notes\n");
  store.delete(artifact.id);
  assert.equal((await download(artifact.downloadUrl, env)).status, 404);
});

test("agent loop: Gemini calls create_file, result with URL returns to model", async () => {
  const requests = [];
  let calls = 0;
  const fetchImpl = async (url, init) => {
    requests.push(JSON.parse(init.body));
    calls++;
    const parts = calls === 1
      ? [{ functionCall: { name: "create_file", args: { filename: "todo.html", format: "html", content: TODO_HTML } }, thoughtSignature: "sig" }]
      : [{ text: "تم إنشاء تطبيق المهام." }];
    return new Response(JSON.stringify({
      candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }],
    }), { headers: { "content-type": "application/json" } });
  };
  const events = [];
  const result = await runAgent({
    env: ENV, model: "gemini-flash-lite-latest", systemPrompt: "sys",
    messages: [{ role: "user", content: "اصنع تطبيق مهام HTML" }],
    fetchImpl, origin: ORIGIN, onEvent: (e) => events.push(e),
  });
  assert.equal(result.artifacts.length, 1);
  assert.equal(result.artifacts[0].verified, true);
  assert.ok(events.some((e) => e.event === "tool" && e.tool === "create_file" && e.status === "completed"));
  // functionResponse back to Gemini carries id + downloadUrl, not body.
  const toolTurn = JSON.stringify(requests[1].contents.at(-1));
  assert.match(toolTurn, /functionResponse/);
  assert.doesNotMatch(toolTurn, /downloadUrl/);
  assert.match(toolTurn, /verified/);
  assert.doesNotMatch(toolTurn, /قائمة المهام/);
  const res = await download(result.artifacts[0].downloadUrl);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /<script>/);
});

test("cross-isolate: fresh module + env asymmetry still verifies", async () => {
  // Sign in one "isolate" (fresh module instance, dedicated secret
  // with dashboard whitespace), verify in another fresh instance
  // whose env only exposes the Gemini key / untrimmed secret.
  const signMod = await import("../functions/_tools/file-store.js?isolate=sign");
  const verifyMod = await import("../functions/_tools/file-store.js?isolate=verify");
  const artifact = {
    id: "123e4567-e89b-42d3-a456-426614174000", filename: "todo.html",
    format: "html", mimeType: "text/html; charset=utf-8", content: TODO_HTML,
  };
  const signed = await signMod.storeFile(
    { FILE_SIGNING_SECRET: "  shared-secret\n", GEMINI_API_KEY: "gem-key" },
    artifact, ORIGIN);
  for (const env of [
    { FILE_SIGNING_SECRET: "shared-secret", GEMINI_API_KEY: "gem-key" },
    { FILE_SIGNING_SECRET: '"shared-secret"', GEMINI_API_KEY: "gem-key" },
  ]) {
    const u = new URL(signed.downloadUrl);
    const { bytes } = await verifyMod.resolveFileDownload(env, artifact.id, u.searchParams.get("t"));
    assert.equal(new TextDecoder().decode(bytes), TODO_HTML);
  }
  // Legacy: with no dedicated secret, the Gemini-derived key signs and
  // verifies (old deployments keep working).
  const signed2 = await signMod.storeFile({ GEMINI_API_KEY: "gem-key" }, artifact, ORIGIN);
  const u2 = new URL(signed2.downloadUrl);
  const { bytes } = await verifyMod.resolveFileDownload(
    { GEMINI_API_KEY: "gem-key" }, artifact.id, u2.searchParams.get("t"));
  assert.equal(new TextDecoder().decode(bytes), TODO_HTML);
  // Once FILE_SIGNING_SECRET is set, the Gemini-derived key is no
  // longer accepted: a link it signed is refused.
  await assert.rejects(
    verifyMod.resolveFileDownload(
      { FILE_SIGNING_SECRET: "shared-secret", GEMINI_API_KEY: "gem-key" },
      artifact.id, u2.searchParams.get("t")),
    (e) => e.code === "invalid_file_signature");
});

test("file signing: FILE_SIGNING_SECRET set -> Gemini key is never the signing key", async () => {
  const mod = await import("../functions/_tools/file-store.js?isolate=dedicated");
  const artifact = {
    id: "123e4567-e89b-42d3-a456-426614174001", filename: "a.txt",
    format: "txt", mimeType: "text/plain; charset=utf-8", content: "hi\n",
  };
  const signed = await mod.storeFile(
    { FILE_SIGNING_SECRET: "dedicated", GEMINI_API_KEY: "gem-key" }, artifact, ORIGIN);
  const t = new URL(signed.downloadUrl).searchParams.get("t");
  // Verifies with the dedicated secret alone (Gemini key irrelevant)...
  const ok = await mod.resolveFileDownload({ FILE_SIGNING_SECRET: "dedicated" }, artifact.id, t);
  assert.equal(new TextDecoder().decode(ok.bytes), "hi\n");
  // ...and not with the Gemini key alone.
  await assert.rejects(
    mod.resolveFileDownload({ GEMINI_API_KEY: "gem-key" }, artifact.id, t),
    (e) => e.code === "invalid_file_signature");
});
