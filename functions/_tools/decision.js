// present_decision tool: the agent prepares options instead of
// asking an open-ended question. Choice/decline only — consequential
// action options are created server-side by the approval flow, so
// the model can never mint an executable action through a card.
import { createDecisionCard } from "./decision-cards.js";
import { ToolError } from "./errors.js";

export const presentDecisionTool = {
  name: "present_decision",
  description:
    "Present a «يحتاج قرارك» decision card with 2-4 tappable options when you need the user's choice between prepared alternatives, instead of asking an open-ended question. summary = before-summary: what you found/prepared, factual, with real counts only. Each option: label = short verb phrase in the user's language; effect = exactly what happens/changes if chosen (scope and counts; flag anything irreversible); kind = choice (with value = the answer text that resumes the conversation) or decline (safe keep/nothing-changes). Always include a decline option when doing nothing is viable. After calling this, end your turn with at most one short line; do not repeat the options in text and do not act on any option before the user taps.",
  risk: "artifact",
  permission: { level: "artifact" },
  untrustedOutput: false,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["summary", "options"],
    properties: {
      summary: { type: "string", minLength: 1, maxLength: 400 },
      options: {
        type: "array", minItems: 2, maxItems: 4,
        items: {
          type: "object", additionalProperties: false,
          required: ["label", "effect", "kind"],
          properties: {
            label: { type: "string", minLength: 1, maxLength: 60 },
            effect: { type: "string", minLength: 1, maxLength: 240 },
            kind: { type: "string", enum: ["choice", "decline"] },
            value: { type: "string", maxLength: 500 },
          },
        },
      },
    },
  },
  isConfigured: (env) => Boolean(env?.FATEEN_KV),
  async handler(args, ctx) {
    if (!ctx?.userId) {
      throw new ToolError(503, "decision_unavailable",
        "Decision cards need a signed session. Ask the question in text instead.");
    }
    let card;
    try {
      card = await createDecisionCard(ctx.env.FATEEN_KV, {
        userId: ctx.userId,
        summary: args.summary,
        options: args.options,
        taskId: ctx.taskId || null,
      });
    } catch (err) {
      throw new ToolError(400, "invalid_decision", err.message);
    }
    return {
      decisionCard: card,
      presented: true,
      instruction:
        "Decision card shown to the user. End your turn now with at most one short line. Do not repeat the options, do not ask the question again in text, and do not act on any option until the user taps one.",
    };
  },
};
