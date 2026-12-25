import test from "node:test";
import assert from "node:assert/strict";
import { executeTool, toolRegistry, geminiFunctionDeclarations, createProjectStore } from "../functions/_tools/index.js";
import { zipStore } from "../functions/_tools/code.js";

function judge0Mock(capture) {
  return async (url, init = {}) => {
    capture.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null });
    if (init.method === "POST") return Response.json({ token: "tok1" });
    return Response.json({ status: { id: 3, description: "Accepted" }, stdout: "5\n", stderr: null, exit_code: 0, time: "0.01", memory: 3000 });
  };
}
function wandboxMock(capture, result = {}) {
  return async (url, init = {}) => {
    capture.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null });
    return Response.json({ status: "0", program_output: "5\n", program_error: "", compiler_error: "", ...result });
  };
}

test("code tools declared to Gemini, run_code gone", () => {
  const names = geminiFunctionDeclarations({}).map((d) => d.name);
  for (const n of ["create_project","write_code","execute_code","read_execution_output","inspect_errors","run_tests","export_project"]) assert.ok(names.includes(n), n);
  assert.equal(toolRegistry.get("run_code"), undefined);
});

test("project flow executes via Wandbox primary and exports zip", async () => {
  const capture = [], projectStore = createProjectStore();
  const ctx = { env: { CODE_SANDBOX_PUBLIC: "1" }, fetchImpl: wandboxMock(capture), projectStore };
  const run = (name, args) => executeTool(toolRegistry, { name, args, ...ctx });
  const p = await run("create_project", { name: "calc", language: "python" });
  await run("write_code", { projectId: p.projectId, path: "main.py", content: "print(2+3)\n" });
  const ex = await run("execute_code", { projectId: p.projectId });
  assert.equal(ex.execution.ok, true);
  assert.equal(ex.execution.stdout, "5\n");
  assert.match(ex.execution.provider, /Wandbox/);
  const post = capture.find((c) => c.body);
  assert.match(post.url, /wandbox\.org\/api\/compile\.json/);
  assert.equal(post.body.compiler, "cpython-3.12.16");
  assert.equal(post.body.code, "print(2+3)\n");
  assert.equal(post.body.save, false);
  const out = await run("read_execution_output", { projectId: p.projectId });
  assert.equal(out.history.length, 1);
  const exp = await run("export_project", { projectId: p.projectId });
  assert.equal(exp.artifact.filename, "calc.zip");
  assert.equal(exp.artifact.encoding, "base64");
  assert.ok(Buffer.from(exp.artifact.content, "base64").subarray(0, 2).equals(Buffer.from("PK")));
});

test("zipStore produces readable structure and path traversal rejected", async () => {
  const zip = zipStore([["a.txt", "hello"]]);
  assert.equal(zip[0], 0x50);
  const projectStore = createProjectStore();
  const p = await executeTool(toolRegistry, { name: "create_project", args: { name: "x", language: "javascript" }, env: { CODE_SANDBOX_PUBLIC: "1" }, projectStore });
  await assert.rejects(() => executeTool(toolRegistry, { name: "write_code", args: { projectId: p.projectId, path: "../evil.js", content: "x" }, env: { CODE_SANDBOX_PUBLIC: "1" }, projectStore }), /safe relative/);
});

test("Wandbox failure falls back to Judge0 with network off and caps", async () => {
  const capture = [], projectStore = createProjectStore();
  const j0 = judge0Mock(capture);
  const fetchImpl = async (url, init) => {
    if (String(url).includes("wandbox")) { capture.push({ url: String(url), body: JSON.parse(init.body) }); return new Response("502", { status: 502 }); }
    return j0(url, init);
  };
  const ctx = { env: { CODE_SANDBOX_PUBLIC: "1" }, fetchImpl, projectStore };
  const run = (name, args) => executeTool(toolRegistry, { name, args, ...ctx });
  const p = await run("create_project", { name: "calc", language: "python" });
  await run("write_code", { projectId: p.projectId, path: "main.py", content: "print(2+3)\n" });
  const ex = await run("execute_code", { projectId: p.projectId });
  assert.equal(ex.execution.ok, true);
  assert.match(ex.execution.provider, /Judge0/);
  assert.equal(ex.execution.network, "disabled");
  const post = capture.find((c) => c.body?.language_id);
  assert.equal(post.body.language_id, 100);
  assert.equal(post.body.enable_network, false);
  assert.equal(post.body.cpu_time_limit, 2);
  assert.equal(post.body.memory_limit, 131072);
});

test("multi-file sent via Wandbox codes[]; JS compiler; nonzero exit not re-run", async () => {
  const capture = [], projectStore = createProjectStore();
  const ctx = { env: { CODE_SANDBOX_PUBLIC: "1" }, fetchImpl: wandboxMock(capture, { status: "1", program_output: "", program_error: "Traceback: boom\n" }), projectStore };
  const run = (name, args) => executeTool(toolRegistry, { name, args, ...ctx });
  const p = await run("create_project", { name: "app", language: "javascript" });
  await run("write_code", { projectId: p.projectId, path: "main.js", content: "require('./helper')\n" });
  await run("write_code", { projectId: p.projectId, path: "helper.js", content: "module.exports=1\n" });
  const ex = await run("execute_code", { projectId: p.projectId, stdin: "hi" });
  assert.equal(ex.execution.ok, false);
  assert.equal(ex.execution.exitCode, 1);
  assert.match(ex.execution.stderr, /boom/);
  assert.equal(capture.length, 1); // real result, no Judge0 re-run
  assert.equal(capture[0].body.compiler, "nodejs-20.17.0");
  assert.equal(capture[0].body.stdin, "hi");
  assert.deepEqual(capture[0].body.codes, [{ file: "helper.js", code: "module.exports=1\n" }]);
  assert.deepEqual(ex.execution.additionalFiles, ["helper.js"]);
});

test("all providers failing is honest, never fake success", async () => {
  const projectStore = createProjectStore();
  const fetchImpl = async () => new Response("<html>502</html>", { status: 502 });
  const p = await executeTool(toolRegistry, { name: "create_project", args: { name: "x", language: "python" }, env: { CODE_SANDBOX_PUBLIC: "1" }, projectStore, fetchImpl });
  await executeTool(toolRegistry, { name: "write_code", args: { projectId: p.projectId, path: "main.py", content: "print(1)" }, env: { CODE_SANDBOX_PUBLIC: "1" }, projectStore, fetchImpl });
  await assert.rejects(
    () => executeTool(toolRegistry, { name: "execute_code", args: { projectId: p.projectId }, env: { CODE_SANDBOX_PUBLIC: "1" }, projectStore, fetchImpl }),
    (e) => e.code === "code_provider_error" && /Do not claim/.test(e.message)
  );
});
