// Shared helpers for the Saudi-dialect eval set (evals/saudi-arabic.json).
// Offline (CI): tests/evals-saudi.test.mjs checks deterministic routing
// properties and runs cases through /api/chat with a mocked provider.
// Live (optional): scripts/eval-live.mjs sends prompts to a deployment.
import { readFileSync } from "node:fs";
import { classifyRequest } from "../functions/_agent/unified.js";
import { detectFileDeliverable } from "../functions/_agent/file-deliverable.js";
import { classifyPrivacy } from "../functions/_providers/catalog.js";

export function loadEvalSet(url = new URL("./saudi-arabic.json", import.meta.url)) {
  return JSON.parse(readFileSync(url, "utf8"));
}

// Share of letters that are Arabic script (ignores digits/punctuation).
export function arabicRatio(text) {
  const letters = String(text || "").match(/\p{L}/gu) || [];
  if (!letters.length) return 0;
  const ar = letters.filter((ch) => /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/.test(ch));
  return ar.length / letters.length;
}

// Observed routing properties for one prompt (no network).
export function observe(prompt) {
  const messages = [{ role: "user", content: prompt }];
  const k = classifyRequest({ text: prompt });
  const file = detectFileDeliverable({ text: prompt, messages });
  const privacy = classifyPrivacy({ messages, attachments: [] });
  return {
    language: k.language,
    specialist: k.specialist,
    complexity: k.complexity,
    requiresApproval: k.requiresApproval,
    schedule: (k.reasons || []).includes("schedule_request"),
    fileDeliverable: Boolean(file),
    privacySensitive: privacy?.dataClass === "sensitive",
  };
}

export function checkCase(c) {
  const got = observe(c.prompt);
  const failures = Object.entries(c.expect || {})
    .filter(([key, want]) => got[key] !== want)
    .map(([key, want]) => ({ key, want, got: got[key] }));
  return { id: c.id, ok: failures.length === 0, failures, knownGap: c.knownGap || null };
}

export function checkLiveReply(c, text) {
  const problems = [];
  if (!String(text || "").trim()) problems.push("empty_reply");
  if (c.live?.arabicReply && arabicRatio(text) < 0.6) problems.push("not_arabic");
  for (const pattern of c.live?.mustNotMatch || []) {
    if (String(text || "").toLowerCase().includes(pattern.toLowerCase())) problems.push(`contains:${pattern}`);
  }
  return { id: c.id, ok: problems.length === 0, problems };
}
