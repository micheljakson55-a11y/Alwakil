// V5 unified-agent routing: classify a chat request as simple/direct
// or complex/background, pick its specialist, detect consequential
// actions that need explicit approval, and build a localized plan.
//
// Heuristic by design (no model call, no latency, works when every
// provider is down): explicit background/long-running wording,
// multi-step structure, several deliverables, deep research/build/
// analysis work, and any consequential action route to a background
// task. Everything else stays a direct foreground reply, exactly as
// before V5. Attachments always stay foreground (the files are only
// in this request), and a background execution step never spawns
// another background task.

import { detectSpecialist, normalizeSpecialist } from "./specialists.js";
import {
  DEFAULT_PLAN_LIMITS,
  estimatePlanBudget,
  normalizeObjective,
  validatePlanDag,
} from "./plan.js";
import { approvedScheduleActions } from "../_schedules.js";

export function detectLanguage(text) {
  const value = typeof text === "string" ? text : "";
  const arabic = (value.match(/[\u0600-\u06FF]/g) || []).length;
  const latin = (value.match(/[A-Za-z]/g) || []).length;
  return arabic > 0 && arabic >= latin / 2 ? "ar" : "en";
}

// ------------------------------------------------------- consequential
// Actions with effects outside the chat. Patterns require an
// imperative/request shape ("send an email to…", "أرسل رسالة…") so
// drafting, explaining, or asking how something works is NOT gated.
const CONSEQUENTIAL = [
  {
    action: "send_email",
    patterns: [
      /\b(?:send|write and send)\b[^.\n]{0,60}\b(?:e-?mail|mail)\b/i,
      /\be-?mail\s+(?:to\s+)?[\w.+-]+@[\w-]+\.[\w.]+/i,
      /\be-?mail\s+(?:him|her|them|[A-Z][a-z]+)\b/,
      /(?:أرسل|ارسل|ابعث|ابعت)[^.\n]{0,40}(?:إيميل|ايميل|بريد(?:اً|ا)? إلكتروني|بريد)/,
    ],
  },
  {
    action: "send_message",
    patterns: [
      /\b(?:send|text|message|dm)\b[^.\n]{0,60}\b(?:message|text|whatsapp|sms|dm)\b/i,
      /\bmessage\s+(?:him|her|them|[A-Z][a-z]+)\b/,
      /(?:أرسل|ارسل|ابعث|ابعت)[^.\n]{0,40}(?:رسالة|واتساب|مسج)/,
      /(?:راسل|كلّم|كلم)\s+\S+\s+(?:على|عبر|في)\s+(?:واتساب|الواتساب)/,
    ],
  },
  {
    action: "purchase",
    patterns: [
      /\b(?:buy|purchase|order|checkout|pay(?:\s+for)?|book and pay)\b[^.\n]{0,80}\b(?:for me|now|it|this|that|the|a|an|\$|sar|usd|riyal)/i,
      /\bplace (?:an? )?order\b/i,
      /(?:اشترِ|اشتري|اشتر|ادفع|احجز وادفع|اطلب لي|اطلبها|اطلبه)/,
    ],
  },
  {
    action: "submit_form",
    patterns: [
      /\bsubmit\b[^.\n]{0,60}\b(?:form|application|request|order|registration)\b/i,
      /\b(?:fill (?:in|out) and submit|complete and submit)\b/i,
      /(?:قدّم|قدم|أرسل|ارسل)[^.\n]{0,40}(?:النموذج|نموذج|الطلب|طلب التقديم|الاستمارة)/,
      /(?:املأ|عبي|عبّي)[^.\n]{0,40}(?:وأرسل|وارسل|وقدّم|وقدم)/,
    ],
  },
  {
    action: "delete_data",
    patterns: [
      /\b(?:delete|erase|wipe|remove|clean\s*up)\b[^.\n]{0,60}\b(?:all|my|the|this|that|account|data|files?|messages?|records?|everything|drafts?|events?|meetings?|appointments?)\b/i,
      /(?:احذف|امسح|ازيل|أزل|نظّف|نظف)[^.\n]{0,40}(?:كل|بياناتي|البيانات|حسابي|الحساب|الملفات|الرسائل|كل شيء|المسودات|مسودات|مسودة|الموعد|موعد|الاجتماع|الملف|ملف)/,
    ],
  },
  {
    // Editing existing connected content (event/file/draft) is a
    // sensitive write: approval-gated like send/delete. Creating a
    // new draft/event/file is reversible and stays direct.
    action: "edit_connected",
    patterns: [
      /\b(?:update|edit|change|reschedule|move|rename)\b[^.\n]{0,60}\b(?:event|meeting|appointment|calendar|drive\s+file|file|document|draft)\b/i,
      /(?:عدّل|عدل|غيّر|غير|انقل|أعد جدولة|اعد جدولة)[^.\n]{0,40}(?:الموعد|الاجتماع|الحدث|الملف|المستند|المسودة)/,
    ],
  },
  {
    action: "publish",
    patterns: [
      /\bpublish\b[^.\n]{0,60}\b(?:this|it|the|my|your|post|article|page|site|video|now)\b/i,
      /\bpost (?:this|it) (?:publicly|online|on)\b/i,
      /(?:انشر|نشر)[^.\n]{0,40}(?:هذا|هذه|المنشور|المقال|الموقع|الصفحة|الفيديو|الآن|الان)/,
    ],
  },
];

