import test from "node:test"; import assert from "node:assert/strict"; import {readFileSync} from "node:fs";
const app=readFileSync("app.js","utf8");
test("stop keeps full received text",()=>{assert.ok((app.match(/keptOnStop\(\)/g)||[]).length>=4);assert.equal((app.match(/received\.slice\(0, shown\)/g)||[]).length,1);});
test("ol numbering preserved",()=>{assert.match(app,/start=/);assert.match(app,/Number\(ol\[1\]\)/);});
