// Dynamic, conservative tool-declaration selection for agent runs.
//
// Why: declaring every enabled tool (30+ schemas across browser, code,
// Google connectors, schedules) on every turn wastes thousands of input
// tokens (burning Gemini free quota and Groq's 8k TPM cap), adds latency,
// and degrades tool-selection accuracy.
//
// Safety contract (fail-open where it matters):
//   - Core tools (web_search, fetch_page, create_file, present_decision)
//     are always kept when enabled.
//   - Any tool referenced by selectedSkills, fileDeliverable, active
//     contexts (connectorContext / scheduleContext / browser / project),
//     or prior tool history in the conversation is always kept.
//   - Unknown / extension / MCP tools are kept by default so new tools
//     are never silently hidden.
//   - Callers can pass { allTools: true } to bypass filtering completely.

const CORE_TOOLS = new Set([
  "web_search",
  "fetch_page",
  "create_file",
  "present_decision",
]);

const BROWSER_RE =
  /\b(?:browser|browse|website|webpage|web page|site|url|https?:\/\/|click|scroll|screenshot|fill (?:out|in)|form|login|sign in|navigate|open (?:the )?(?:page|link|site)|check (?:the )?(?:page|site|store))\b|(?:تصفح|متصفح|موقع|صفحة|رابط|لقطة شاشة|اضغط|انقر|نموذج|عبّي|عبي|املأ|افتح الموقع|افتح الصفحة|افتح الرابط|جرّب الموقع|تفقد الموقع)/i;

const CODE_RE =
  /\b(?:code|script|program|python|javascript|node\.?js|typescript|run tests?|unit test|execute|debug|compile|syntax error|stack trace|algorithm|function|bug|fix (?:the )?(?:code|bug|error|test)|calculate|compute|simulate|benchmark|refactor)\b|(?:كود|برمج|برمجة|سكربت|بايثون|جافاسكربت|شغّل الكود|شغل الكود|نفّذ الكود|اختبار|اختبارات|خطأ برمجي|صحح الكود|أصلح الكود|اصلح الكود|خوارزمية|معادلة|احسب بالكود)/i;

