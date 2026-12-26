import { stripSelfIntroduction } from "./language.js";
// Quality/trust layer: source records from REAL tool outputs only,
// deterministic artifact checks, and evidence-based verification.
// A source is "verified" only when fetch/browser returned page content;
// search snippets are recorded as unverified leads, never as facts.
const clip=(s,n)=>String(s??"").replace(/\s+/g," ").trim().slice(0,n);
export function sourceRecords(toolName,result,now=new Date()){
  const at=now.toISOString(), out=[];
  const push=(url,title,extract,kind,verified)=>{try{const u=new URL(url);if(!/^https?:$/.test(u.protocol))return;
    out.push({url:u.toString(),title:clip(title,300)||u.hostname,retrievedAt:at,extract:clip(extract,1200),kind,verified:!!verified,
      authority:/github\.com$/.test(u.hostname)||/(^|\.)(gov|edu)$/.test(u.hostname)||/docs\.|developer\.|support\./.test(u.hostname)?"primary":"secondary"});}catch{}};
  if(toolName==="web_search") for(const r of result?.results||[]) push(r.url,r.title,r.snippet,"search_snippet",false);
  else if(toolName==="fetch_page") push(result?.url,result?.title,result?.text,"fetched_page",Boolean(result?.text));
  else if(toolName?.startsWith("browser_")&&result?.url) push(result.url,result.title,result.text||result.visibleText||result.content,"browser_page",Boolean(result.text||result.visibleText||result.content));
  return out;
}
export function mergeSources(existing,incoming){
  const map=new Map((existing||[]).map(s=>[s.url,s]));
  for(const s of incoming||[]){const old=map.get(s.url); if(!old||(s.verified&&!old.verified)) map.set(s.url,s);}
  return [...map.values()].slice(0,50);
}
// Deterministic artifact verification on actual bytes/content.
export function verifyArtifact(a){
  const checks=[]; const add=(name,ok,detail="")=>checks.push({name,ok:!!ok,...(detail?{detail}:{})});
  const content=typeof a?.content==="string"?a.content:"";
  add("exists",Boolean(a?.id&&a?.filename));
  add("non_empty",content.length>0,`${content.length} chars`);
  add("stored_or_downloadable",Boolean(a?.verified&&(a?.downloadUrl||a?.encoding==="base64"||(a?.storage==="inline"&&content))),a?.storage||"");
  const isHtml=/\.html?$/i.test(a?.filename||"")||/html/.test(a?.mimeType||a?.mime||"");
  if(isHtml&&a?.encoding!=="base64"){
    add("html_doctype",/<!doctype html|<html[\s>]/i.test(content));
    add("html_charset_utf8",/charset\s*=\s*["']?utf-8/i.test(content));
    const arabic=/[\u0600-\u06FF]/.test(content);
    add("rtl_when_arabic",!arabic||/dir\s*=\s*["']rtl["']/i.test(content),arabic?"arabic content":"no arabic content");
    const links=[...content.matchAll(/href\s*=\s*["']([^"']+)["']/gi)].map(m=>m[1]);
    add("links_well_formed",links.every(h=>/^(https?:\/\/|#|mailto:|\/|\.)/.test(h)),`${links.length} links`);
    const tables=(content.match(/<table[\s>]/gi)||[]).length, closes=(content.match(/<\/table>/gi)||[]).length;
    add("tables_balanced",tables===closes,`${tables} tables`);
    add("responsive_viewport",/name\s*=\s*["']viewport["']/i.test(content));
    add("responsive_css",/@media|max-width\s*:|width\s*:\s*100%|overflow-x\s*:\s*auto/i.test(content));
  }
  if(/\.json$/i.test(a?.filename||"")){try{JSON.parse(content);add("json_parses",true)}catch{add("json_parses",false)}}
  return {status:checks.every(c=>c.ok)?"verified":"failed",checkedAt:new Date().toISOString(),checks,
    limitations:isHtml?["Static HTML checks only; no visual render was performed in the Worker."]:[]};
}
// Evidence gate: research claims need fetched/browser sources; URLs in
// final text must exist in recorded sources (no invented citations).
export function verifyResearch(finalText,sources){
  const list=sources||[]; const verified=list.filter(s=>s.verified);
  const cited=[...String(finalText||"").matchAll(/https?:\/\/[^\s)\]>"']+/g)].map(m=>m[0].replace(/[.,;]+$/,""));
  const known=new Set(list.map(s=>s.url.replace(/\/$/,"")));
  const invented=cited.filter(u=>!known.has(u.replace(/\/$/,"")));
  const checks=[
    {name:"has_sources",ok:list.length>0,detail:`${list.length} recorded`},
    {name:"has_verified_page_content",ok:verified.length>0,detail:`${verified.length} fetched/browser`},
    {name:"no_invented_citations",ok:invented.length===0,detail:invented.join(", ")},
  ];
  return {status:checks.every(c=>c.ok)?"verified":"unverified",checkedAt:new Date().toISOString(),checks,
    evidence:verified.map(s=>({url:s.url,title:s.title,retrievedAt:s.retrievedAt,kind:s.kind}))};
}
// Deterministic final-text cleanup (Phase 0). The model sometimes
// invents a `sandbox:/file` download link beside the real artifact and
// states a retrieval/access date it cannot know. Neither may reach the
// user: artifacts are delivered by the UI from real artifact records,
// and the only retrieval date shown is the one deliveryFooter() prints
// from recorded source records. This runs BEFORE the footer is
// appended, so the footer's own dates are never touched. Ordinary
// dates in the answer (publication dates, deadlines, historical
// dates) are left alone — only retrieval/access claims are removed.
const DATE_RE_SRC =
  "(?:\\d{4}-\\d{1,2}-\\d{1,2}|\\d{1,2}[/.]\\d{1,2}[/.]\\d{2,4}|" +
  "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}|" +
  "\\d{1,2}(?:st|nd|rd|th)?\\s+(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?\\s+\\d{4}|" +
  "\\d{1,2}\\s+(?:يناير|فبراير|مارس|أبريل|ابريل|مايو|يونيو|يوليو|أغسطس|اغسطس|سبتمبر|أكتوبر|اكتوبر|نوفمبر|ديسمبر)\\s+\\d{4})";
export function sanitizeFinalText(text) {
  if (typeof text !== "string" || !text) return text ?? "";
  // Hark #76: no reply opens with a self-introduction («أنا فطين. …»).
  let out = stripSelfIntroduction(text);
  // Markdown image/link with a sandbox: target -> keep the label as
  // plain text (usually the filename); drop it when the label is the
  // fake URL itself or empty.
  out = out.replace(/!?\[([^\]]*)\]\(\s*sandbox:[^)\s]*(?:\s+"[^"]*")?\s*\)/gi,
    (_m, label) => (/^sandbox:/i.test(label.trim()) ? "" : label));
  // Reference-style definitions and HTML anchors pointing at sandbox:.
  out = out.replace(/^[ \t]*\[[^\]]+\]:[ \t]*sandbox:\S+[ \t]*$/gim, "");
  out = out.replace(/<a\b[^>]*\bhref\s*=\s*(?:"sandbox:[^"]*"|'sandbox:[^']*')[^>]*>(.*?)<\/a>/gi, "$1");
  // Bare sandbox: tokens (optionally wrapped in <> or backticks).
  out = out.replace(/<?`?sandbox:\/?\/?[^\s)`>"']*`?>?/gi, "");
  // Retrieval/access date claims, English: "(retrieved on 2026-01-01)",
  // "accessed 1 January 2026", "retrieval date: 2026-01-01", ...
  const enVerb = "(?:retrieved|accessed|visited|checked|fetched|viewed|consulted)";
  out = out.replace(new RegExp(`\\(\\s*${enVerb}(?:\\s+on)?\\s*:?\\s*${DATE_RE_SRC}\\s*\\)`, "gi"), "");
  out = out.replace(new RegExp(`\\b(?:retrieval|access)\\s+date\\s*[:：]\\s*${DATE_RE_SRC}`, "gi"), "");
  out = out.replace(new RegExp(`\\b${enVerb}(?:\\s+on)?\\s*:?\\s*${DATE_RE_SRC}\\b`, "gi"), "");
  // Arabic equivalents: "تم الاسترجاع بتاريخ ...", "تاريخ الاطلاع: ...",
  // "(استرجع في ...)" and similar.
  const arVerb = "(?:الاسترجاع|الاطلاع|الوصول|الزيارة|التحقق|الجلب|التصفح)";
  out = out.replace(new RegExp(`\\(\\s*(?:تم\\s+)?${arVerb}\\s*(?:بتاريخ|في|يوم)?\\s*:?\\s*${DATE_RE_SRC}\\s*\\)`, "g"), "");
  out = out.replace(new RegExp(`تاريخ\\s+${arVerb}\\s*[:：]\\s*${DATE_RE_SRC}`, "g"), "");
  out = out.replace(new RegExp(`(?:تم\\s+)?${arVerb}\\s+(?:بتاريخ|في|يوم)\\s+${DATE_RE_SRC}`, "g"), "");
  out = out.replace(new RegExp(`\\(\\s*(?:استرجع|اطّلع|تمت زيارته)\\s+(?:في|بتاريخ)\\s+${DATE_RE_SRC}\\s*\\)`, "g"), "");
  // Tidy punctuation/spacing left behind by removals, without
  // reflowing the answer: empty parens/brackets, doubled spaces,
  // space before punctuation, dangling separators before newlines.
  out = out
    .replace(/\(\s*\)/g, "")
    .replace(/\[\s*\]/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+([.,;:!?؟،؛])/g, "$1")
    .replace(/[ \t]*[,،;؛][ \t]*(?=\n|$)/g, "")
    .replace(/\n{3,}/g, "\n\n");
  return out;
}
export function deliveryFooter({sources=[],artifacts=[],verification=null,arabic=true}={}){
  if(!sources.length&&!artifacts.length) return "";
  const L=arabic?{s:"المصادر المستخدمة",a:"الملفات",v:"التحقق",lim:"حدود",unv:"مقتطف بحث غير مُتحقق منه بفتح الصفحة",ver:"تم فتح المحتوى فعليًا"}:
    {s:"Sources used",a:"Artifacts",v:"Verification",lim:"Limitations",unv:"search snippet, page not opened",ver:"page content actually retrieved"};
  let out="\n\n---\n";
  if(sources.length) out+=`**${L.s}:**\n`+sources.map(s=>`- [${s.title}](${s.url}) — ${s.retrievedAt?.slice(0,10)||""} (${s.verified?L.ver:L.unv})`).join("\n")+"\n";
  if(artifacts.length) out+=`**${L.a}:** `+artifacts.map(a=>`${a.filename} (${a.verification?.status||(a.verified?"verified":"unverified")})`).join("، ")+"\n";
  if(verification) out+=`**${L.v}:** ${verification.status}\n`;
  out+=`**${L.lim}:** ${arabic?"المقتطفات ليست حقائق مؤكدة؛ ما لم يُفتح فعليًا يبقى غير مُتحقق.":"Snippets are not confirmed facts; anything not actually opened remains unverified."}`;
  return out;
}
