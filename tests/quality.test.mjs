import test from "node:test"; import assert from "node:assert/strict";
import {sourceRecords,mergeSources,verifyArtifact,verifyResearch,deliveryFooter} from "../functions/_agent/quality.js";
// Fixtures shaped like real tool outputs (DDG search / fetch_page / browser)
const search={query:"x",source:"duckduckgo",results:[{title:"Docs",url:"https://docs.example.com/a",snippet:"fact one"}]};
const fetched={url:"https://docs.example.com/a",title:"Docs A",text:"fact one confirmed in page body",untrusted:true};
test("search snippet is unverified, fetched page verified",()=>{
  const a=sourceRecords("web_search",search,new Date("2026-12-24T00:00:00Z"));
  assert.equal(a[0].verified,false); assert.equal(a[0].retrievedAt,"2026-12-24T00:00:00.000Z"); assert.equal(a[0].authority,"primary");
  const b=sourceRecords("fetch_page",fetched); assert.equal(b[0].verified,true);
  const merged=mergeSources(a,b); assert.equal(merged.length,1); assert.equal(merged[0].verified,true);
});
test("browser without content is not verified; invented citation fails gate",()=>{
  assert.equal(sourceRecords("browser_open",{url:"https://example.com",title:"Ex"})[0].verified,false);
  const v=verifyResearch("see https://invented.example/x",sourceRecords("web_search",search));
  assert.equal(v.status,"unverified"); assert.equal(v.checks[2].ok,false);
  const ok=verifyResearch("see https://docs.example.com/a",mergeSources(sourceRecords("web_search",search),sourceRecords("fetch_page",fetched)));
  assert.equal(ok.status,"verified"); assert.equal(ok.evidence.length,1);
});
test("HTML artifact verification RTL/links/tables/responsive",()=>{
  const good={id:"1",filename:"r.html",mimeType:"text/html",verified:true,downloadUrl:"/api/files/1?t=x",
    content:'<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>@media(max-width:600px){table{width:100%}}</style></head><body><h1>تقرير</h1><table><tr><td>١</td></tr></table><a href="https://example.com">مصدر</a></body></html>'};
  assert.equal(verifyArtifact(good).status,"verified");
  const bad={...good,content:'<html><body>تقرير<table><a href="javascript:evil()">x</a>'};
  const v=verifyArtifact(bad); assert.equal(v.status,"failed");
  assert.ok(v.checks.some(c=>c.name==="rtl_when_arabic"&&!c.ok));
});
test("delivery footer lists sources, verification, limitations",()=>{
  const f=deliveryFooter({sources:sourceRecords("fetch_page",fetched),verification:{status:"verified"},arabic:false});
  assert.match(f,/Sources used/); assert.match(f,/docs\.example\.com/); assert.match(f,/Limitations/);
});