const SCHEDULE_RE =
  /\b(?:remind(?:er)?|schedule|alarm|recurring|every (?:day|week|month|morning|evening|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|tomorrow at|notify me|cron|cancel (?:my )?(?:reminder|schedule)|list (?:my )?(?:reminders|schedules))\b|(?:ذكّر|ذكرني|تذكير|تذكيرات|جدول|جدولة|منبه|موعد يومي|كل يوم|كل أسبوع|كل اسبوع|كل شهر|كل صباح|كل مساء|ألغِ التذكير|الغي التذكير|ألغ التذكير|قائمة التذكيرات|التذكيرات|مهامي المجدولة)/i;

const CONNECTOR_PATTERNS = {
  gmail: /\b(?:g?mail|e-?mail|inbox|unread|drafts?|reply|messages?|sender|subject)\b|(?:إيميل|ايميل|بريد|جيميل|الوارد|صندوق الوارد|رسائلي|مسودة|مسودات|أرسل بريد|ارسل بريد|رسالة بريد)/i,
  calendar: /\b(?:calendar|meeting|event|appointment|busy|free slot|reschedule|invite|agenda)\b|(?:تقويم|التقويم|اجتماع|موعد|مواعيد|حدث|أحداث|احداث|جدولي|أعد جدولة|اعد جدولة|كالندر)/i,
  drive: /\b(?:google drive|drive|folder|shared file|upload(?:ed)? file|my files)\b|(?:درايف|جوجل درايف|قوقل درايف|مجلد|ملفاتي|ملف في درايف)/i,
  docs: /\b(?:google docs?|gdoc|document in drive)\b|(?:مستندات جوجل|جوجل دوكس|قوقل دوكس|مستند جوجل)/i,
  sheets: /\b(?:google sheets?|spreadsheet|gsheet|cells?|rows?|columns?)\b|(?:جداول جوجل|شيت|جوجل شيت|قوقل شيت|جدول بيانات)/i,
  slides: /\b(?:google slides?|presentation deck|gslide)\b|(?:عروض جوجل|جوجل سلايدز|قوقل سلايدز|شرائح)/i,
  maps: /\b(?:maps?|directions?|nearby|restaurant|cafe|route|distance|location|address|open now|rating|place)\b|(?:خرائط|خريطة|اتجاهات|قريب|بالقرب|مطعم|مقهى|طريق|مسافة|موقع|عنوان|مفتوح الآن|تقييم|مكان|قوقل ماب|جوجل ماب)/i,
};

const PUBLIC_DATA_PATTERNS = {
  get_weather: /\b(?:weather|forecast|temperature|rain|humidity|hot|cold)\b|(?:طقس|الجو|حرارة|مطر|رطوبة|توقعات الطقس|درجة الحرارة)/i,
  convert_currency: /\b(?:convert|exchange rate|currency|usd|sar|eur|dollar|riyal)\b|(?:حوّل|حول|سعر الصرف|عملة|دولار|ريال|يورو|جنيه)/i,
  lookup_reference: /\b(?:paper|arxiv|doi|citation|academic|book|novel|author|hacker news)\b|(?:ورقة بحثية|بحث علمي|كتاب|رواية|مؤلف|مرجع|دراسة منشورة)/i,
};

const CODE_TOOLS = new Set([
  "create_project",
  "write_code",
  "execute_code",
  "read_execution_output",
  "inspect_errors",
  "run_tests",
  "export_project",
]);

function connectorServiceOf(toolName) {
  for (const service of ["gmail", "calendar", "drive", "docs", "sheets", "slides", "maps"]) {
    if (toolName.startsWith(`${service}_`)) return service;
  }
  return null;
}

function userTextFromMessages(messages) {
  if (!Array.isArray(messages)) return "";
  const parts = [];
  // Recent user turns carry ongoing intent (e.g., "yes, click the next button").
  for (let i = messages.length - 1; i >= 0 && parts.length < 3; i--) {
    const m = messages[i];
    if (m?.role === "user" && typeof m.content === "string" && m.content.trim()) {
      parts.push(m.content);
    }
  }
  return parts.join("\n");
}

function connectorServicesFromContext(connectorContext) {
  const active = new Set();
  if (!connectorContext || typeof connectorContext !== "object") return active;
  for (const key of ["approvedServices", "writeServices", "sensitiveServices"]) {
    for (const svc of Array.isArray(connectorContext[key]) ? connectorContext[key] : []) {
      if (typeof svc === "string" && svc) active.add(svc.toLowerCase());
    }
  }
  return active;
}

export function selectToolDeclarations(declarations, {
  messages = [],
  text = "",
  selectedSkills = [],
  fileDeliverable = null,
  connectorContext = null,
  scheduleContext = null,
  hasActiveBrowser = false,
  hasActiveProject = false,
  priorTools = [],
  allTools = false,
} = {}) {
  const list = Array.isArray(declarations) ? declarations : [];
  if (allTools || list.length <= 6) {
    return {
      declarations: list,
      selectedNames: list.map((d) => d.name),
      droppedNames: [],
      total: list.length,
      declared: list.length,
      filtered: false,
    };
  }

  const combinedText = `${text || ""}\n${userTextFromMessages(messages)}`.trim();
  const skillIds = new Set(
    (Array.isArray(selectedSkills) ? selectedSkills : [])
      .map((s) => (typeof s === "string" ? s : s?.id))
      .filter(Boolean)
  );
  const skillTools = new Set(
    (Array.isArray(selectedSkills) ? selectedSkills : [])
      .flatMap((s) => (Array.isArray(s?.tools) ? s.tools : []))
      .filter(Boolean)
  );
  const priorSet = new Set(Array.isArray(priorTools) ? priorTools : []);
  const activeConnectors = connectorServicesFromContext(connectorContext);

  const wantBrowser =
    hasActiveBrowser ||
    skillIds.has("browser-task") ||
    [...priorSet].some((n) => n.startsWith("browser_")) ||
    BROWSER_RE.test(combinedText);

  const wantCode =
    hasActiveProject ||
    skillIds.has("coding-fix") ||
    [...priorSet].some((n) => CODE_TOOLS.has(n)) ||
    CODE_RE.test(combinedText);

  const wantSchedule =
    Boolean(scheduleContext) ||
    [...priorSet].some((n) => n.startsWith("schedule_")) ||
    SCHEDULE_RE.test(combinedText);

  const wantedServices = new Set(activeConnectors);
  for (const [service, re] of Object.entries(CONNECTOR_PATTERNS)) {
    if (re.test(combinedText) || [...priorSet].some((n) => n.startsWith(`${service}_`))) {
      wantedServices.add(service);
    }
  }
  // If Gmail/Drive/Docs/Sheets/Slides is active via Google Drive ecosystem, keep Drive alongside Docs/Sheets/Slides.
  if (wantedServices.has("docs") || wantedServices.has("sheets") || wantedServices.has("slides")) {
    wantedServices.add("drive");
  }

  const selected = [];
  const droppedNames = [];
  for (const decl of list) {
    const name = decl?.name;
    if (!name) continue;
    let keep = false;
    if (CORE_TOOLS.has(name) || priorSet.has(name) || skillTools.has(name)) {
      keep = true;
    } else if (name === "create_file" && fileDeliverable) {
      keep = true;
    } else if (name.startsWith("browser_")) {
      keep = wantBrowser;
    } else if (CODE_TOOLS.has(name)) {
      keep = wantCode;
    } else if (name.startsWith("schedule_")) {
      keep = wantSchedule;
    } else if (PUBLIC_DATA_PATTERNS[name]) {
      keep = PUBLIC_DATA_PATTERNS[name].test(combinedText);
    } else {
      const svc = connectorServiceOf(name);
      // Unknown / custom / MCP tools default to kept so new capabilities remain visible.
      keep = svc ? wantedServices.has(svc) : true;
    }
    if (keep) selected.push(decl);
    else droppedNames.push(name);
  }

  return {
    declarations: selected,
    selectedNames: selected.map((d) => d.name),
    droppedNames,
    total: list.length,
    declared: selected.length,
    filtered: droppedNames.length > 0,
  };
}
