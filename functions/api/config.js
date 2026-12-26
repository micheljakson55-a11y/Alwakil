// GET /api/config — public, non-secret client configuration.
//
// Lets the frontend learn, without a redeploy, whether the owner has
// turned on bot protection:
//   { turnstileSiteKey: string|null,  // TURNSTILE_SITE_KEY (public by design)
//     sessionRequired: boolean,       // REQUIRE_SESSION=1
//     dailyLimit: number|null }       // DAILY_LIMIT when the KV quota is on
// Never returns secrets. With nothing configured the app behaves exactly
// as before (no widget, no session).

import { envString, flagOn, errorResponse, jsonResponse } from "../_security/flags.js";
import { quotaLimits } from "../_security/quota.js";
import { supabaseConfig } from "../_security/supabase.js";
import { publicGoogleConfig } from "../_connectors/google.js";
import { publicMessagingConfig } from "../_connectors/messaging.js";
import { ownerDashboardConfigured } from "../_health.js";
import {
  PLANS, POINT_COSTS, pointsDisabled, premiumModelConfig, publicCheckoutConfig,
} from "../_billing/subscriptions.js";
import { publicProviderConfig } from "../_providers/catalog.js";
import { SKILL_PACKS } from "../_agent/skills.js";
import { mcpClientStatus } from "../_connectors/mcp-client.js";
import { memorySubstrate } from "../_memory-substrate.js";
import { toolEngineRoutes } from "../_agent/openai-tool-engine.js";
import { publicSearchConfig } from "../_tools/search.js";

export function publicConfig(env) {
  const siteKey = envString(env, "TURNSTILE_SITE_KEY");
  const sb = supabaseConfig(env);
  return {
    turnstileSiteKey: siteKey || null,
    sessionRequired: flagOn(env, "REQUIRE_SESSION"),
    // Legacy field kept for old clients; points below are the real
    // user-facing allowance (30/day free, Pro 6000/month).
    // Independent of pointsDisabled: the daily cap stays enforced.
    dailyLimit: (env?.RATE_LIMIT || env?.FATEEN_KV) ? quotaLimits(env).session : null,
    billing: {
      pointsDisabled: pointsDisabled(env),
      plans: PLANS,
      costs: POINT_COSTS,
      checkout: publicCheckoutConfig(env),
      premiumModels: premiumModelConfig(env),
    },
    // Public by design (anon/publishable key + RLS). Service key never leaves server.
    accounts: sb.configured
      ? { enabled: true, supabaseUrl: sb.url, supabaseAnonKey: sb.anonKey }
      : { enabled: false },
    // No client id/secret: OAuth starts server-side after sign-in.
    connectors: { google: publicGoogleConfig(env), ...publicMessagingConfig(env) },
    schedules: { enabled: Boolean(env?.FATEEN_KV), defaultTimezone: "Asia/Riyadh", push: false },
    aiProviders: publicProviderConfig(env),
    // Provider names only, never keys: lets QA verify the search chain live.
    search: publicSearchConfig(env),
    taskRuntime: env?.TASK_RUNTIME === "do" && env?.TASK_RUNNER ? "do" : "kv",
    ownerDashboard: ownerDashboardConfigured(env),
    agent: { skills: SKILL_PACKS.map(x=>({id:x.id,version:x.version})), mcp: mcpClientStatus(env), memorySubstrate: memorySubstrate(env), secondToolEngine: toolEngineRoutes(env).length>0, subagents: {enabled:true,maxParallel:3,maxDepth:1} },
  };
}

export async function onRequest({ request, env }) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return errorResponse(405, "method_not_allowed", "Only GET is supported.", { Allow: "GET, HEAD" });
  }
  return jsonResponse(publicConfig(env));
}
