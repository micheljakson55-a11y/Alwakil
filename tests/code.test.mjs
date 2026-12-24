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

test("code tools declared to Gemini, run_code gone", () => {
  const names = geminiFunctionDeclarations({}).map((d) => d.name);
  for (const n of ["create_project","write_code","execute_code","read_execution_output","inspect_errors","run_tests","export_project"]) assert.ok(names.includes(n), n);
  assert.equal(toolRegistry.get("run_code"), undefined);
});

test("project flow executes via Judge0 with network off and exports zip", async () => {
  const capture = [], projectStore = createProjectStore();
  const ctx = { env: {}, fetchImpl: judge0Mock(capture), projectStore };
  const run = (name, args) => executeTool(toolRegistry, { name, args, ...ctx });
  const p = await run("create_project", { name: "calc", language: "python" });
  await run("write_code", { projectId: p.projectId, path: "main.py", content: "print(2+3)\n" });
  const ex = await run("execute_code", { projectId: p.projectId });
  assert.equal(ex.execution.ok, true);
  assert.equal(ex.execution.stdout, "5\n");
  const post = capture.find((c) => c.body);
  assert.equal(post.body.language_id, 100);
  assert.equal(post.body.enable_network, false);
  assert.equal(post.body.cpu_time_limit, 2);
  assert.equal(post.body.memory_limit, 131072);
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
  const p = await executeTool(toolRegistry, { name: "create_project", args: { name: "x", language: "javascript" }, env: {}, projectStore });
  await assert.rejects(() => executeTool(toolRegistry, { name: "write_code", args: { projectId: p.projectId, path: "../evil.js", content: "x" }, env: {}, projectStore }), /safe relative/);
});

test("Judge0 provider failure is honest, never fake success", async () => {
  const projectStore = createProjectStore();
  const fetchImpl = async () => new Response("<html>502</html>", { status: 502 });
  const p = await executeTool(toolRegistry, { name: "create_project", args: { name: "x", language: "python" }, env: {}, projectStore, fetchImpl });
  await executeTool(toolRegistry, { name: "write_code", args: { projectId: p.projectId, path: "main.py", content: "print(1)" }, env: {}, projectStore, fetchImpl });
  await assert.rejects(
    () => executeTool(toolRegistry, { name: "execute_code", args: { projectId: p.projectId }, env: {}, projectStore, fetchImpl }),
    (e) => e.code === "code_provider_error" && /Do not claim/.test(e.message)
  );
});