// "How do I send…?", "draft an email", "don't send it yet" describe or
// prepare an action; they do not authorize or request its execution.
const NON_EXECUTING =
  /^\s*(?:how|what|why|when|explain|describe|draft|write a draft|compose a draft|كيف|ما هي|لماذا|اشرح|اكتب مسودة|صيغ مسودة)(?=\s|$)/i;
const NEGATED =
  /\b(?:don'?t|do not|never|not yet)\b[^.\n]{0,30}\b(?:send|buy|pay|submit|delete|publish|post)\b|(?:لا ترسل|لا تشتري|لا تدفع|لا تحذف|لا تنشر|لا تقدم)/i;

export function detectConsequentialActions(text) {
  const value = typeof text === "string" ? text : "";
  if (!value.trim() || NON_EXECUTING.test(value) || NEGATED.test(value)) return [];
  const actions = [];
  for (const { action, patterns } of CONSEQUENTIAL) {
    if (patterns.some((pattern) => pattern.test(value))) actions.push(action);
  }
  return actions;
}

// ------------------------------------------------------------- complexity
const EXPLICIT_BACKGROUND =
  /\b(?:in the background|background task|take your time|long[- ]running|overnight|while i(?:'m| am) (?:away|busy|sleeping)|keep (?:working|monitoring)|monitor .{0,40}(?:daily|weekly|every)|every (?:day|week|morning))\b|(?:في الخلفية|مهمة خلفية|خذ وقتك|على مهلك|راقب .{0,30}(?:يومياً|يوميا|أسبوعياً|اسبوعيا)|كل يوم|كل أسبوع)/i;
const DEEP_WORK =
  /\b(?:comprehensive|in[- ]depth|thorough|detailed (?:report|analysis|plan|comparison)|full (?:report|analysis|plan|app|website|system)|complete (?:app|website|system|report|plan)|end[- ]to[- ]end)\b|(?:شامل|متعمق|تقرير مفصل|تحليل مفصل|خطة كاملة|تطبيق كامل|موقع كامل|من البداية للنهاية)/i;
const BUILD_DELIVERABLE =
  /\b(?:build|create|develop|design|make)\b[^.\n]{0,50}\b(?:app|website|web ?app|system|dashboard|report|presentation|spreadsheet|business plan|project plan|landing page|api|database)\b|(?:ابنِ|ابني|أنشئ|انشئ|طوّر|طور|صمّم|صمم|اعمل لي|سوِّ لي|سوي لي)[^.\n]{0,40}(?:تطبيق|موقع|نظام|لوحة|تقرير|عرض تقديمي|جدول بيانات|خطة عمل|صفحة هبوط|قاعدة بيانات)/i;
const RESEARCH_WORK =
  /\b(?:research|investigate|compare|find the best|survey)\b[^.\n]{0,100}\b(?:sources?|prices?|options?|products?|market|models?|alternatives?|report|several|multiple|best)\b|(?:ابحث|قارن|ادرس)[^.\n]{0,80}(?:مصادر|أسعار|الاسعار|خيارات|منتجات|سوق|بدائل|تقرير|أفضل|افضل)/i;
const BROWSE_WORK =
  /\b(?:visit|check|browse|open|search)\b[^.\n]{0,80}\b(?:several|multiple|different|these|the following)\b[^.\n]{0,40}\b(?:sites?|websites?|pages?|stores?|shops?)\b|(?:زر|تصفح|تفقد|افتح)[^.\n]{0,60}(?:عدة|مواقع|متاجر|صفحات)/i;
const ANALYSIS_WORK =
  /\b(?:analy[sz]e|analysis of)\b[^.\n]{0,80}\b(?:data|dataset|sales|trends?|metrics|spreadsheet|results?|market)\b|(?:حلل|تحليل)[^.\n]{0,60}(?:بيانات|مبيعات|اتجاهات|مؤشرات|سوق|نتائج)/i;
const SEQUENCE =
  /\b(?:then|after that|afterwards|next|finally|first\b[^.\n]{0,80}\bsecond|step by step)\b|(?:ثم|بعد ذلك|بعدها|أخيراً|اخيرا|أولاً|اولا|خطوة بخطوة)/gi;
const TASK_VERBS =
  /\b(?:research|compare|create|build|write|draft|analyze|analyse|collect|gather|check|visit|send|prepare|summarize|design|develop|review)\b|(?:ابحث|قارن|أنشئ|انشئ|اكتب|حلل|اجمع|تفقد|زر|أرسل|ارسل|جهز|لخص|صمم|طور|راجع)/gi;

function complexityScore(text) {
  const reasons = [];
  let score = 0;
  const add = (points, reason) => { score += points; reasons.push(reason); };

  if (EXPLICIT_BACKGROUND.test(text)) add(3, "explicit_background");
  if (DEEP_WORK.test(text)) add(2, "deep_work");
  if (BUILD_DELIVERABLE.test(text)) add(2, "build_deliverable");
  if (RESEARCH_WORK.test(text)) add(2, "research_work");
  if (BROWSE_WORK.test(text)) add(2, "multi_site_browsing");
  if (ANALYSIS_WORK.test(text)) add(2, "analysis_work");

  const sequence = (text.match(SEQUENCE) || []).length;
  if (sequence >= 2) add(2, "multi_step_sequence");
  else if (sequence === 1 && text.length > 160) add(1, "sequenced_request");

  const listItems = (text.match(/(?:^|\n)\s*(?:\d+[.)]|[-*•])\s+\S/g) || []).length;
  if (listItems >= 3) add(2, "listed_subtasks");

  const verbs = new Set((text.match(TASK_VERBS) || []).map((v) => v.toLowerCase()));
  if (verbs.size >= 3) add(2, "multiple_deliverables");
  else if (verbs.size === 2 && text.length > 160) add(1, "two_deliverables");

  if (text.length > 1200) add(1, "long_request");
  return { score, reasons };
}

// ------------------------------------------------------------------ plans
const PLANS = {
  research: {
    en: ["Understand the request and scope", "Gather evidence from sources", "Compare and verify the findings", "Write the final answer with sources"],
    ar: ["فهم الطلب وتحديد النطاق", "جمع الأدلة من المصادر", "مقارنة النتائج والتحقق منها", "كتابة الإجابة النهائية مع المصادر"],
  },
  coding: {
    en: ["Understand the request and context", "Design the implementation", "Build the solution", "Test and verify the result"],
    ar: ["فهم الطلب والسياق", "تصميم التنفيذ", "بناء الحل", "اختبار النتيجة والتحقق منها"],
  },
  browser: {
    en: ["Understand the request and target pages", "Visit the pages and collect what is needed", "Verify the collected information", "Report the result"],
    ar: ["فهم الطلب والصفحات المستهدفة", "زيارة الصفحات وجمع المطلوب", "التحقق من المعلومات المجمعة", "عرض النتيجة"],
  },
  analysis: {
    en: ["Understand the question and data", "Clean and explore the data", "Analyze patterns and check assumptions", "Present findings and uncertainty"],
    ar: ["فهم السؤال والبيانات", "تنظيف البيانات واستكشافها", "تحليل الأنماط والتحقق من الافتراضات", "عرض النتائج وحدود اليقين"],
  },
  general: {
    en: ["Understand the request", "Plan the work", "Execute the plan", "Verify the result"],
    ar: ["فهم الطلب", "تخطيط العمل", "تنفيذ الخطة", "التحقق من النتيجة"],
  },
};

const APPROVAL_STEP = {
  en: "Execute the approved action",
  ar: "تنفيذ الإجراء بعد الموافقة",
};
const PREPARE_STEP = {
  en: "Prepare everything for approval",
  ar: "تجهيز كل شيء للموافقة",
};
const PLAN_STEP = {
  en: "Plan the task steps",
  ar: "تخطيط خطوات المهمة",
};
const SUMMARY_STEP = {
  en: "Write the final result",
  ar: "كتابة النتيجة النهائية",
};

// V6 DAG shape: same labels/order/count as V5 (one chat, stored
// plans, and the one-step-per-tick worker are unchanged), plus
// explicit id/dependsOn/kind/specialist so plan.js can validate,
// schedule, checkpoint, and recover the plan as a DAG. The phases
// are inherently sequential (scope -> work -> verify), so
// parallelSafe stays false here; parallelism lives in independent
// tool calls inside a step (orchestrator batches), not in faking
// independent plan phases.
const PLAN_KINDS = ["scope", "work", "synthesize", "verify"];
const APPROVAL_KINDS = ["scope", "work", "prepare", "execute", "verify", "summary"];
// Model-planned shape (Hark #35): one cheap planning call derives
// task-specific steps; the two specialist work labels ride along as
// the fallback if that call fails or returns unusable JSON, and a
// summary step writes the deliverable from the step results. The
// old scope/plan "talk" steps no longer burn full agent runs.
const PLANNER_KINDS = ["plan", "work", "synthesize", "summary"];

export function planSteps(specialist, language, { requiresApproval = false, planner = "model" } = {}) {
  const lang = language === "ar" ? "ar" : "en";
  const owner = normalizeSpecialist(specialist);
  let labels = [...(PLANS[owner]?.[lang] || PLANS.general[lang])];
  let kinds;
  if (requiresApproval) {
    // Prepare -> (approval gate) -> execute -> verify -> summary.
    // The gated step carries requiresApproval so the worker holds it
    // until the user approves the task; nothing consequential runs
    // before that. Approval plans stay fixed (the approval hash
    // covers the steps) but still end in a summary deliverable.
    labels = [labels[0], labels[1], PREPARE_STEP[lang], APPROVAL_STEP[lang], labels[3], SUMMARY_STEP[lang]];
    kinds = APPROVAL_KINDS;
  } else if (planner === "fixed") {
    kinds = PLAN_KINDS;
  } else {
    labels = [PLAN_STEP[lang], labels[1], labels[2], SUMMARY_STEP[lang]];
    kinds = PLANNER_KINDS;
  }
  return labels.map((label, i) => ({
    id: `step-${i + 1}`,
    label,
    status: "pending",
    dependsOn: i === 0 ? [] : [`step-${i}`],
    kind: kinds[i] || "work",
    specialist: owner,
    parallelSafe: false,
    ...(requiresApproval && label === APPROVAL_STEP[lang]
      ? { requiresApproval: true }
      : {}),
  }));
}

export function acknowledgement(language, { requiresApproval = false } = {}) {
  if (language === "ar") {
    return requiresApproval
      ? "جهّزت هذه المهمة في الخلفية، لكنها تحتاج موافقتك قبل تنفيذ الإجراء. راجع طلبك والخطة المعروضين في البطاقة، ووافق للمتابعة."
      : "بدأت العمل على هذه المهمة في الخلفية. تقدر تتابع تقدمها من قائمة المهام، وأكمل هنا متى ما رجعت.";
  }
  return requiresApproval
    ? "I've prepared this as a background task, but it needs your approval before the action is executed. Review your exact request and the plan on the card, then approve to continue."
    : "I've started this as a background task. You can follow its progress in the task list, and I'll have the result ready here.";
}

// -------------------------------------------------------------- classify
// Input: a string, or { text } / { messages }, plus optional
// { attachments, background, specialist, language }.
export function classifyRequest(input = {}) {
  const opts = typeof input === "string" ? { text: input } : (input || {});
  let text = typeof opts.text === "string" ? opts.text : "";
  if (!text && Array.isArray(opts.messages)) {
    for (let i = opts.messages.length - 1; i >= 0; i--) {
      if (opts.messages[i]?.role === "user" && typeof opts.messages[i].content === "string") {
        text = opts.messages[i].content;
        break;
      }
    }
  }
  const language = opts.language === "ar" || opts.language === "en"
    ? opts.language
    : detectLanguage(text);
  const specialist = opts.specialist
    ? normalizeSpecialist(opts.specialist)
    : detectSpecialist(text);
  const scheduleActions = approvedScheduleActions(text);
  const consequentialActions = scheduleActions.length
    ? [] : detectConsequentialActions(text);
  const requiresApproval = consequentialActions.length > 0;
  const { score, reasons } = complexityScore(text);

  const hasAttachments = Array.isArray(opts.attachments)
    ? opts.attachments.length > 0
    : !!opts.hasAttachments;
  // An explicit reminder/schedule request is handled directly by
  // the schedule tools (which create the future work), not by
  // starting that work as a background task right now.
  const complex = !scheduleActions.length &&
    (requiresApproval || score >= 2);
  // Background only when complex AND nothing pins it to this request:
  // attachments live only here, and a background step must not spawn
  // another background task.
  const background = complex && !hasAttachments && opts.background !== true;
  const plan = planSteps(specialist, language, { requiresApproval, planner: opts.planner === "fixed" ? "fixed" : "model" });
  const dag = validatePlanDag(plan);
  const objective = normalizeObjective(text);

  return {
    complexity: complex ? "complex" : "simple",
    mode: background ? "background" : "direct",
    background,
    specialist,
    language,
    requiresApproval,
    consequential: requiresApproval,
    consequentialActions,
    score,
    reasons: scheduleActions.length ? [...reasons, "schedule_request"] : requiresApproval ? [...reasons, "consequential_action"] : reasons,
    plan,
    // V6 core metadata (additive; chat/worker may persist it when
    // their slices adopt it — nothing here changes routing).
    // Objective text itself is not duplicated into classification:
    // fingerprint + size bind checkpoints without bloating logs.
    objective: {
      fingerprint: objective.fingerprint,
      chars: objective.chars,
      truncated: objective.truncated,
      language,
      specialist,
    },
    planDag: {
      valid: dag.ok,
      errors: dag.errors,
      layers: dag.layers,
      criticalPath: dag.criticalPath,
      parallelWidth: dag.parallelWidth,
    },
    budget: estimatePlanBudget(plan),
    limits: { ...DEFAULT_PLAN_LIMITS },
    ackText: acknowledgement(language, { requiresApproval }),
  };
}
