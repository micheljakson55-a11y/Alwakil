// Provider catalogue + privacy/cost gates.
//
// Zero-spend is the default. A paid provider is not enabled merely
// because a key exists: the owner must also set
// FTEEN_PAID_MODELS_ENABLED=1 (and should set a provider-side budget).
// Free routes are exact-model allowlists; environment overrides can
// only select a model already reviewed here.

export const META_MODELS = [
  "muse-ember-1.1",
  "muse-spark-1.3",
  "muse-wonder-1.0",
];
export const META_ECONOMY_MODEL = "muse-ember-1.1";
export const META_PRO_MODEL = "muse-spark-1.3";
export const META_HEAVY_MODEL = "muse-wonder-1.0";

export const CLOUDFLARE_AI_MODELS = [
  "@cf/openai/gpt-oss-20b",
  "@cf/openai/gpt-oss-120b",
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  "@cf/zai-org/glm-4.7-flash",
  "@cf/google/gemma-4-26b-a4b-it",
];
export const CLOUDFLARE_AI_DEFAULT_MODEL = CLOUDFLARE_AI_MODELS[0];
export const CLOUDFLARE_AI_HEAVY_MODEL = CLOUDFLARE_AI_MODELS[1];

// Gemini free rotation: client ids (pinned upstream in gemini.js).
// Per-model free quotas mean the second model is a real extra
// bucket when the primary is minute/day limited. Same privacy gate
// as the primary; never used for sensitive content.
export const GEMINI_FREE_ROTATION_MODELS = [
  "gemini-flash-lite-latest", // pinned upstream: gemini-3.5-flash-lite
  "gemini-3.1-flash-lite", // free of charge (ai.google.dev pricing, 2026-12-25)
  "gemini-2.5-flash",
];

export const GROQ_MODELS = [
  "openai/gpt-oss-120b",
  "openai/gpt-oss-20b",
];
export const GROQ_DEFAULT_MODEL = GROQ_MODELS[0];

// Reviewed 2026-12-25 against OpenRouter's public Models API.
// Aliases (~...-latest), contributor/training variants, dynamic
// routers (openrouter/free), and every non-:free id are excluded.
export const OPENROUTER_FREE_MODELS = [
  "google/gemma-4-31b-it:free",
  "z-ai/glm-5.3:free",
  "nvidia/nemotron-3.5-lightning:free",
  "nvidia/nemotron-3-ultra-550b-a55b:free",
  "google/gemma-4-26b-a4b-it:free",
  "prime-intellect/intellect-4:free",
  "recursive/flint-v1.1:free",
  "particle-ai/particle-1:free",
  "nvidia/nemotron-3.5-super-vl:free",
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
  "liquid/lfm-3-1.7b:free",
];
export const OPENROUTER_DEFAULT_MODEL = OPENROUTER_FREE_MODELS[0];

const truthy = (value) => ["1", "true", "yes", "on"].includes(
  String(value ?? "").trim().toLowerCase());
const falsy = (value) => ["0", "false", "no", "off"].includes(
  String(value ?? "").trim().toLowerCase());

export function paidModelsEnabled(env) {
  // Explicit opt-in only. FTEEN_ZERO_SPEND=1 always wins.
  if (truthy(env?.FTEEN_ZERO_SPEND)) return false;
  return truthy(env?.FTEEN_PAID_MODELS_ENABLED);
}
export function zeroSpendMode(env) {
  return !paidModelsEnabled(env);
}

// EEA + Switzerland + UK: Gemini API clients there must use Paid
// Services, so the free Gemini key is never used for those requests.
export const GEMINI_FREE_BLOCKED_COUNTRIES = new Set([
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE",
  "GR", "HU", "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT",
  "RO", "SK", "SI", "ES", "SE", "IS", "LI", "NO", "CH", "GB", "UK",
]);

// Narrow, high-signal patterns only. Broad single words (بطاقة,
  // مفتاح, صحي, token, bank, payment) poisoned ordinary chat: one
  // «بطاقة قرار» mention classified the whole conversation sensitive,
  // disabled the Gemini agent, and left Groq as the only route —
  // the recurring «الخادم غير متاح» failure. Account-access and
  // credential/finance/health specifics still gate hard.
const SENSITIVE_RE = new RegExp([
  "password|passcode|otp|one[- ]time code|api[_ -]?key|secret key|(?:access|auth) token",
  "iban|bank account|salary|credit card|debit card|account number|payment (?:card|details|info)",
  "passport|national id|identity card|date of birth|medical (?:record|diagnosis|history)|diagnosis|prescription|health record",
  "my (?:email|phone|address|inbox|calendar|drive|files?)\\b",
  "gmail|google drive|google calendar|whatsapp|telegram",
  "كلمة المرور|كلمه المرور|رمز التحقق|مفتاح (?:api|سري|الوصول)|حساب بنكي|راتب|بطاقة (?:ائتمان|بنكية|خصم|هوية)|آيبان|ايبان",
  "جواز السفر|رقم الهوية|الهوية الوطنية|تاريخ الميلاد|سجل طبي|تشخيص|وصفة طبية|بريدي|تقويمي|ملفاتي|واتساب|تيليغرام",
].join("|"), "i");

