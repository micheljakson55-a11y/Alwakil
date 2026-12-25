// «يحتاج قرارك» decisions: signed session identity only; the
// client sends cardId + optionId and nothing else. The card was
// created server-side bound to this user; deciding marks it decided
// before any execution (double-tap/replay cannot double-execute).
//
// Outcomes (after-summary) are stored on the card and returned:
// what was chosen, what actually happened, what stayed untouched,
// failures stated honestly.
import { errorResponse, jsonResponse, readJsonBody, routePrelude } from "../_db.js";
import { storageGate, withApiLog } from "../_security/gate.js";
import {
  decideDecisionCard, getDecisionCard, publicDecisionCard, setDecisionOutcome,
} from "../_tools/decision-cards.js";
import {
  decideApprovalRequest, loadApprovalExecution,
} from "../_tools/approval-requests.js";
import { executeTool, toolRegistry } from "../_tools/index.js";
import { policiesFromEnv } from "../_tools/policy.js";

export const onRequest = withApiLog("decisions", handle);

const ERRORS = {
  not_found: [404, "هذه البطاقة غير موجودة أو ليست لك. / This card was not found."],
  already_decided: [409, "سبق اتخاذ قرار في هذه البطاقة. / This card was already decided."],
  expired: [409, "انتهت صلاحية هذه البطاقة. اطلب من فطين تجهيزها من جديد. / This card expired; ask Fteen to prepare it again."],
  invalid_option: [400, "خيار غير صالح لهذه البطاقة. / That option is not part of this card."],
};

function resultSummaryText(result) {
  if (!result || typeof result !== "object") return "";
  if (result.artifact) return `created ${result.artifact.filename || "file"}`;
  if (typeof result.summary === "string") return result.summary.slice(0, 240);
  if (typeof result.message === "string") return result.message.slice(0, 240);
  const keys = Object.keys(result).filter((k) => k !== "decisionCard");
  return keys.length ? keys.slice(0, 6).join(", ") : "";
}

async function handle({ request, env }, meta = {}) {
  const pre = routePrelude(request, env, { methods: ["GET", "POST"], bucket: "decisions" });
  if (pre) return pre;
  const gate = await storageGate(request, env);
  if (gate.error) return gate.error;
  const userId = gate.session?.gid;
  if (!userId) return errorResponse(401, "session_required", "Sign in session required.");
  meta.session = true;
  const kv = env.FATEEN_KV;

  if (request.method === "GET") {
    const id = new URL(request.url).searchParams.get("id");
    const card = id ? await getDecisionCard(kv, id, userId) : null;
    return card
      ? jsonResponse({ card: publicDecisionCard(card) })
      : errorResponse(404, "not_found", ERRORS.not_found[1]);
  }

  const body = await readJsonBody(request);
  if (typeof body.cardId !== "string" || typeof body.optionId !== "string") {
    return errorResponse(400, "invalid_request", "cardId and optionId required.");
  }
  const decided = await decideDecisionCard(kv, {
    cardId: body.cardId, optionId: body.optionId, userId,
  });
  if (!decided.ok) {
    const [status, message] = ERRORS[decided.code] || [409, "Decision failed."];
    return jsonResponse(
      { error: { code: decided.code, message }, ...(decided.card ? { card: decided.card } : {}) },
      status);
  }

  const { option, record } = decided;
  const ar = /[\u0600-\u06FF]/.test(record.summary + option.label);
  let outcome;
  let resumeText = null;

  if (option.kind === "choice") {
    resumeText = option.value;
    outcome = {
      status: "resuming",
      text: ar
        ? `اخترت: ${option.label}. ${option.effect}`
        : `You chose: ${option.label}. ${option.effect}`,
    };
  } else if (option.kind === "decline") {
    if (option.approvalRequestId) {
      await decideApprovalRequest(kv, {
        requestId: option.approvalRequestId, userId, decision: "reject",
      }).catch(() => null);
    }
    outcome = {
      status: "declined",
      text: ar
        ? `اخترت: ${option.label}. ما تنفّذ شيء، وكل شيء بقى مثل ما هو.`
        : `You chose: ${option.label}. Nothing was executed; everything stayed as it was.`,
    };
  } else {
    // action: approve the exact request (issues the single-use
    // grant server-side), then execute exactly that tool+args once.
    const approval = await decideApprovalRequest(kv, {
      requestId: option.approvalRequestId, userId, decision: "approve",
    }).catch(() => null);
    if (!approval?.ok) {
      outcome = {
        status: "failed",
        text: ar
          ? `اخترت: ${option.label}، لكن الموافقة لم تعد صالحة (${approval?.code || "unavailable"})، فما تنفّذ شيء.`
          : `You chose: ${option.label}, but the approval was no longer valid (${approval?.code || "unavailable"}), so nothing was executed.`,
      };
    } else if (record.taskId) {
      // Background task: wake it; it re-runs with the grant bound to
      // the exact action. Report honestly that it is resuming.
      try {
        await env.TASK_QUEUE?.send({
          taskId: record.taskId, guestId: userId,
          approvalRequestId: option.approvalRequestId,
        });
      } catch { /* task polling/recovery still reconciles */ }
      outcome = {
        status: "resuming",
        text: ar
          ? `اخترت: ${option.label}. وافقت على الإجراء بالضبط، والمهمة تستأنف تنفيذه الآن.`
          : `You chose: ${option.label}. The exact action was approved and the task is resuming it now.`,
      };
    } else {
      const execution = await loadApprovalExecution(
        kv, option.approvalRequestId, userId).catch(() => null);
      if (!execution) {
        outcome = {
          status: "failed",
          text: ar
            ? `اخترت: ${option.label}، لكن تعذّر تحميل إذن التنفيذ، فما تنفّذ شيء.`
            : `You chose: ${option.label}, but the execution grant could not be loaded, so nothing was executed.`,
        };
      } else {
        try {
          const result = await executeTool(toolRegistry, {
            name: option.tool, args: option.args, env,
            origin: new URL(request.url).origin,
            policies: policiesFromEnv(env),
            userId,
            approval: {
              userId, grantId: execution.grantId,
              nonce: execution.nonce, store: execution.store,
            },
          });
          const detail = resultSummaryText(result);
          outcome = {
            status: "done",
            text: ar
              ? `اخترت: ${option.label}. تنفّذ ${option.tool} مرة وحدة بالإعدادات المعروضة${detail ? ` (${detail})` : ""}، ولا شيء غيره تغيّر.`
              : `You chose: ${option.label}. ${option.tool} ran once with exactly the settings shown${detail ? ` (${detail})` : ""}; nothing else changed.`,
          };
        } catch (err) {
          outcome = {
            status: "failed",
            text: ar
              ? `اخترت: ${option.label}، لكن التنفيذ فشل: ${String(err?.message || err).slice(0, 240)}`
              : `You chose: ${option.label}, but execution failed: ${String(err?.message || err).slice(0, 240)}`,
          };
        }
      }
    }
  }

  const card = await setDecisionOutcome(kv, record.id, userId, outcome);
  return jsonResponse({ card, outcome, ...(resumeText ? { resumeText } : {}) });
}