// Classify before any model is chosen. Connector context, private
// memory are sensitive by construction; attachment filenames are
// scanned too. Keyword
// detection is a conservative extra gate, not a guarantee: ordinary
// chat that the classifier misses still only goes to allowlisted
// free routes, and OpenRouter additionally gets ZDR/no-collection
// provider preferences with a zero max price.
export function classifyPrivacy({
  messages = [], attachments = [], connectorContext = null,
  hasPrivateMemory = false, country = "",
} = {}) {
  const reasons = [];
  if (connectorContext) reasons.push("connector");
  if (hasPrivateMemory) reasons.push("memory");
  const attachmentNames = (Array.isArray(attachments) ? attachments : [])
    .map((a) => typeof a?.name === "string" ? a.name : "").join(" ");
  // Scan the recent window that actually rides along as context
  // (agent history is char-budgeted; plain history is trimmed to
  // the same order). Scanning all 50 stored turns meant one old
  // keyword gated every future turn forever.
  const text = ((Array.isArray(messages) ? messages.slice(-16) : [])
    .map((m) => (typeof m?.content === "string" ? m.content : ""))
    .join("\n") + "\n" + attachmentNames)
    .slice(-40_000);
  if (SENSITIVE_RE.test(text)) reasons.push("keyword");
  const cc = String(country || "").trim().toUpperCase();
  const sensitive = reasons.some((r) => r !== "memory");
  return {
    // Memory alone is personal (name/preferences): OpenRouter is
    // excluded, Gemini Free may serve it outside blocked regions.
    // Connector/keyword content is sensitive: neither may serve it.
    dataClass: sensitive ? "sensitive"
      : reasons.length ? "personal" : "standard",
    reasons,
    country: cc || null,
    geminiFreeAllowed: !sensitive &&
      !GEMINI_FREE_BLOCKED_COUNTRIES.has(cc),
  };
}

export function countryFromRequest(request) {
  return request?.cf?.country ||
    request?.headers?.get?.("cf-ipcountry") || "";
}

export function allowlistedModel(env, envName, allowed, fallback) {
  const override = typeof env?.[envName] === "string"
    ? env[envName].trim() : "";
  return allowed.includes(override) ? override : fallback;
}

// Public, non-secret provider posture for /api/config and health.
// Booleans and model ids only; never keys, account ids, or tokens.
export function publicProviderConfig(env) {
  const paid = paidModelsEnabled(env);
  return {
    zeroSpend: !paid,
    paidModelsEnabled: paid,
    providers: {
      gemini: {
        configured: Boolean(env?.GEMINI_API_KEY),
        freePrivacyGate: true,
        rotationModels: [...GEMINI_FREE_ROTATION_MODELS],
      },
      cloudflareAi: {
        configured: Boolean(env?.AI?.run ||
          (env?.CLOUDFLARE_ACCOUNT_ID && env?.CLOUDFLARE_API_TOKEN)),
        binding: Boolean(env?.AI?.run),
        models: [...CLOUDFLARE_AI_MODELS],
      },
      groq: {
        configured: Boolean(env?.GROQ_API_KEY),
        models: [...GROQ_MODELS],
      },
      openrouter: {
        configured: Boolean(env?.OPENROUTER_API_KEY),
        freeAllowlist: [...OPENROUTER_FREE_MODELS],
        zdr: true,
        dataCollection: "deny",
        maxPriceUsd: 0,
      },
      // Prepared but NOT production routes: none of these offers a
      // free tier whose terms permit customer-facing production
      // (checked 2026-12-25, docs/free-model-apis.md). They stay
      // dormant unless a key exists AND the owner explicitly sets
      // FTEEN_EVAL_PROVIDERS_ENABLED=1 for evaluation traffic.
      extraEvalProviders: {
        enabled: truthy(env?.FTEEN_EVAL_PROVIDERS_ENABLED),
        cerebras: { configured: Boolean(env?.CEREBRAS_API_KEY), productionFree: false },
        mistral: { configured: Boolean(env?.MISTRAL_API_KEY), productionFree: false },
        nvidia: { configured: Boolean(env?.NVIDIA_API_KEY), productionFree: false },
        sambanova: { configured: Boolean(env?.SAMBANOVA_API_KEY), productionFree: false },
      },
      meta: {
        configured: Boolean(env?.MODEL_API_KEY || env?.META_MODEL_API_KEY),
        enabled: paid && Boolean(env?.MODEL_API_KEY || env?.META_MODEL_API_KEY),
        models: [...META_MODELS],
      },
      claude: {
        configured: Boolean(env?.CLAUDE_API_KEY || env?.ANTHROPIC_API_KEY),
        enabled: paid && Boolean(env?.CLAUDE_API_KEY || env?.ANTHROPIC_API_KEY),
      },
      geminiPro: {
        configured: Boolean(env?.GEMINI_PRO_API_KEY),
        enabled: paid && Boolean(env?.GEMINI_PRO_API_KEY),
      },
    },
  };
}

export { truthy as envFlagOn, falsy as envFlagOff };
