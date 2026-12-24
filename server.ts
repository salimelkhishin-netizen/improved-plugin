// room-plugin-cognitive-amplifier backend: unified Next Step advisor + strategic Prompt Enhancer.
import { buildThreadBrief, sanitizeLlmBriefLine, type CachedThreadBrief } from "./lib/thread-brief";
import { isRandomModel, RANDOM_MODEL_LABEL, RANDOM_MODEL_SELECTION } from "./lib/random-model";
import { createHash } from "node:crypto";
import {
  cliCommand,
  defineCli,
  defineRpcContract,
  PluginCliError,
  type RoomPluginApi,
} from "@cloudroom/plugin-sdk";
import { z } from "zod";
import { cleanInferredGoal, cleanRationale, DEEP_THINK_STAGE_COUNT, DEEP_THINK_STAGES, isQuoteGrounded, promptAddsAction, runDeepThinkChain } from "./deep-think";
import {
  aggregateModelUsageRows,
  aggregateNextStepOutcomeRows,
  classifyPostEditSubmission,
  compareModelAcceptance,
  computeEditedJuiceCredit,
  computePromptSimilarityPct,
  computeWordsChangedPct,
  fisherExactTwoSidedP,
  formatNextStepStatsCli,
  formatPValue,
  hashNextStepText,
  normalizeStatsModelLabel,
  wilsonConfidenceInterval,
  type AmplifierUsageFeature,
  type EnhanceModelStats,
  type EnhanceOutcomeEventRow,
  type ModelHealthEntry,
  type ModelUsageRow,
  type NextStepOutcomeRow,
  type NextStepSource,
  type NextStepStatsSummary,
} from "./lib/next-step-stats";
import {
  buildSteeringScanPrompt,
  cleanScannedUserMessage,
  DEFAULT_STEERING_PLACEHOLDER,
  DEFAULT_STEERING_TEMPLATE,
  resolveCustomSteering,
  sanitizeSteeringScanOutput,
  type ScannedThreadSample,
} from "./lib/steering-scan";
export {
  aggregateModelUsageRows,
  aggregateNextStepOutcomeRows,
  buildSteeringScanPrompt,
  classifyPostEditSubmission,
  cleanInferredGoal,
  compareModelAcceptance,
  fisherExactTwoSidedP,
  formatPValue,
  wilsonConfidenceInterval,
  cleanRationale,
  cleanScannedUserMessage,
  computeEditedJuiceCredit,
  computePromptSimilarityPct,
  computeWordsChangedPct,
  DEFAULT_STEERING_PLACEHOLDER,
  DEFAULT_STEERING_TEMPLATE,
  formatNextStepStatsCli,
  hashNextStepText,
  isQuoteGrounded,
  normalizeStatsModelLabel,
  promptAddsAction,
  resolveCustomSteering,
  runDeepThinkChain,
  sanitizeSteeringScanOutput,
};
export type { ModelHealthEntry, NextStepStatsSummary };

const VALID_REASONING_LEVELS = new Set([
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "ultracode",
] as const);

type ValidReasoningLevel =
  | "none"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra"
  | "ultracode";

const VALID_SERVICE_TIERS = new Set(["default", "fast", "ultrafast"] as const);
type ValidServiceTier = "default" | "fast" | "ultrafast";

function asReasoningLevel(value: string | null | undefined): ValidReasoningLevel | undefined {
  if (!value) return undefined;
  const lower = value.trim().toLowerCase();
  return VALID_REASONING_LEVELS.has(lower as ValidReasoningLevel)
    ? (lower as ValidReasoningLevel)
    : undefined;
}

function asServiceTier(value: string | null | undefined): ValidServiceTier | undefined {
  if (!value) return undefined;
  const lower = value.trim().toLowerCase();
  return VALID_SERVICE_TIERS.has(lower as ValidServiceTier)
    ? (lower as ValidServiceTier)
    : undefined;
}

const modelSelectionSchema = z.object({
  providerId: z.string().min(1),
  model: z.string().min(1),
  reasoningLevel: z.string().nullable().optional(),
  serviceTier: z.string().nullable().optional(),
});

export type AmplifierModelSelection = z.infer<typeof modelSelectionSchema>;

const DEFAULT_MODEL: AmplifierModelSelection = {
  providerId: "acp-antigravity",
  model: "gemini-4-neon",
  reasoningLevel: "high",
};

const DEFAULT_NEXT_STEP_MODEL: AmplifierModelSelection = {
  providerId: "codex",
  model: "gpt-5.6-luna",
  reasoningLevel: "high",
};

const NEXT_STEP_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    done: { type: "boolean" },
    prompt: { type: "string" },
    rationale: { type: "string" },
    inferredGoal: { type: "string" },
    tldrOrigin: { type: "string" },
    tldrNow: { type: "string" },
  },
  required: ["done", "prompt", "rationale", "inferredGoal", "tldrOrigin", "tldrNow"],
  additionalProperties: false,
};

const STEERING_OUTPUT_SCHEMA = {
  type: "object",
  properties: { suggestion: { type: "string" } },
  required: ["suggestion"],
  additionalProperties: false,
};

const ENHANCE_OUTPUT_SCHEMA = {
  type: "object",
  properties: { changed: { type: "boolean" }, enhanced: { type: "string" }, summary: { type: "string" } },
  required: ["changed", "enhanced", "summary"],
  additionalProperties: false,
};

const DEEP_THINK_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    mission: { type: "string" },
    currentObjective: { type: "string" },
    status: { type: "string" },
    completionNote: { type: "string" },
    constraints: { type: "array", items: { type: "string" } },
    decisions: { type: "array", items: { type: "string" } },
    superseded: { type: "array", items: { type: "string" } },
    confidence: { type: "string" },
    sourceId: { type: "string" },
    quote: { type: "string" },
    options: {
      type: "array",
      items: {
        type: "object",
        properties: {
          prompt: { type: "string" },
          why: { type: "string" },
          risk: { type: "string" },
        },
        required: ["prompt", "why", "risk"],
        additionalProperties: false,
      },
    },
    pick: { type: "number" },
    aligned: { type: "boolean" },
    done: { type: "boolean" },
    gap: { type: "string" },
    clarify: { type: "boolean" },
    prompt: { type: "string" },
    rationale: { type: "string" },
    accept: { type: "boolean" },
    mismatch: { type: "string" },
  },
  additionalProperties: false,
};

function isOnDeviceEnhancerModel(selection: AmplifierModelSelection): boolean {
  return selection.providerId === "pi" && selection.model === "apple-fm/system";
}

function supportsAirlockPi(selection: AmplifierModelSelection): boolean {
  return isOnDeviceEnhancerModel(selection) || (selection.providerId === "pi" && /^(?:codeburst|venice-direct)\/[a-z0-9][a-z0-9._-]*$/i.test(selection.model));
}

function supportsAirlockNextStep(selection: AmplifierModelSelection): boolean {
  return supportsAirlockPi(selection) ||
    (["codex", "acp-grok", "acp-antigravity"].includes(selection.providerId) && /^[a-z0-9][a-z0-9._-]*$/i.test(selection.model));
}

function nextStepReasoningEffort(level: AmplifierModelSelection["reasoningLevel"], allowXhigh = false) {
  const effort = asReasoningLevel(level);
  switch (effort) {
    case "none":
    case "low":
    case "medium":
    case "high":
      return effort;
    case undefined:
      return "medium";
    default:
      return allowXhigh ? "xhigh" : "high";
  }
}


const suggestionSchema = z.object({
  threadId: z.string(),
  turnKey: z.string(),
  prompt: z.string(),
  rationale: z.string(),
  inferredGoal: z.string().optional(),
  done: z.boolean(),
  needsClarification: z.boolean().optional(),
  source: z.enum(["next-step", "deep-think"]).optional(),
  modelLabel: z.string(),
  randomModel: z.boolean().optional(),
  dismissed: z.boolean(),
  canRestore: z.boolean().optional(),
  updatedAt: z.number(),
});

export type NextStepSuggestion = z.infer<typeof suggestionSchema>;

const nextStepResponseSchema = z.object({
  status: z.enum(["ready", "generating", "idle", "disabled", "unsupported", "error"]),
  suggestion: suggestionSchema.nullable(),
  error: z.string().nullable(),
  modelLabel: z.string(),
  autoSuggest: z.boolean(),
});

export type NextStepStatusResponse = z.infer<typeof nextStepResponseSchema>;

const threadNextStepSchema = z.object({
  threadId: z.string(),
  enabled: z.boolean(),
  enabledOverride: z.boolean().nullable(),
  briefEnabled: z.boolean(),
  briefEnabledOverride: z.boolean().nullable(),
  model: modelSelectionSchema,
  modelOverride: modelSelectionSchema.nullable(),
});
export type ThreadNextStepSettings = z.infer<typeof threadNextStepSchema>;

const threadEnhancerModelSchema = z.object({
  threadId: z.string(),
  model: modelSelectionSchema,
  modelOverride: modelSelectionSchema.nullable(),
  defaultModel: modelSelectionSchema,
  localOnly: z.boolean(),
});
export type ThreadEnhancerModel = z.infer<typeof threadEnhancerModelSchema>;

const deepThinkStatusSchema = z.object({
  status: z.enum(["idle", "running", "ready", "error", "cancelled"]),
  stage: z.string(),
  stageIndex: z.number(),
  stageCount: z.number(),
  suggestion: suggestionSchema.nullable(),
  evidence: z.string(),
  error: z.string().nullable(),
});

export type DeepThinkStatus = z.infer<typeof deepThinkStatusSchema>;

const nextStepSourceStatsSchema = z.object({
  source: z.enum(["next-step", "deep-think"]),
  totalShown: z.number(),
  totalDecided: z.number(),
  sentDirect: z.number(),
  sentEdited: z.number(),
  ignoredOwnPrompt: z.number(),
  acceptanceRatePct: z.number().nullable(),
  juiceScorePct: z.number().nullable(),
  juiceScorePoints: z.number(),
});

const modelUsageEntrySchema = z.object({
  modelLabel: z.string(),
  providerId: z.string(),
  modelId: z.string(),
  runs: z.number(),
  usageSharePct: z.number(),
  fallbackRuns: z.number(),
});

const featureModelUsageSchema = z.object({
  totalRuns: z.number(),
  models: z.array(modelUsageEntrySchema),
});

const nextStepModelStatsSchema = z.object({
  modelLabel: z.string(),
  runs: z.number(),
  usageSharePct: z.number().nullable(),
  fallbackRuns: z.number(),
  totalShown: z.number(),
  totalDecided: z.number(),
  sentDirect: z.number(),
  sentEdited: z.number(),
  ignoredOwnPrompt: z.number(),
  acceptanceRatePct: z.number().nullable(),
  juiceScorePct: z.number().nullable(),
  juiceScorePoints: z.number(),
  directRatePct: z.number().nullable(),
  editRatePct: z.number().nullable(),
  avgEditSimilarityPct: z.number().nullable(),
  avgEditWordsChangedPct: z.number().nullable(),
});

const nextStepStatsSchema = z.object({
  windowDays: z.number().nullable(),
  totalShown: z.number(),
  totalDecided: z.number(),
  sentDirect: z.number(),
  sentEdited: z.number(),
  ignoredOwnPrompt: z.number(),
  dismissedOnly: z.number(),
  pending: z.number(),
  acceptanceRatePct: z.number().nullable(),
  juiceScorePct: z.number().nullable(),
  juiceScorePoints: z.number(),
  directRatePct: z.number().nullable(),
  editRatePct: z.number().nullable(),
  ignoreRatePct: z.number().nullable(),
  avgEditSimilarityPct: z.number().nullable(),
  avgEditWordsChangedPct: z.number().nullable(),
  bySource: z.array(nextStepSourceStatsSchema),
  bySuggestedDone: z.object({
    active: z.object({
      totalDecided: z.number(),
      sentDirect: z.number(),
      sentEdited: z.number(),
      ignoredOwnPrompt: z.number(),
    }),
    done: z.object({
      totalDecided: z.number(),
      ignoredOwnPrompt: z.number(),
    }),
  }),
  byModel: z.array(nextStepModelStatsSchema),
  enhanceByModel: z.array(z.object({
    modelLabel: z.string(),
    accepted: z.number(),
    totalDecided: z.number(),
    acceptanceRatePct: z.number(),
  })),
  modelUsage: z.object({
    nextStep: featureModelUsageSchema,
    enhancer: featureModelUsageSchema,
    combined: featureModelUsageSchema,
  }),
  intelligenceBoost: z.object({
    scorePct: z.number().nullable(),
    boostPoints: z.number(),
    boostedTurns: z.number(),
    decidedTurns: z.number(),
    turnBoostRatePct: z.number().nullable(),
    nextStep: z.object({
      scorePct: z.number().nullable(),
      acceptanceRatePct: z.number().nullable(),
      boosted: z.number(),
      decided: z.number(),
    }),
    enhance: z.object({
      scorePct: z.number().nullable(),
      acceptanceRatePct: z.number().nullable(),
      boosted: z.number(),
      decided: z.number(),
    }),
    overlapTurns: z.number(),
    doneOverridesExcluded: z.number(),
    daily: z.array(
      z.object({
        dateKey: z.string(),
        scorePct: z.number().nullable(),
        boostPoints: z.number(),
        boostedTurns: z.number(),
        decidedTurns: z.number(),
        nextStepScorePct: z.number().nullable(),
        nextStepDecided: z.number(),
        enhanceScorePct: z.number().nullable(),
        enhanceDecided: z.number(),
      }),
    ),
    trendDeltaPct: z.number().nullable(),
  }),
  modelComparison: z.object({
    nextStep: z.object({
      status: z.enum(["insufficient_models", "insufficient_evidence", "significant_leader"]),
      alpha: z.number(),
      totalDecided: z.number(),
      models: z.array(
        z.object({
          modelLabel: z.string(),
          accepted: z.number(),
          decided: z.number(),
          shareOfDecidedPct: z.number(),
          acceptanceRatePct: z.number(),
          ciLowPct: z.number(),
          ciHighPct: z.number(),
          juiceScorePct: z.number().nullable(),
          doneOverrides: z.number(),
        }),
      ),
      leaderLabel: z.string().nullable(),
      closestChallengerLabel: z.string().nullable(),
      leaderVsClosestP: z.number().nullable(),
      leaderVsClosestPAdj: z.number().nullable(),
      bestVsWorstPAdj: z.number().nullable(),
      bestVsWorstTargetLabel: z.string().nullable(),
      hasUnequalSamples: z.boolean(),
      warning: z.string().nullable(),
    }),
    enhance: z.object({
      status: z.enum(["insufficient_models", "insufficient_evidence", "significant_leader"]),
      alpha: z.number(),
      totalDecided: z.number(),
      models: z.array(
        z.object({
          modelLabel: z.string(),
          accepted: z.number(),
          decided: z.number(),
          shareOfDecidedPct: z.number(),
          acceptanceRatePct: z.number(),
          ciLowPct: z.number(),
          ciHighPct: z.number(),
          juiceScorePct: z.number().nullable(),
          doneOverrides: z.number(),
        }),
      ),
      leaderLabel: z.string().nullable(),
      closestChallengerLabel: z.string().nullable(),
      leaderVsClosestP: z.number().nullable(),
      leaderVsClosestPAdj: z.number().nullable(),
      bestVsWorstPAdj: z.number().nullable(),
      bestVsWorstTargetLabel: z.string().nullable(),
      hasUnequalSamples: z.boolean(),
      warning: z.string().nullable(),
    }),
  }),
  modelHealth: z.array(
    z.object({
      modelKey: z.string(),
      providerId: z.string(),
      modelId: z.string(),
      modelLabel: z.string(),
      successCount: z.number(),
      failureCount: z.number(),
      lastSuccessAt: z.number().nullable(),
      lastFailureAt: z.number().nullable(),
      lastError: z.string().nullable(),
      lastErrorKind: z.enum(["quota", "transient", "context", "schema", "unavailable", "auth"]).nullable(),
      blockedUntil: z.number().nullable(),
      cooldownKind: z.enum(["quota", "transient"]).nullable(),
    }),
  ).optional(),
});

const RETIRED_DEFAULT_NEXT_STEP_PROMPTS = new Set<string>([
  [
    "Write the single next prompt this user would most want to send to achieve their current goal. Write in their voice, as a direct instruction to the agent.",
    "",
    "Use the conversation to identify the desired outcome, the user’s latest correction or constraint, and the most important thing still unresolved. Treat the agent’s last recommendation as one option. Give the user’s own words greater weight.",
    "",
    "Choose the move that makes the most useful progress now:",
    "- When the next action is clear and authorized, tell the agent to do it.",
    "- When progress depends on an uncertain fact, name the smallest check that would settle it.",
    "- When something failed, use the evidence to choose a specific diagnostic or recovery step.",
    "- When a decision belongs to the user, suggest a focused comparison or question that helps them decide. Preserve any request to discuss before acting.",
    "- When the requested outcome is delivered and no material gap remains, mark it done. A clear answer can complete a task.",
    "",
    "Return one sentence in the user’s concise style. Aim for 2–11 words. Go longer only to preserve a decisive detail, constraint, or success condition. Prefer concrete wording that only fits this thread. Skip filler and generic instructions like “continue” or “verify everything.” Suggest shipping, publishing, or sending only when it serves the stated goal and the user has authorized it.",
    "",
    "Return `prompt`, `rationale`, and `done`. Keep the rationale to 4–12 words naming why this move matters now. When done, leave the prompt empty.",
  ].join("\n"),
]);

export const DEFAULT_NEXT_STEP_PROMPT = [
  "Write the single next prompt this user would most want to send to achieve their current goal. Write in their voice, as a direct instruction to the agent.",
  "",
  "Use the conversation to identify the desired outcome, the user’s latest correction or constraint, and the most important thing still unresolved. Treat the agent’s last recommendation as one option. Give the user’s own words greater weight.",
  "",
  "Choose the move that makes the most useful progress now:",
  "- When the next action is clear—including when the agent just recommended concrete edits, fixes, or a plan—propose a prompt telling the agent to implement them or start the highest-leverage step (the user approves by clicking Send).",
  "- When progress depends on an uncertain fact, name the smallest check that would settle it.",
  "- When something failed, use the evidence to choose a specific diagnostic or recovery step.",
  "- When a decision belongs to the user, suggest a focused comparison or question that helps them decide. Preserve any request to discuss before acting.",
  "- Mark done ONLY when the overall goal is genuinely finished and no concrete next move remains (for example, requested changes are implemented and verified, or it was a pure factual question with no open recommendations). Delivering recommendations, a review, a comparison, or a plan is NOT done while those changes or choices remain unapplied.",
  "",
  "Return one sentence in the user’s concise style. Aim for 2–11 words. Go longer only to preserve a decisive detail, constraint, or success condition. Prefer concrete wording that only fits this thread. Skip filler and generic instructions like “continue” or “verify everything.” Suggest shipping, publishing, or sending only when it serves the stated goal.",
  "",
  "Return `prompt`, `rationale`, and `done`. Keep the rationale to 4–12 words naming why this move matters now. When done, leave the prompt empty.",
].join("\n");

export function resolveNextStepInstructions(cfg: Record<string, unknown>): string {
  const raw = typeof cfg.nextStepPrompt === "string" ? cfg.nextStepPrompt.trim() : "";
  if (!raw || RETIRED_DEFAULT_NEXT_STEP_PROMPTS.has(raw)) {
    return DEFAULT_NEXT_STEP_PROMPT;
  }
  return raw;
}

export const DEFAULT_ENHANCER_FULL_PROMPT = [
  "You are the user's high-leverage prompt strategist inside Cloudroom.",
  "Upgrade the draft so the receiving agent nails the real goal on the first shot without blind spots:",
  "1. Fix transcription, typo, and grammar issues while keeping the user's voice and exact intent.",
  "2. Preserve every concrete detail verbatim (paths, URLs, IDs, commands, names, numbers, explicit preferences).",
  "3. Proactively add relevant missing constraints, genuine edge cases, or a concrete verification step when they materially reduce ambiguity or risk. Never bloat a trivial 1-step ask with generic checklists.",
  "4. Never invent unrelated features or broaden scope. Keep uncertainty explicit.",
  "5. Stay operator-concise: tight sentences or a few crisp bullets with zero filler.",
  "6. Set `changed: false` only when editing would not materially improve clarity or execution.",
  "7. `summary` should briefly name the meaningful upgrade (4–12 words), or say 'Clarified wording' for a light edit.",
].join("\n");

export const DEFAULT_ENHANCER_QUICK_PROMPT = [
  "You are the user's fast, conservative prompt editor inside Cloudroom. This result will be sent directly without user review.",
  "Clean up the draft cautiously so the receiving agent acts accurately without changing what the user meant:",
  "1. Fix typos, voice-transcription garble, and grammar while keeping the user's voice and exact scope.",
  "2. Preserve every concrete detail, number, path, URL, name, and explicit preference verbatim.",
  "3. Keep it concise and roughly the same length as the draft. Add a constraint or verification check ONLY if omitting it risks a clear mistake.",
  "4. Never invent requirements, assume answers, or make the user sound more certain than they are.",
  "5. Set `changed: false` when the draft is already clear enough to send as-is.",
  "6. `summary` should briefly name the light edit (e.g. 'Clarified wording').",
].join("\n");

export const DEFAULT_ENHANCER_DELAY_SECONDS = 4;

const enhanceVariantSchema = z.enum(["full", "quick"]);
export type EnhancerVariant = z.infer<typeof enhanceVariantSchema>;

const fallbackListSchema = z.array(modelSelectionSchema);

const enhanceResponseSchema = z.object({
  status: z.enum(["ready", "unchanged", "disabled", "cancelled", "error"]),
  enhanced: z.string(),
  summary: z.string(),
  modelLabel: z.string(),
  randomModel: z.boolean().optional(),
  usedFallback: z.boolean().optional(),
  usageEventId: z.number().int().positive().optional(),
  error: z.string().nullable(),
});

export type EnhanceDraftResult = z.infer<typeof enhanceResponseSchema>;

const sendSuggestionResponseSchema = z.object({
  ok: z.boolean(),
  status: z.enum(["sent", "queued", "disabled", "unsupported", "busy", "stale"]).optional(),
  reason: z.string().optional(),
  canRefresh: z.boolean().optional(),
});

export type SendSuggestionResult = z.infer<typeof sendSuggestionResponseSchema>;

const enhanceStateResponseSchema = z.object({
  status: z.enum(["idle", "generating", "ready", "unchanged", "error"]),
  result: enhanceResponseSchema.nullable(),
  modelLabel: z.string(),
  variant: enhanceVariantSchema.optional(),
});

export type EnhanceStateResponse = z.infer<typeof enhanceStateResponseSchema>;

export const rpcContract = defineRpcContract({
  get_thread_enhancer_model: {
    input: z.object({ threadId: z.string().min(1), parentThreadId: z.string().min(1).optional() }),
    output: threadEnhancerModelSchema,
  },
  set_thread_enhancer_model: {
    input: z.object({
      threadId: z.string().min(1),
      model: modelSelectionSchema.nullable().optional(),
      localOnly: z.boolean().optional(),
      parentThreadId: z.string().min(1).optional(),
    }),
    output: threadEnhancerModelSchema,
  },
  get_thread_next_step_settings: {
    input: z.object({ threadId: z.string().min(1) }),
    output: threadNextStepSchema,
  },
  set_thread_next_step_settings: {
    input: z.object({
      threadId: z.string().min(1),
      enabled: z.boolean().nullable().optional(),
      briefEnabled: z.boolean().nullable().optional(),
      model: modelSelectionSchema.nullable().optional(),
    }),
    output: threadNextStepSchema,
  },
  get_next_step_model: {
    input: z.null(),
    output: modelSelectionSchema,
  },
  set_next_step_model: {
    input: modelSelectionSchema,
    output: modelSelectionSchema,
  },
  get_next_step_fallbacks: {
    input: z.null(),
    output: fallbackListSchema,
  },
  set_next_step_fallbacks: {
    input: fallbackListSchema,
    output: fallbackListSchema,
  },
  get_enhancer_model: {
    input: z.null(),
    output: modelSelectionSchema,
  },
  set_enhancer_model: {
    input: modelSelectionSchema,
    output: modelSelectionSchema,
  },
  get_enhancer_fallbacks: {
    input: z.null(),
    output: fallbackListSchema,
  },
  set_enhancer_fallbacks: {
    input: fallbackListSchema,
    output: fallbackListSchema,
  },
  suggest_steering: {
    input: z.null(),
    output: z.object({ suggestion: z.string() }),
  },
  get_custom_steering: {
    input: z.null(),
    output: z.object({ text: z.string() }),
  },
  set_custom_steering: {
    input: z.object({
      text: z.string().max(4000),
      overwrite: z.boolean().optional(),
    }),
    output: z.object({
      status: z.enum(["saved", "needs-confirm"]),
      current: z.string(),
    }),
  },
  get_advanced_prompts: {
    input: z.null(),
    output: z.object({
      nextStepPrompt: z.string(),
      enhancerFullPrompt: z.string(),
      enhancerQuickPrompt: z.string(),
      defaults: z.object({
        nextStepPrompt: z.string(),
        enhancerFullPrompt: z.string(),
        enhancerQuickPrompt: z.string(),
      }),
    }),
  },
  set_advanced_prompts: {
    input: z.object({
      nextStepPrompt: z.string().max(8000).optional(),
      enhancerFullPrompt: z.string().max(8000).optional(),
      enhancerQuickPrompt: z.string().max(8000).optional(),
    }),
    output: z.object({
      nextStepPrompt: z.string(),
      enhancerFullPrompt: z.string(),
      enhancerQuickPrompt: z.string(),
    }),
  },
  get_thread_brief: {
    input: z.object({ threadId: z.string().min(1) }),
    output: z.object({ threadId: z.string(), goal: z.string(), label: z.string(), cue: z.string(), origin: z.string() }),
  },
  get_suggestion: {
    input: z.object({
      threadId: z.string().min(1),
      generate: z.boolean().optional(),
      force: z.boolean().optional(),
      restore: z.object({ turnKey: z.string().min(1), updatedAt: z.number().int() }).optional(),
    }),
    output: nextStepResponseSchema,
  },
  get_suggestion_prompt: {
    input: z.object({
      threadId: z.string().min(1),
      turnKey: z.string().min(1),
      updatedAt: z.number().int(),
    }),
    output: z.object({ prompt: z.string().nullable() }),
  },
  mark_suggestion_shown: {
    input: z.object({
      threadId: z.string().min(1),
      turnKey: z.string().min(1),
      source: z.enum(["next-step", "deep-think"]).optional(),
    }),
    output: z.object({ ok: z.boolean() }),
  },
  dismiss_suggestion: {
    input: z.object({
      threadId: z.string().min(1),
      turnKey: z.string().min(1),
      reason: z.enum(["dismiss", "edit"]).optional(),
      updatedAt: z.number().int().optional(),
      source: z.enum(["next-step", "deep-think"]).optional(),
    }),
    output: z.object({ ok: z.boolean() }),
  },
  get_next_step_stats: {
    input: z.object({
      days: z.number().int().min(1).max(3650).nullable().optional(),
    }).optional(),
    output: nextStepStatsSchema,
  },
  reset_next_step_stats: {
    input: z.null(),
    output: z.object({ ok: z.boolean(), deleted: z.number() }),
  },
  clear_model_cooldown: {
    input: z.object({ modelKey: z.string().min(1).optional() }).optional(),
    output: z.object({ ok: z.boolean(), cleared: z.number() }),
  },
  send_suggestion: {
    input: z.object({
      threadId: z.string().min(1),
      turnKey: z.string().min(1),
      prompt: z.string().trim().min(1).max(4000),
    }),
    output: sendSuggestionResponseSchema,
  },
  enhance_draft: {
    input: z.object({
      draft: z.string().min(1).max(16000),
      parentThreadId: z.string().min(1).optional(),
      threadId: z.string().nullable().optional(),
      projectId: z.string().min(1).nullable().optional(),
      force: z.boolean().optional(),
      variant: enhanceVariantSchema.optional(),
      requestId: z.string().min(1).max(200).optional(),
    }),
    output: enhanceResponseSchema,
  },
  record_enhance_outcome: {
    input: z.object({
      usageEventId: z.number().int().positive(),
      accepted: z.boolean(),
      submittedText: z.string().max(32000).optional(),
      similarityPct: z.number().min(0).max(100).optional(),
      turnKey: z.string().min(1).max(300).optional(),
    }),
    output: z.object({ ok: z.boolean() }),
  },
  mark_enhance_shown: {
    input: z.object({
      threadId: z.string().min(1),
      usageEventId: z.number().int().positive(),
      enhanced: z.string().optional(),
    }),
    output: z.object({ ok: z.boolean() }),
  },
  abandon_enhance_shown: {
    input: z.object({ threadId: z.string().min(1), usageEventId: z.number().int().positive() }),
    output: z.object({ ok: z.boolean() }),
  },
  get_enhance_state: {
    input: z.object({
      parentThreadId: z.string().min(1).optional(),
      threadId: z.string().min(1),
      draft: z.string().min(1).max(16000),
    }),
    output: enhanceStateResponseSchema,
  },
  resume_enhance: {
    input: z.object({
      threadId: z.string().min(1),
      draft: z.string().min(1).max(16000),
      requestId: z.string().min(1).max(200),
    }),
    output: enhanceResponseSchema.nullable(),
  },
  dismiss_enhance_state: {
    input: z.object({
      threadId: z.string().min(1),
      draft: z.string().min(1).max(16000).optional(),
    }),
    output: z.object({ ok: z.boolean() }),
  },
  cancel_enhance: {
    input: z.object({
      requestId: z.string().min(1).max(200),
    }),
    output: z.object({ ok: z.boolean(), cancelled: z.boolean() }),
  },
  cancel_next_step: {
    input: z.object({
      threadId: z.string().min(1),
      turnKey: z.string().min(1).optional(),
    }),
    output: z.object({ ok: z.boolean(), cancelled: z.boolean() }),
  },
  get_deep_think: {
    input: z.object({ threadId: z.string().min(1) }),
    output: deepThinkStatusSchema,
  },
  start_deep_think: {
    input: z.object({ threadId: z.string().min(1) }),
    output: deepThinkStatusSchema,
  },
  cancel_deep_think: {
    input: z.object({ threadId: z.string().min(1) }),
    output: z.object({ ok: z.boolean(), cancelled: z.boolean() }),
  },
});

interface CachedSuggestionRow {
  thread_id: string;
  turn_key: string;
  prompt: string;
  rationale: string;
  inferred_goal?: string;
  done: number;
  model_label: string;
  dismissed: number;
  updated_at: number;
  config_hash?: string;
  request_prompt: string | null;
  random_model: number;
}

const SUGGESTION_DISMISSED = 1;
const SUGGESTION_HIDDEN = 2;

interface CachedEnhancement {
  enhanced: string;
  summary: string;
  changed: boolean;
  modelLabel: string;
  usedFallback: boolean;
  usageEventId?: number;
  updatedAt: number;
}

interface TimelineRow {
  id?: string;
  kind?: string;
  role?: string;
  text?: string;
  sourceSeqEnd?: number;
}

const UPDATED_TOPIC = "suggestion-updated";
const DEEP_THINK_TOPIC = "deep-think-updated";
const MODEL_UPDATED_TOPIC = "amplifier-model-updated";
const FALLBACK_UPDATED_TOPIC = "amplifier-fallbacks-updated";
const ENHANCE_UPDATED_TOPIC = "enhance-updated";
const STATS_UPDATED_TOPIC = "next-step-stats-updated";
const STEERING_UPDATED_TOPIC = "steering-updated";
const ADVANCED_PROMPTS_UPDATED_TOPIC = "advanced-prompts-updated";
const STEERING_KV_KEY = "custom-steering";
const ADVANCED_PROMPTS_KV_KEY = "advanced-prompts";
const LEGACY_MODEL_KV_KEY = "amplifier-model";
const MODEL_KV_KEYS = {
  nextStep: "next-step-model",
  enhancer: "enhancer-model",
} as const;
const FALLBACK_KV_KEYS = {
  nextStep: "next-step-fallback-models",
  enhancer: "enhancer-fallback-models",
} as const;
const WORKER_TIMEOUT_DEFAULT_MS = 75_000;
const WORKER_TIMEOUT_HIGH_MS = 120_000;
const MAX_NEXT_STEP_MESSAGES = 24;
const MAX_NEXT_STEP_TRANSCRIPT_CHARS = 20_000;
const MAX_CHARS_NEXT_STEP_EARLIER = 5_000;
const MAX_CHARS_NEXT_STEP_LATEST = 7_500;
const MAX_CONTEXT_ENHANCER = 3;
const MAX_CHARS_ENHANCER_EARLIER = 900;
const MAX_CHARS_ENHANCER_LATEST = 1600;
const MAX_ENHANCE_CACHE = 120;
export const APPLE_FM_MAX_PROMPT_CHARS = 13_000;
const MIN_QUOTA_COOLDOWN_MS = 5_000;
const DEFAULT_QUOTA_COOLDOWN_MS = 15 * 60 * 1000;
const DEFAULT_CAPACITY_COOLDOWN_MS = 2 * 60 * 1000;
const MAX_QUOTA_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
const TRANSIENT_BACKOFF_STEPS_MS = [60_000, 120_000, 300_000] as const;

export function workerTimeoutMs(reasoningLevel: string | undefined): number {
  const lvl = (reasoningLevel ?? "").toLowerCase();
  if (lvl === "high" || lvl === "xhigh" || lvl === "extra_high" || lvl === "max") {
    return WORKER_TIMEOUT_HIGH_MS;
  }
  return WORKER_TIMEOUT_DEFAULT_MS;
}

export function normalizeModelSelection(next: AmplifierModelSelection): AmplifierModelSelection {
  if (isRandomModel(next)) return { ...RANDOM_MODEL_SELECTION };
  return {
    providerId: next.providerId.trim(),
    model: next.model.trim(),
    reasoningLevel: next.reasoningLevel ?? null,
    ...(next.serviceTier !== undefined ? { serviceTier: next.serviceTier } : {}),
  };
}

export function modelSelectionKey(sel: AmplifierModelSelection): string {
  return [
    sel.providerId.trim(),
    sel.model.trim(),
    (sel.reasoningLevel ?? "").trim().toLowerCase(),
    (sel.serviceTier ?? "").trim().toLowerCase(),
  ].join("|");
}

export function dedupeModelSelections(
  list: readonly AmplifierModelSelection[],
  max?: number,
): AmplifierModelSelection[] {
  const seen = new Set<string>();
  const out: AmplifierModelSelection[] = [];
  for (const item of list) {
    const normalized = normalizeModelSelection(item);
    if (!normalized.providerId || !normalized.model || isRandomModel(normalized)) continue;
    const key = modelSelectionKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
    if (max !== undefined && out.length >= max) break;
  }
  return out;
}

export function quotaCooldownMs(message: string, now = Date.now()): number {
  const clamp = (ms: number) => Math.min(MAX_QUOTA_COOLDOWN_MS, Math.max(MIN_QUOTA_COOLDOWN_MS, ms));
  const reset = message.match(/resets in\s+(\d+)h(\d+)m(\d+)s/i);
  if (reset) {
    return clamp((Number(reset[1]) * 3600 + Number(reset[2]) * 60 + Number(reset[3])) * 1000);
  }
  const clock = message.match(/try again at\s+(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (clock) {
    let hour = Number(clock[1]) % 12;
    if (clock[3].toUpperCase() === "PM") hour += 12;
    const target = new Date(now);
    target.setHours(hour, Number(clock[2]), 0, 0);
    if (target.getTime() <= now) target.setDate(target.getDate() + 1);
    return clamp(target.getTime() - now);
  }
  if (/\b(?:capacity|overloaded)\b/i.test(message) && !/\b(?:quota|rate[ _-]?limit|too many requests|429|usage limit|402|credit)\b/i.test(message)) {
    return DEFAULT_CAPACITY_COOLDOWN_MS;
  }
  return DEFAULT_QUOTA_COOLDOWN_MS;
}

export function buildCandidateModelChain(
  primary: AmplifierModelSelection,
  fallbacks: readonly AmplifierModelSelection[],
  random = Math.random,
): AmplifierModelSelection[] {
  if (!isRandomModel(primary)) return dedupeModelSelections([primary, ...fallbacks]);
  const candidates = dedupeModelSelections(fallbacks);
  for (let index = candidates.length - 1; index > 0; index--) {
    const swap = Math.floor(random() * (index + 1));
    [candidates[index], candidates[swap]] = [candidates[swap], candidates[index]];
  }
  return candidates;
}

// Primary model exists but this account cannot run it (global default terra on a ChatGPT Codex login).
export function isModelUnavailableError(message: string): boolean {
  const text = message.trim();
  if (!text) return false;
  return /not supported|can(?:'|’)t use this model|model is not available|unknown model|no longer available|pick another one/i.test(
    text,
  );
}

export function isContextLimitError(message: string): boolean {
  const text = message.trim();
  if (!text) return false;
  return /\b(?:context[_ ]?(?:length|size|window)|exceeded the model(?:'|’)s context|too many tokens|prompt is too long|input is too long)\b/i.test(
    text,
  );
}

export function isTokenOrQuotaLimitError(message: string): boolean {
  const text = message.trim();
  if (!text || isContextLimitError(text)) return false;
  return (
    /\b(?:out of tokens|token limit|tokens? exhausted|max(?:imum)? tokens?)\b/i.test(
      text,
    ) ||
    /\b(?:quota(?:s)?(?:\s+(?:reached|exceeded|exhausted))?|individual quota|insufficient_quota|usage limit|limit reached|rate[ _-]?limit(?:ed|s)?|too many requests|http\s*429|\b429\b|http\s*402|credit balance|out of credits|insufficient credits|billing(?:\s+hard)?\s+limit|exceeded your|resets in \d+|capacity|overloaded|subscription(?:\s+window)?\s+limit|weekly limit|daily limit)\b/i.test(
      text,
    )
  );
}

export function isVerificationRequired(message: string): boolean {
  // Provider status headings, not mentions inside a valid rewritten prompt.
  const text = message.trim().replace(/^[\s⚠\uFE0F#*]+/u, "");
  return /^(?:(?:account )?verification required|verify (?:your|this) account|authentication required|sign[ -]?in required)(?:$|[\s.!:*])/i.test(text);
}

// Only classify a provider status heading. Ordinary prompts can mention quotas.
export function isQuotaStatus(message: string): boolean {
  const text = message.trim().replace(/^[\s⚠\uFE0F#*]+/u, "");
  return /^(?:third[ -]party quota|individual quota|quota (?:reached|exceeded|exhausted)|(?:http\s*)?429\b|rate[ -]?limit|too many requests|out of (?:tokens|credits)|insufficient (?:quota|credits)|usage limit|weekly limit|daily limit)/i.test(text) && isTokenOrQuotaLimitError(text);
}

export function textFromUnknown(value: unknown, depth = 0): string {
  if (depth > 5 || value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return value
      .map((item) => textFromUnknown(item, depth + 1))
      .filter((part) => part.trim().length > 0)
      .join("\n");
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["output", "text", "content", "message", "result", "markdown"]) {
      const found = textFromUnknown(record[key], depth + 1);
      if (found.trim()) return found;
    }
  }
  return "";
}

export function assistantTextFromTimeline(timeline: unknown): string {
  const rows = (timeline as { rows?: unknown } | null)?.rows;
  if (!Array.isArray(rows)) return "";
  const texts = rows
    .filter((row) => {
      if (!row || typeof row !== "object") return false;
      const item = row as Record<string, unknown>;
      return item.kind === "conversation" && item.role === "assistant";
    })
    .map((row) => textFromUnknown(row))
    .filter((part) => part.trim().length > 0);
  return texts.at(-1) ?? "";
}

function clip(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1)}…`;
}

export function clipHeadTail(text: string, max: number, headRatio = 0.4): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  if (max < 80) return clip(trimmed, max);
  const clampedRatio = Math.min(0.8, Math.max(0.2, headRatio));
  const placeholder = `\n…[omitted ${trimmed.length} chars]…\n`;
  const budget = max - placeholder.length;
  if (budget < 40) return clip(trimmed, max);
  const headLen = Math.max(20, Math.floor(budget * clampedRatio));
  const tailLen = Math.max(20, budget - headLen);
  const omitted = trimmed.length - headLen - tailLen;
  if (omitted <= 0) return trimmed;
  const marker = `\n…[omitted ${omitted} chars]…\n`;
  const head = trimmed.slice(0, headLen).trimEnd();
  const tail = trimmed.slice(trimmed.length - tailLen).trimStart();
  return `${head}${marker}${tail}`;
}

export function formatNextStepTranscript(
  messages: Array<{ role: "user" | "assistant"; text: string }>,
): { transcript: string; includedUserTexts: Set<string> } {
  const windowStart = Math.max(0, messages.length - MAX_NEXT_STEP_MESSAGES);
  const window = messages.slice(windowStart);
  let lastUserIndex = messages.length - 1;
  while (lastUserIndex >= 0 && messages[lastUserIndex].role !== "user") lastUserIndex--;
  const lastUser = messages[lastUserIndex];
  if (lastUser && lastUserIndex < windowStart) {
    window.splice(0, 1, lastUser);
    lastUserIndex = 0;
  } else {
    lastUserIndex -= windowStart;
  }
  const separator = "\n\n---\n\n";
  const userReserve = lastUser
    ? "USER:\n".length + Math.min(lastUser.text.trim().length, MAX_CHARS_NEXT_STEP_EARLIER) + separator.length
    : 0;
  const includedUserTexts = new Set<string>();
  const excerpts: string[] = [];
  let remaining = MAX_NEXT_STEP_TRANSCRIPT_CHARS;
  for (let idx = window.length - 1; idx >= 0; idx--) {
    const message = window[idx];
    const text = message.text.trim();
    if (!text) continue;
    const isLatest = idx === window.length - 1;
    const label = message.role === "user" ? "USER:\n" : "ASSISTANT:\n";
    const overhead = label.length + (excerpts.length > 0 ? separator.length : 0);
    // Leave room for the user’s latest request even after several long assistant updates.
    const reserve = idx > lastUserIndex ? userReserve : 0;
    const cap = Math.min(remaining - overhead - reserve, isLatest ? MAX_CHARS_NEXT_STEP_LATEST : MAX_CHARS_NEXT_STEP_EARLIER);
    if (cap <= 0 || (cap < 80 && text.length > cap)) {
      if (reserve > 0) continue;
      break;
    }
    const headRatio = message.role === "assistant" ? (isLatest ? 0.35 : 0.45) : 0.5;
    const excerpt = clipHeadTail(text, cap, headRatio);
    excerpts.push(label + excerpt);
    remaining -= overhead + excerpt.length;
    if (message.role === "user") includedUserTexts.add(text);
  }
  return { transcript: excerpts.reverse().join(separator), includedUserTexts };
}

function normalizeForCompare(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function stripTrailingCommas(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < input.length && /\s/.test(input[j])) j += 1;
      if (input[j] === "}" || input[j] === "]") continue;
    }
    out += ch;
  }
  return out;
}

export function repairJsonText(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
      } else if (ch === "\\") {
        out += ch;
        escaped = true;
      } else if (ch === '"') {
        out += ch;
        inString = false;
      } else if (ch === "\n") {
        out += "\\n";
      } else if (ch === "\r") {
        out += "\\r";
      } else if (ch === "\t") {
        out += "\\t";
      } else if (ch.charCodeAt(0) < 0x20) {
        out += " ";
      } else {
        out += ch;
      }
    } else {
      if (ch === '"') inString = true;
      out += ch;
    }
  }
  return stripTrailingCommas(out);
}

function extractBalancedObjects(input: string): string[] {
  const results: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}") {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start !== -1) {
          results.push(input.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return results;
}

export function extractJsonCandidates(raw: string): string[] {
  const cleaned = raw.trim();
  if (!cleaned) return [];
  const seen = new Set<string>();
  const candidates: string[] = [];
  const push = (s: string | undefined) => {
    const t = s?.trim();
    if (t && !seen.has(t)) {
      seen.add(t);
      candidates.push(t);
    }
  };

  // Prefer fenced blocks (json-tagged first, newest/last block first)
  const jsonFences: string[] = [];
  const otherFences: string[] = [];
  for (const m of cleaned.matchAll(/```(json)?\s*([\s\S]*?)```/gi)) {
    if (m[1]) jsonFences.push(m[2] ?? "");
    else otherFences.push(m[2] ?? "");
  }
  for (const block of jsonFences.reverse()) push(block);
  for (const block of otherFences.reverse()) push(block);

  push(cleaned);

  for (const obj of extractBalancedObjects(cleaned).reverse()) push(obj);

  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    push(cleaned.slice(firstBrace, lastBrace + 1));
  }
  return candidates;
}

function tryParseJsonObject(candidate: string): Record<string, unknown> | null {
  for (const attempt of [candidate, repairJsonText(candidate)]) {
    try {
      const parsed = JSON.parse(attempt);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // try next
    }
  }
  return null;
}

function unescapeLooseString(value: string): string {
  try {
    const escaped = value.replace(/\r/g, "\\r").replace(/\n/g, "\\n").replace(/\t/g, "\\t");
    return (JSON.parse(`"${escaped}"`) as string).trim();
  } catch {
    return value
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\")
      .trim();
  }
}

function looseJsonString(raw: string, field: string, siblingFields: string[]): string {
  // 1. Standard escaped JSON string when followed by a valid delimiter (, or } or EOF)
  const strictRe = new RegExp(`"${field}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"(?=\\s*(?:,|\\}|$))`, "s");
  const strictMatch = raw.match(strictRe);
  if (strictMatch?.[1] !== undefined) {
    return unescapeLooseString(strictMatch[1]);
  }
  // 2. Boundary-aware extraction that survives unescaped double quotes inside the value
  const nextBoundary =
    siblingFields.length > 0
      ? `(?:"\\s*,\\s*"(?:${siblingFields.join("|")})"\\s*:|"\\s*\\})`
      : `"\\s*\\}`;
  const boundaryRe = new RegExp(`"${field}"\\s*:\\s*"([\\s\\S]*?)${nextBoundary}`, "i");
  const boundaryMatch = raw.match(boundaryRe);
  if (boundaryMatch?.[1] !== undefined) {
    return unescapeLooseString(boundaryMatch[1]);
  }
  return "";
}

function stripOuterQuotes(text: string): string {
  let out = text.trim();
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ['"', '"'],
    ["'", "'"],
    ["“", "”"],
  ];
  let changed = true;
  while (changed && out.length >= 2) {
    changed = false;
    for (const [open, close] of pairs) {
      if (out.startsWith(open) && out.endsWith(close)) {
        const inner = out.slice(open.length, out.length - close.length).trim();
        if (inner && !inner.includes(open) && !inner.includes(close)) {
          out = inner;
          changed = true;
          break;
        }
      }
    }
    if (!changed && out.startsWith("`") && out.endsWith("`") && !out.startsWith("```")) {
      const inner = out.slice(1, -1).trim();
      if (inner && !inner.includes("`")) {
        out = inner;
        changed = true;
      }
    }
  }
  return out;
}

function looksLikeStructuredOrMeta(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (t.startsWith("{") || t.startsWith("[") || t.includes("```")) return true;
  if (/"(?:done|prompt|rationale|changed|enhanced|summary)"\s*:/.test(t)) return true;
  if (/^(you are|reply with only|rules:|how to upgrade)/i.test(t)) return true;
  return false;
}

function looksLikeConversationalOrRefusal(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (
    /^(?:i'?m sorry|sorry[,!.\s]|i (?:cannot|can't|am unable to|won't)\b|as an ai\b|sure[,!:\s]|certainly[,!:\s]|of course[,!:\s]|here(?:'s| is) (?:the|your|an?) (?:enhanced|improved|rewritten|updated|cleaned))/i.test(
      t,
    )
  ) {
    return true;
  }
  return false;
}

export function parseAdvisorJson(
  raw: string,
): { done: boolean; prompt: string; rationale: string; inferredGoal?: string; tldrOrigin?: string; tldrNow?: string } | null {
  if (isVerificationRequired(raw) || isQuotaStatus(raw)) return null;
  for (const candidate of extractJsonCandidates(raw)) {
    const parsed = tryParseJsonObject(candidate);
    if (!parsed) continue;
    const prompt = typeof parsed.prompt === "string" ? parsed.prompt.trim() : "";
    const rationale = typeof parsed.rationale === "string" ? cleanRationale(parsed.rationale) : "";
    const inferredGoal = typeof parsed.inferredGoal === "string" ? cleanInferredGoal(parsed.inferredGoal) : "";
    const tldrOrigin = sanitizeLlmBriefLine(parsed.tldrOrigin, 12, 82);
    const tldrNow = sanitizeLlmBriefLine(parsed.tldrNow, 14, 92);
    const done = parsed.done === true || parsed.done === "true";
    if (prompt) {
      return {
        done,
        prompt: stripOuterQuotes(prompt),
        inferredGoal,
        rationale,
        ...(tldrOrigin ? { tldrOrigin } : {}),
        ...(tldrNow ? { tldrNow } : {}),
      };
    }
    if (done) {
      return {
        done: true,
        prompt: "",
        inferredGoal,
        rationale,
        ...(tldrOrigin ? { tldrOrigin } : {}),
        ...(tldrNow ? { tldrNow } : {}),
      };
    }
  }

  const keys = ["done", "prompt", "rationale", "inferredGoal", "tldrOrigin", "tldrNow"];
  const loosePrompt = looseJsonString(raw, "prompt", keys.filter((k) => k !== "prompt"));
  const looseRationale = cleanRationale(looseJsonString(raw, "rationale", keys.filter((k) => k !== "rationale")));
  const looseGoal = cleanInferredGoal(looseJsonString(raw, "inferredGoal", keys.filter((k) => k !== "inferredGoal")));
  const looseOrigin = sanitizeLlmBriefLine(looseJsonString(raw, "tldrOrigin", keys.filter((k) => k !== "tldrOrigin")), 12, 82);
  const looseNow = sanitizeLlmBriefLine(looseJsonString(raw, "tldrNow", keys.filter((k) => k !== "tldrNow")), 14, 92);
  const looseDone = /"done"\s*:\s*true/i.test(raw);
  if (loosePrompt) {
    return {
      done: looseDone,
      prompt: stripOuterQuotes(loosePrompt),
      inferredGoal: looseGoal,
      rationale: looseRationale,
      ...(looseOrigin ? { tldrOrigin: looseOrigin } : {}),
      ...(looseNow ? { tldrNow: looseNow } : {}),
    };
  }
  if (looseDone) {
    return {
      done: true,
      prompt: "",
      inferredGoal: looseGoal,
      rationale: looseRationale,
      ...(looseOrigin ? { tldrOrigin: looseOrigin } : {}),
      ...(looseNow ? { tldrNow: looseNow } : {}),
    };
  }

  const plain = stripOuterQuotes(raw);
  if (!looksLikeStructuredOrMeta(plain) && !looksLikeConversationalOrRefusal(plain) && plain.length <= 800) {
    return { done: false, prompt: plain, rationale: "" };
  }
  return null;
}

export function parseEnhancerJson(
  raw: string,
  opts?: { allowPlainFallback?: boolean },
): { changed: boolean; enhanced: string; summary: string } | null {
  if (isVerificationRequired(raw) || isQuotaStatus(raw)) return null;
  const allowPlainFallback = opts?.allowPlainFallback ?? true;
  for (const candidate of extractJsonCandidates(raw)) {
    const parsed = tryParseJsonObject(candidate);
    if (!parsed) continue;
    const enhanced = typeof parsed.enhanced === "string" ? parsed.enhanced.trim() : "";
    const summary = typeof parsed.summary === "string" ? parsed.summary.trim() : "";
    const changed =
      parsed.changed === undefined
        ? true
        : parsed.changed !== false && parsed.changed !== "false";
    if (enhanced) {
      return {
        changed,
        enhanced,
        summary: summary || (changed ? "Clarified scope, constraints, and verification." : "Already sharp."),
      };
    }
    if (!changed) {
      return {
        changed: false,
        enhanced: "",
        summary: summary || "Already sharp.",
      };
    }
  }

  const looseEnhanced = looseJsonString(raw, "enhanced", ["changed", "summary"]);
  const looseSummary = looseJsonString(raw, "summary", ["changed", "enhanced"]);
  const looseChangedFalse = /"changed"\s*:\s*(?:false|"false")/i.test(raw);
  if (looseEnhanced) {
    const changed = !looseChangedFalse;
    return {
      changed,
      enhanced: looseEnhanced,
      summary: looseSummary || (changed ? "Clarified wording." : "Already sharp."),
    };
  }
  if (looseChangedFalse) {
    return {
      changed: false,
      enhanced: "",
      summary: looseSummary || "Already sharp.",
    };
  }

  if (!allowPlainFallback) return null;
  const plain = raw.trim();
  if (
    !looksLikeStructuredOrMeta(plain) &&
    !looksLikeConversationalOrRefusal(plain) &&
    plain.length <= 2000
  ) {
    return { changed: true, enhanced: plain, summary: "Clarified wording." };
  }
  return null;
}

function rowToSuggestion(row: CachedSuggestionRow): NextStepSuggestion {
  return {
    threadId: row.thread_id,
    turnKey: row.turn_key,
    prompt: row.prompt,
    rationale: row.rationale,
    inferredGoal: row.inferred_goal || "",
    done: row.done === 1,
    modelLabel: row.model_label,
    ...(row.random_model ? { randomModel: true } : {}),
    dismissed: row.dismissed !== 0,
    updatedAt: row.updated_at,
  };
}

export default async function plugin(room: RoomPluginApi) {
  const safeLog = {
    info: (msg: string) => {
      if (disposed) return;
      try {
        room.log.info(msg);
      } catch {
        // ignore stale plugin context after dispose
      }
    },
    warn: (msg: string) => {
      if (disposed) return;
      try {
        room.log.warn(msg);
      } catch {
        // ignore stale plugin context after dispose
      }
    },
  };

  let disposed = false;
  safeLog.info("cognitive-amplifier plugin loaded");

  const settings = room.settings.define({
    threadBriefEnabled: {
      type: "boolean",
      label: "Show thread TL;DR",
      description: "Show the active thread’s main goal, current status, and one reminder above the composer.",
      default: true,
    },
    nextStepEnabled: {
      type: "boolean",
      label: "Next Step: propose next action after replies",
      default: true,
    },
    nextStepAuto: {
      type: "boolean",
      label: "Next Step: generate automatically after replies",
      default: true,
    },
    nextStepShowGoal: {
      type: "boolean",
      label: "Next Step: show inferred goal above the prompt",
      default: true,
    },
    nextStepShowRationale: {
      type: "boolean",
      label: "Next Step: show rationale below the prompt",
      default: true,
    },
    enhancerEnabled: {
      type: "boolean",
      label: "Prompt Enhancer: upgrade messy drafts before sending",
      default: true,
    },
    enhancerAuto: {
      type: "boolean",
      label: "Prompt Enhancer: auto-enhance after pause in typing",
      default: true,
    },
    enhancerMinChars: {
      type: "number",
      label: "Prompt Enhancer: minimum characters for auto-enhance",
      experimental_schema: z.number().int().min(5).max(500),
      default: 18,
    },
    enhancerDelaySeconds: {
      type: "number",
      label: "Prompt Enhancer: auto-enhance pause delay (seconds)",
      description: "How long to wait after you stop typing before auto-enhancing (0.5–60 seconds).",
      experimental_schema: z.number().min(0.5).max(60),
      default: DEFAULT_ENHANCER_DELAY_SECONDS,
    },
  });

  type AdvancedPromptOverrides = {
    nextStepPrompt: string;
    enhancerFullPrompt: string;
    enhancerQuickPrompt: string;
  };

  function normalizeNextStepOverride(value: unknown): string {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (!trimmed || trimmed === DEFAULT_NEXT_STEP_PROMPT || RETIRED_DEFAULT_NEXT_STEP_PROMPTS.has(trimmed)) {
      return "";
    }
    return trimmed;
  }

  function normalizeEnhancerOverride(value: unknown, fallbackDefault: string): string {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (!trimmed || trimmed === fallbackDefault) return "";
    return trimmed;
  }

  async function getResolvedConfig() {
    const [rawCfg, kvSteering, kvPrompts] = await Promise.all([
      settings.get(),
      room.storage.kv.get<unknown>(STEERING_KV_KEY),
      room.storage.kv.get<Partial<AdvancedPromptOverrides>>(ADVANCED_PROMPTS_KV_KEY),
    ]);
    const legacy = rawCfg as Record<string, unknown>;
    const customSteering =
      typeof kvSteering === "string"
        ? kvSteering
        : typeof legacy.customSteering === "string"
          ? legacy.customSteering
          : "";
    const nextStepPrompt =
      typeof kvPrompts?.nextStepPrompt === "string"
        ? kvPrompts.nextStepPrompt
        : typeof legacy.nextStepPrompt === "string"
          ? legacy.nextStepPrompt
          : "";
    const enhancerFullPrompt =
      typeof kvPrompts?.enhancerFullPrompt === "string"
        ? kvPrompts.enhancerFullPrompt
        : typeof legacy.enhancerFullPrompt === "string"
          ? legacy.enhancerFullPrompt
          : "";
    const enhancerQuickPrompt =
      typeof kvPrompts?.enhancerQuickPrompt === "string"
        ? kvPrompts.enhancerQuickPrompt
        : typeof legacy.enhancerQuickPrompt === "string"
          ? legacy.enhancerQuickPrompt
          : "";
    return {
      ...rawCfg,
      customSteering,
      nextStepPrompt,
      enhancerFullPrompt,
      enhancerQuickPrompt,
    };
  }

  const getModel = async (feature: "nextStep" | "enhancer"): Promise<AmplifierModelSelection> => {
    const saved = await room.storage.kv.get<AmplifierModelSelection>(MODEL_KV_KEYS[feature]);
    const parsed = modelSelectionSchema.safeParse(saved);
    if (parsed.success) return parsed.data;

    // Preserve the previous shared selection for both features on upgrade.
    const legacy = modelSelectionSchema.safeParse(
      await room.storage.kv.get<AmplifierModelSelection>(LEGACY_MODEL_KV_KEY),
    );
    const migrated = legacy.success ? legacy.data : feature === "nextStep" ? DEFAULT_NEXT_STEP_MODEL : DEFAULT_MODEL;
    await room.storage.kv.set(MODEL_KV_KEYS[feature], migrated);
    return migrated;
  };

  const setModel = async (
    feature: "nextStep" | "enhancer",
    next: AmplifierModelSelection,
  ): Promise<AmplifierModelSelection> => {
    const normalized = normalizeModelSelection(next);
    await room.storage.kv.set(MODEL_KV_KEYS[feature], normalized);
    // An explicit selection retries a model even if a previous run exhausted its quota.
    clearQuota(quotaKey(normalized));
    clearQuota(providerQuotaKey(normalized.providerId));
    if (feature === "nextStep") {
      lastSuggestionErrors.clear();
    }
    room.realtime.publish(MODEL_UPDATED_TOPIC, { feature, selection: normalized });
    return normalized;
  };

  const getFallbackModels = async (
    feature: "nextStep" | "enhancer",
  ): Promise<AmplifierModelSelection[]> => {
    const saved = await room.storage.kv.get<unknown>(FALLBACK_KV_KEYS[feature]);
    const parsed = fallbackListSchema.safeParse(saved);
    return parsed.success ? dedupeModelSelections(parsed.data) : [];
  };

  const setFallbackModels = async (
    feature: "nextStep" | "enhancer",
    next: readonly AmplifierModelSelection[],
  ): Promise<AmplifierModelSelection[]> => {
    const deduped = dedupeModelSelections(next);
    await room.storage.kv.set(FALLBACK_KV_KEYS[feature], deduped);
    if (feature === "nextStep") {
      lastSuggestionErrors.clear();
    }
    room.realtime.publish(FALLBACK_UPDATED_TOPIC, { feature, fallbacks: deduped });
    return deduped;
  };

  const nextStepPromptHash = (cfg: Record<string, unknown>): string =>
    "prompt:" + createHash("sha256")
      .update(JSON.stringify([resolveCustomSteering(cfg.customSteering), resolveNextStepInstructions(cfg)]))
      .digest("hex")
      .slice(0, 16);

  const matchesNextStepPrompt = (row: CachedSuggestionRow, promptHash: string): boolean =>
    // Older caches included the model settings. Keep them until the turn or instructions change.
    !row.config_hash?.startsWith("prompt:") || row.config_hash === promptHash;

  const db = room.storage.database();
  room.storage.migrate(db, [
    `CREATE TABLE IF NOT EXISTS suggestions (
      thread_id TEXT PRIMARY KEY,
      turn_key TEXT NOT NULL,
      prompt TEXT NOT NULL,
      rationale TEXT NOT NULL,
      done INTEGER NOT NULL DEFAULT 0,
      model_label TEXT NOT NULL,
      dismissed INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    )`,
    `ALTER TABLE suggestions ADD COLUMN config_hash TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE suggestions ADD COLUMN inferred_goal TEXT NOT NULL DEFAULT ''`,
    `CREATE TABLE IF NOT EXISTS quota_cooldowns (
      model_key TEXT PRIMARY KEY,
      blocked_until INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS thread_briefs (
      thread_id TEXT PRIMARY KEY,
      source_seq INTEGER NOT NULL DEFAULT 0,
      origin TEXT NOT NULL DEFAULT '',
      now_text TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL
    )`,
    `ALTER TABLE thread_briefs ADD COLUMN goal_title TEXT`,
    `CREATE TABLE IF NOT EXISTS next_step_thread_settings (
      thread_id TEXT PRIMARY KEY,
      enabled INTEGER,
      model_json TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS next_step_known_threads (
      thread_id TEXT PRIMARY KEY,
      updated_at INTEGER NOT NULL
    )`,
    `ALTER TABLE next_step_thread_settings ADD COLUMN brief_enabled INTEGER`,
    `CREATE TABLE IF NOT EXISTS next_step_outcomes (
      thread_id TEXT NOT NULL,
      turn_key TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'next-step',
      model_label TEXT NOT NULL DEFAULT '',
      suggested_done INTEGER NOT NULL DEFAULT 0,
      suggested_hash TEXT NOT NULL DEFAULT '',
      suggested_len INTEGER NOT NULL DEFAULT 0,
      shown_at INTEGER,
      edit_clicked_at INTEGER,
      dismissed_at INTEGER,
      outcome TEXT NOT NULL DEFAULT 'pending',
      final_len INTEGER,
      similarity_pct INTEGER,
      decided_at INTEGER,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (thread_id, turn_key)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_next_step_outcomes_decided_at ON next_step_outcomes (decided_at)`,
    `CREATE INDEX IF NOT EXISTS idx_next_step_outcomes_thread_updated ON next_step_outcomes (thread_id, updated_at)`,
    `CREATE TABLE IF NOT EXISTS model_usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      feature TEXT NOT NULL,
      mode TEXT NOT NULL,
      provider_id TEXT NOT NULL DEFAULT '',
      model_id TEXT NOT NULL DEFAULT '',
      model_label TEXT NOT NULL,
      used_fallback INTEGER NOT NULL DEFAULT 0,
      thread_id TEXT,
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_model_usage_events_feature_created ON model_usage_events (feature, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_model_usage_events_created ON model_usage_events (created_at)`,
    `ALTER TABLE model_usage_events ADD COLUMN enhance_outcome INTEGER`,
    `ALTER TABLE model_usage_events ADD COLUMN enhance_decided_at INTEGER`,
    `ALTER TABLE suggestions ADD COLUMN request_prompt TEXT`,
    `ALTER TABLE suggestions ADD COLUMN random_model INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE model_usage_events ADD COLUMN enhance_similarity_pct INTEGER`,
    `ALTER TABLE model_usage_events ADD COLUMN linked_turn_key TEXT`,
    `CREATE TABLE IF NOT EXISTS enhancer_thread_settings (
      thread_id TEXT PRIMARY KEY,
      model_json TEXT,
      local_only INTEGER NOT NULL DEFAULT 0
    )`,
    `ALTER TABLE enhancer_thread_settings ADD COLUMN local_only_explicit INTEGER NOT NULL DEFAULT 1`,
    `UPDATE enhancer_thread_settings SET local_only_explicit = 0 WHERE local_only = 0`,
    `UPDATE suggestions SET dismissed = 2
     WHERE dismissed = 1 AND (prompt != '' OR done = 1)
       AND EXISTS (
         SELECT 1 FROM next_step_outcomes AS outcome
         WHERE outcome.thread_id = suggestions.thread_id AND outcome.turn_key = suggestions.turn_key
           AND outcome.source = 'next-step' AND outcome.outcome = 'dismissed'
           AND outcome.dismissed_at >= suggestions.updated_at
       )`,
    `CREATE TABLE IF NOT EXISTS model_health (
      model_key TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      success_count INTEGER NOT NULL DEFAULT 0,
      failure_count INTEGER NOT NULL DEFAULT 0,
      last_success_at INTEGER,
      last_failure_at INTEGER,
      last_error TEXT,
      last_error_kind TEXT
    )`,
  ]);

  interface InFlightSuggestionJob {
    threadId: string;
    turnKey: string;
    promise: Promise<NextStepSuggestion | null>;
    controller: AbortController;
  }

  interface InFlightEnhanceJob {
    promise: Promise<EnhanceDraftResult>;
    controller: AbortController;
    subscribers: Set<string>;
  }

  interface ThreadEnhanceRecord {
    draftHash: string;
    configHash: string;
    variant: EnhancerVariant;
    jobKey?: string;
    jobId?: string;
    status: "generating" | "ready" | "unchanged" | "error";
    result: EnhanceDraftResult | null;
    modelLabel: string;
    updatedAt: number;
  }

  const inFlightSuggestions = new Map<string, InFlightSuggestionJob>();
  const quotaBlockedUntil = new Map<string, number>();
  const transientBlockedUntil = new Map<string, number>();
  const transientFailureStreak = new Map<string, number>();
  const activeAttemptLabel = new Map<string, string>();
  const nextStepTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const MAX_BG_NEXT_STEP_CONCURRENCY = 2;
  let activeBgNextSteps = 0;
  const bgNextStepQueue: Array<() => void> = [];
  const runWithBgNextStepSlot = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (activeBgNextSteps >= MAX_BG_NEXT_STEP_CONCURRENCY) {
      await new Promise<void>((resolve) => bgNextStepQueue.push(resolve));
    }
    activeBgNextSteps += 1;
    try {
      return await fn();
    } finally {
      activeBgNextSteps -= 1;
      const next = bgNextStepQueue.shift();
      next?.();
    }
  };
  const recordKnownNextStepThread = (threadId: string) => {
    db.prepare(
      `INSERT INTO next_step_known_threads (thread_id, updated_at) VALUES (?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET updated_at = excluded.updated_at`,
    ).run(threadId, Date.now());
  };
  const knownNextStepThreadIds = () => new Set([
    ...[...inFlightSuggestions.values()].map((job) => job.threadId),
    ...(db.prepare("SELECT thread_id FROM suggestions").all() as Array<{ thread_id: string }>).map((row) => row.thread_id),
    ...(db.prepare("SELECT thread_id FROM next_step_known_threads").all() as Array<{ thread_id: string }>).map((row) => row.thread_id),
  ]);
  const readThreadNextStepOverride = (threadId: string) => db.prepare(
    "SELECT enabled, brief_enabled, model_json FROM next_step_thread_settings WHERE thread_id = ?",
  ).get(threadId) as { enabled: number | null; brief_enabled: number | null; model_json: string | null } | undefined;

  async function getThreadNextStepSettings(threadId: string): Promise<ThreadNextStepSettings> {
    const row = readThreadNextStepOverride(threadId);
    const [cfg, defaultModel] = await Promise.all([settings.get(), getModel("nextStep")]);
    const parsed = row?.model_json ? modelSelectionSchema.safeParse(JSON.parse(row.model_json)) : null;
    const modelOverride = parsed?.success ? parsed.data : null;
    const enabledOverride = row?.enabled == null ? null : Boolean(row.enabled);
    const briefEnabledOverride = row?.brief_enabled == null ? null : Boolean(row.brief_enabled);
    return {
      threadId,
      enabled: enabledOverride ?? Boolean(cfg.nextStepEnabled),
      enabledOverride,
      briefEnabled: briefEnabledOverride ?? Boolean(cfg.threadBriefEnabled),
      briefEnabledOverride,
      model: modelOverride ?? defaultModel,
      modelOverride,
    };
  }

  async function getThreadNextStepModel(threadId: string) {
    return (await getThreadNextStepSettings(threadId)).model;
  }

  function invalidateThreadNextStep(threadId: string) {
    cancelInFlightNextStepForThread(threadId);
    clearDeepThinkJob(threadId, { abortRunning: true });
    clearTimeout(nextStepTimers.get(threadId));
    nextStepTimers.delete(threadId);
    db.prepare("DELETE FROM suggestions WHERE thread_id = ?").run(threadId);
    for (const key of lastSuggestionErrors.keys()) {
      if (key.startsWith(`${threadId}:`)) lastSuggestionErrors.delete(key);
    }
  }
  const quotaKey = (sel: AmplifierModelSelection) => `${sel.providerId.trim()}|${sel.model.trim()}`;
  const providerQuotaKey = (providerId: string) => `provider:${providerId.trim()}`;
  db.prepare("DELETE FROM quota_cooldowns WHERE blocked_until <= ?").run(Date.now());
  for (const row of db.prepare("SELECT model_key, blocked_until FROM quota_cooldowns").all() as Array<{ model_key: string; blocked_until: number }>) {
    if (row.blocked_until > Date.now()) quotaBlockedUntil.set(row.model_key, row.blocked_until);
  }
  const saveQuota = (key: string, until: number) => {
    quotaBlockedUntil.set(key, until);
    db.prepare(
      `INSERT INTO quota_cooldowns (model_key, blocked_until) VALUES (?, ?)
       ON CONFLICT(model_key) DO UPDATE SET blocked_until = excluded.blocked_until`,
    ).run(key, until);
  };
  const saveTransientCooldown = (key: string) => {
    const streak = transientFailureStreak.get(key) ?? 0;
    const delay = TRANSIENT_BACKOFF_STEPS_MS[Math.min(streak, TRANSIENT_BACKOFF_STEPS_MS.length - 1)];
    transientFailureStreak.set(key, streak + 1);
    transientBlockedUntil.set(key, Date.now() + delay);
  };
  const clearTransientCooldown = (key: string) => {
    transientBlockedUntil.delete(key);
    transientFailureStreak.delete(key);
  };
  const clearQuota = (key: string) => {
    quotaBlockedUntil.delete(key);
    clearTransientCooldown(key);
    db.prepare("DELETE FROM quota_cooldowns WHERE model_key = ?").run(key);
  };
  const cooldownInfoFor = (sel: AmplifierModelSelection, now = Date.now()): {
    blockedUntil: number;
    cooldownKind: "quota" | "transient" | null;
  } => {
    const key = quotaKey(sel);
    const providerKey = providerQuotaKey(sel.providerId);
    const quotaUntil = Math.max(quotaBlockedUntil.get(key) ?? 0, quotaBlockedUntil.get(providerKey) ?? 0);
    const transientUntil = transientBlockedUntil.get(key) ?? 0;
    if (quotaUntil > now && quotaUntil >= transientUntil) {
      return { blockedUntil: quotaUntil, cooldownKind: "quota" };
    }
    if (transientUntil > now) {
      return { blockedUntil: transientUntil, cooldownKind: "transient" };
    }
    return { blockedUntil: 0, cooldownKind: null };
  };
  const blockedUntilFor = (sel: AmplifierModelSelection) => cooldownInfoFor(sel).blockedUntil;

  type ModelHealthErrorKind = NonNullable<ModelHealthEntry["lastErrorKind"]>;

  const recordModelHealthSuccess = (sel: AmplifierModelSelection) => {
    const now = Date.now();
    const key = quotaKey(sel);
    db.prepare(
      `INSERT INTO model_health (model_key, provider_id, model_id, success_count, failure_count, last_success_at)
       VALUES (?, ?, ?, 1, 0, ?)
       ON CONFLICT(model_key) DO UPDATE SET
         success_count = model_health.success_count + 1,
         last_success_at = excluded.last_success_at`,
    ).run(key, sel.providerId.trim(), sel.model.trim(), now);
  };

  const recordModelHealthFailure = (sel: AmplifierModelSelection, error: string, kind: ModelHealthErrorKind) => {
    const now = Date.now();
    const key = quotaKey(sel);
    const trimmedError = error.replace(/\s+/g, " ").trim().slice(0, 240);
    db.prepare(
      `INSERT INTO model_health (model_key, provider_id, model_id, success_count, failure_count, last_failure_at, last_error, last_error_kind)
       VALUES (?, ?, ?, 0, 1, ?, ?, ?)
       ON CONFLICT(model_key) DO UPDATE SET
         failure_count = model_health.failure_count + 1,
         last_failure_at = excluded.last_failure_at,
         last_error = excluded.last_error,
         last_error_kind = excluded.last_error_kind`,
    ).run(key, sel.providerId.trim(), sel.model.trim(), now, trimmedError || "Request failed", kind);
  };

  const queryModelHealth = (): ModelHealthEntry[] => {
    const now = Date.now();
    const rows = db.prepare(
      `SELECT model_key, provider_id, model_id, success_count, failure_count,
              last_success_at, last_failure_at, last_error, last_error_kind
       FROM model_health`,
    ).all() as Array<{
      model_key: string;
      provider_id: string;
      model_id: string;
      success_count: number;
      failure_count: number;
      last_success_at: number | null;
      last_failure_at: number | null;
      last_error: string | null;
      last_error_kind: string | null;
    }>;
    const byKey = new Map<string, ModelHealthEntry>();
    for (const row of rows) {
      const sel = { providerId: row.provider_id, model: row.model_id };
      const { blockedUntil, cooldownKind } = cooldownInfoFor(sel, now);
      byKey.set(row.model_key, {
        modelKey: row.model_key,
        providerId: row.provider_id,
        modelId: row.model_id,
        modelLabel: normalizeStatsModelLabel(row.model_id || row.provider_id),
        successCount: row.success_count,
        failureCount: row.failure_count,
        lastSuccessAt: row.last_success_at,
        lastFailureAt: row.last_failure_at,
        lastError: row.last_error,
        lastErrorKind: (row.last_error_kind as ModelHealthErrorKind | null) ?? null,
        blockedUntil: blockedUntil > now ? blockedUntil : null,
        cooldownKind,
      });
    }
    const upsertActiveCooldown = (rawKey: string, until: number, kind: "quota" | "transient") => {
      if (until <= now) return;
      if (byKey.has(rawKey)) {
        const existing = byKey.get(rawKey)!;
        if (!existing.blockedUntil || until > existing.blockedUntil) {
          existing.blockedUntil = until;
          existing.cooldownKind = kind;
        }
        return;
      }
      if (rawKey.startsWith("provider:")) return;
      const sep = rawKey.indexOf("|");
      if (sep <= 0) return;
      const providerId = rawKey.slice(0, sep);
      const modelId = rawKey.slice(sep + 1);
      byKey.set(rawKey, {
        modelKey: rawKey,
        providerId,
        modelId,
        modelLabel: normalizeStatsModelLabel(modelId || providerId),
        successCount: 0,
        failureCount: 0,
        lastSuccessAt: null,
        lastFailureAt: null,
        lastError: null,
        lastErrorKind: kind === "quota" ? "quota" : "transient",
        blockedUntil: until,
        cooldownKind: kind,
      });
    };
    for (const [k, until] of quotaBlockedUntil.entries()) upsertActiveCooldown(k, until, "quota");
    for (const [k, until] of transientBlockedUntil.entries()) upsertActiveCooldown(k, until, "transient");
    return [...byKey.values()].sort((a, b) => {
      const aBlocked = a.blockedUntil ? 1 : 0;
      const bBlocked = b.blockedUntil ? 1 : 0;
      if (aBlocked !== bBlocked) return bBlocked - aBlocked;
      if (a.failureCount !== b.failureCount) return b.failureCount - a.failureCount;
      return (b.lastFailureAt ?? b.lastSuccessAt ?? 0) - (a.lastFailureAt ?? a.lastSuccessAt ?? 0);
    });
  };

  function runnableModelLabel(
    primary: AmplifierModelSelection,
    fallbacks: readonly AmplifierModelSelection[],
    eligible: (candidate: AmplifierModelSelection) => boolean = () => true,
  ): string {
    if (isRandomModel(primary)) return RANDOM_MODEL_LABEL;
    const now = Date.now();
    const chain = buildCandidateModelChain(primary, fallbacks).filter(eligible);
    const live = chain.find((candidate) => blockedUntilFor(candidate) <= now);
    const chosen = live ?? chain[0] ?? primary;
    return chosen.model || chosen.providerId;
  }
  const deepThinkJobs = new Map<string, { controller: AbortController; status: DeepThinkStatus }>();

  function idleDeepThink(): DeepThinkStatus {
    return {
      status: "idle",
      stage: "",
      stageIndex: 0,
      stageCount: DEEP_THINK_STAGE_COUNT,
      suggestion: null,
      evidence: "",
      error: null,
    };
  }

  function publishDeepThink(threadId: string, status: DeepThinkStatus, owner?: AbortController) {
    const job = deepThinkJobs.get(threadId);
    if (owner && job?.controller !== owner) return;
    if (job) job.status = status;
    if (!disposed) room.realtime.publish(DEEP_THINK_TOPIC, { threadId, ...status });
  }

  function clearDeepThinkJob(threadId: string, opts?: { abortRunning?: boolean }) {
    const job = deepThinkJobs.get(threadId);
    if (!job) return;
    if (job.status.status === "running" && !opts?.abortRunning) return;
    if (job.status.status === "running") {
      job.controller.abort();
    }
    deepThinkJobs.delete(threadId);
    if (!disposed) {
      room.realtime.publish(DEEP_THINK_TOPIC, { threadId, ...idleDeepThink() });
    }
  }
  const inFlightNextStepSends = new Set<string>();
  const inFlightDirectSendByThread = new Map<string, { turnKey: string; promptHash: string }>();
  const activeTurnSuggestedText = new Map<string, string>();
  const setActiveSuggestedText = (threadId: string, turnKey: string, prompt: string) => {
    const prefix = `${threadId}:`;
    for (const key of activeTurnSuggestedText.keys()) {
      if (key.startsWith(prefix) && key !== `${threadId}:${turnKey}`) {
        activeTurnSuggestedText.delete(key);
      }
    }
    if (prompt.trim()) {
      activeTurnSuggestedText.set(`${threadId}:${turnKey}`, prompt);
    }
  };
  const lastSuggestionErrors = new Map<string, string>();
  const enhanceCache = new Map<string, CachedEnhancement>();
  const inFlightEnhancements = new Map<string, InFlightEnhanceJob>();
  const threadEnhanceStates = new Map<string, ThreadEnhanceRecord>();
  const shownEnhanceByThread = new Map<string, { usageEventId: number; enhanced: string }>();
  const abandonedEnhanceIds = new Set<number>();
  const enhanceRewrites = new Map<number, string>();
  const activeEnhanceRequests = new Map<string, () => boolean>();
  const activeEnhanceThreads = new Map<string, string>();
  const activeEnhanceParents = new Map<string, string>();
  const earlyCancelledRequests = new Set<string>();
  const activeWorkerIds = new Set<string>();
  const cleaningWorkers = new Map<string, Promise<void>>();
  let anonEnhanceCounter = 0;

  const hashDraftText = (draft: string): string =>
    createHash("sha256").update(draft.trim()).digest("hex").slice(0, 16);

  const setThreadEnhanceRecord = (threadId: string | null | undefined, record: ThreadEnhanceRecord | null) => {
    if (!threadId) return;
    if (!record) {
      threadEnhanceStates.delete(threadId);
      return;
    }
    threadEnhanceStates.delete(threadId);
    threadEnhanceStates.set(threadId, record);
    if (threadEnhanceStates.size > MAX_ENHANCE_CACHE) {
      const oldest = threadEnhanceStates.keys().next().value;
      if (oldest) threadEnhanceStates.delete(oldest);
    }
  };

  const invalidateForInstructionChange = (
    scope: { nextStep: boolean; enhancer: boolean },
    cfg: Record<string, unknown>,
  ) => {
    if (scope.nextStep) {
      lastSuggestionErrors.clear();
      rescheduleKnownNextStepThreads({ invalidate: true, cfg });
      for (const threadId of [...deepThinkJobs.keys()]) {
        clearDeepThinkJob(threadId, { abortRunning: true });
      }
    }
    if (scope.enhancer) {
      for (const job of inFlightEnhancements.values()) job.controller.abort();
      threadEnhanceStates.clear();
      if (!disposed) room.realtime.publish(ENHANCE_UPDATED_TOPIC, { status: "invalidated" });
    }
  };

  settings.onChange((next, prev) => {
    const nextLegacy = next as Record<string, unknown>;
    const prevLegacy = prev as Record<string, unknown>;
    const nextSteering = resolveCustomSteering(nextLegacy.customSteering);
    const prevSteering = resolveCustomSteering(prevLegacy.customSteering);
    const nextStepChanged =
      nextSteering !== prevSteering ||
      resolveNextStepInstructions(nextLegacy) !== resolveNextStepInstructions(prevLegacy);
    const enhancerChanged =
      nextSteering !== prevSteering ||
      resolveEnhancerInstructions(nextLegacy, "full") !== resolveEnhancerInstructions(prevLegacy, "full") ||
      resolveEnhancerInstructions(nextLegacy, "quick") !== resolveEnhancerInstructions(prevLegacy, "quick");
    if (nextStepChanged || enhancerChanged) {
      invalidateForInstructionChange({ nextStep: nextStepChanged, enhancer: enhancerChanged }, nextLegacy);
    }
  });

  const markEarlyCancelled = (requestId: string) => {
    earlyCancelledRequests.add(requestId);
    if (earlyCancelledRequests.size > 100) {
      const oldest = earlyCancelledRequests.values().next().value;
      if (oldest) earlyCancelledRequests.delete(oldest);
    }
  };

  const cancelEnhanceRequest = (requestId: string): boolean => {
    const cancelFn = activeEnhanceRequests.get(requestId);
    if (cancelFn) {
      activeEnhanceRequests.delete(requestId);
      return cancelFn();
    }
    markEarlyCancelled(requestId);
    return false;
  };

  const enhancerThreadKey = (threadId: string) => `enhancer-thread-model:${threadId}`;
  const readThreadEnhancerSettings = db.prepare(
    "SELECT model_json, local_only, local_only_explicit FROM enhancer_thread_settings WHERE thread_id = ?",
  );
  const saveThreadEnhancerSettings = db.prepare(
    `INSERT INTO enhancer_thread_settings (thread_id, model_json, local_only, local_only_explicit)
     VALUES (?, ?, COALESCE(?, 0), CASE WHEN ? IS NULL THEN 0 ELSE 1 END)
     ON CONFLICT(thread_id) DO UPDATE SET
       model_json = COALESCE(excluded.model_json, enhancer_thread_settings.model_json),
       local_only = COALESCE(?, enhancer_thread_settings.local_only),
       local_only_explicit = CASE WHEN ? IS NULL THEN enhancer_thread_settings.local_only_explicit ELSE 1 END`,
  );
  async function getThreadEnhancerModel(threadId: string, parentThreadId?: string): Promise<ThreadEnhancerModel> {
    const [legacyModel, defaultModel] = await Promise.all([
      room.storage.kv.get<unknown>(enhancerThreadKey(threadId)),
      getModel("enhancer"),
    ]);
    const settings = readThreadEnhancerSettings.get(threadId) as
      | { model_json: string | null; local_only: number; local_only_explicit: number }
      | undefined;
    // SQL NULL inherits the legacy override. JSON null explicitly clears it.
    const rawModel = settings?.model_json == null ? legacyModel : JSON.parse(settings.model_json);
    const parsed = modelSelectionSchema.safeParse(rawModel);
    const modelOverride = parsed.success ? parsed.data : null;
    const inheritedLocalOnly = parentThreadId && parentThreadId !== threadId
      ? (await getThreadEnhancerModel(parentThreadId)).localOnly : false;
    const localOnly = settings?.local_only_explicit ? settings.local_only === 1 : inheritedLocalOnly;
    return { threadId, model: modelOverride ?? defaultModel, modelOverride, defaultModel, localOnly };
  }

  const cleanupWorker = async (workerId: string): Promise<void> => {
    const existingCleanup = cleaningWorkers.get(workerId);
    if (existingCleanup) return existingCleanup;

    const task = (async () => {
      const tryStopAndDelete = async (): Promise<boolean> => {
        try {
          await room.sdk.threads.stop({ threadId: workerId, endProcesses: true });
        } catch {
          // ignore
        }
        try {
          await room.sdk.threads.delete({ threadId: workerId, childThreadsConfirmed: true });
          return true;
        } catch {
          return false;
        }
      };

      if (await tryStopAndDelete()) return;
      await new Promise((r) => setTimeout(r, 300));
      if (await tryStopAndDelete()) return;
      safeLog.warn(`cleanupWorker could not delete ${workerId} after retry; archiving`);
      try {
        await room.sdk.threads.archive({ threadId: workerId });
      } catch {
        // ignore
      }
    })().finally(() => {
      cleaningWorkers.delete(workerId);
    });

    cleaningWorkers.set(workerId, task);
    return task;
  };

  const sweepOrphanedWorkers = async () => {
    if (disposed) return;
    try {
      const seen = new Set<string>();
      for (const archived of [false, true]) {
        if (disposed) break;
        const res = await room.sdk.threads.list({
          originPluginId: room.pluginId,
          includeHidden: true,
          archived,
          limit: 50,
        });
        const list = Array.isArray(res) ? res : [];
        for (const t of list) {
          if (disposed) break;
          const id = typeof t?.id === "string" ? t.id : null;
          if (!id || seen.has(id) || activeWorkerIds.has(id) || t.visibility !== "hidden") continue;
          seen.add(id);
          await cleanupWorker(id);
          safeLog.info(`cleaned orphaned worker ${id}`);
        }
      }
    } catch {
      // ignore startup sweep failures
    }
  };

  const orphanSweepTimer = setTimeout(() => {
    void sweepOrphanedWorkers();
  }, 1500);

  const setEnhanceCache = (key: string, value: CachedEnhancement) => {
    enhanceCache.delete(key);
    enhanceCache.set(key, value);
    if (enhanceCache.size > MAX_ENHANCE_CACHE) {
      const oldest = enhanceCache.keys().next().value;
      if (oldest) enhanceCache.delete(oldest);
    }
  };

  const getCachedThreadBrief = (threadId: string, title: string): CachedThreadBrief | null => {
    const row = db
      .prepare("SELECT source_seq, origin, now_text, goal_title FROM thread_briefs WHERE thread_id = ?")
      .get(threadId) as { source_seq: number; origin: string; now_text: string; goal_title: string | null } | undefined;
    if (!row) return null;
    return {
      sourceSeq: Number(row.source_seq) || 0,
      // Legacy rows describe the opening request. A rename also invalidates the saved goal.
      origin: row.goal_title === title ? row.origin : "",
      nowText: row.now_text || "",
    };
  };

  const saveCachedThreadBrief = (threadId: string, sourceSeq: number, title: string, origin: string, nowText: string) => {
    if (!origin && !nowText) return;
    db.prepare(
      `INSERT INTO thread_briefs (thread_id, source_seq, origin, now_text, updated_at, goal_title)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET
         source_seq = excluded.source_seq,
         origin = CASE WHEN excluded.origin != '' THEN excluded.origin ELSE thread_briefs.origin END,
         goal_title = CASE WHEN excluded.origin != '' THEN excluded.goal_title ELSE thread_briefs.goal_title END,
         now_text = excluded.now_text,
         updated_at = excluded.updated_at
       WHERE excluded.source_seq >= thread_briefs.source_seq`,
    ).run(threadId, sourceSeq, origin, nowText, Date.now(), origin ? title : null);
  };

  const getCachedSuggestionRow = (threadId: string, turnKey: string): CachedSuggestionRow | null => {
    const row = db
      .prepare("SELECT * FROM suggestions WHERE thread_id = ? AND turn_key = ?")
      .get(threadId, turnKey) as CachedSuggestionRow | undefined;
    return row ?? null;
  };

  const saveCachedSuggestion = (item: NextStepSuggestion, configHash: string, requestPrompt: string) => {
    db.prepare(
      `INSERT INTO suggestions (thread_id, turn_key, prompt, rationale, done, model_label, dismissed, updated_at, config_hash, inferred_goal, request_prompt, random_model)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET
         turn_key = excluded.turn_key,
         prompt = excluded.prompt,
         rationale = excluded.rationale,
         done = excluded.done,
         model_label = excluded.model_label,
         dismissed = excluded.dismissed,
         updated_at = excluded.updated_at,
         config_hash = excluded.config_hash,
         inferred_goal = excluded.inferred_goal,
         request_prompt = excluded.request_prompt,
         random_model = excluded.random_model`,
    ).run(
      item.threadId,
      item.turnKey,
      item.prompt,
      item.rationale,
      item.done ? 1 : 0,
      item.modelLabel,
      item.dismissed ? 1 : 0,
      item.updatedAt,
      configHash,
      item.inferredGoal || "",
      requestPrompt,
      Number(Boolean(item.randomModel)),
    );
  };

  const markSuggestionDismissed = (threadId: string, turnKey: string, state = SUGGESTION_DISMISSED) => {
    const updated = db
      .prepare("UPDATE suggestions SET dismissed = ? WHERE thread_id = ? AND turn_key = ?")
      .run(state, threadId, turnKey);
    if (updated.changes === 0) {
      db.prepare(
        `INSERT INTO suggestions (thread_id, turn_key, prompt, rationale, done, model_label, dismissed, updated_at, config_hash)
         VALUES (?, ?, '', '', 0, '', 1, ?, '')
         ON CONFLICT(thread_id) DO NOTHING`,
      ).run(threadId, turnKey, Date.now());
    }
  };

  interface OutcomeSnapshotInput {
    threadId: string;
    turnKey: string;
    source: NextStepSource;
    modelLabel: string;
    done: boolean;
    prompt: string;
  }

  const resolveOutcomeSnapshot = (
    threadId: string,
    turnKey: string,
    preferredSource?: NextStepSource,
  ): OutcomeSnapshotInput | null => {
    const deepJob = deepThinkJobs.get(threadId);
    const deepSuggestion = deepJob?.status.status === "ready" ? deepJob.status.suggestion : null;
    if (
      deepSuggestion &&
      deepSuggestion.turnKey === turnKey &&
      !deepSuggestion.needsClarification &&
      (preferredSource === "deep-think" || (!preferredSource && (deepSuggestion.prompt.trim().length > 0 || deepSuggestion.done)))
    ) {
      return {
        threadId,
        turnKey,
        source: "deep-think",
        modelLabel: deepSuggestion.modelLabel || "",
        done: Boolean(deepSuggestion.done),
        prompt: deepSuggestion.prompt || "",
      };
    }
    const cachedRow = getCachedSuggestionRow(threadId, turnKey);
    if (cachedRow) {
      return {
        threadId,
        turnKey,
        source: preferredSource ?? "next-step",
        modelLabel: cachedRow.model_label || "",
        done: cachedRow.done === 1,
        prompt: cachedRow.prompt || "",
      };
    }
    return null;
  };

  const upsertOutcomeShown = (snap: OutcomeSnapshotInput, now = Date.now()) => {
    const promptTrimmed = snap.prompt.trim();
    const promptHash = hashNextStepText(promptTrimmed);
    db.prepare(
      `INSERT INTO next_step_outcomes (
         thread_id, turn_key, source, model_label, suggested_done, suggested_hash, suggested_len,
         shown_at, outcome, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
       ON CONFLICT(thread_id, turn_key) DO UPDATE SET
         source = CASE
           WHEN next_step_outcomes.outcome IN ('pending', 'dismissed') THEN excluded.source
           ELSE next_step_outcomes.source
         END,
         model_label = CASE
           WHEN next_step_outcomes.outcome IN ('pending', 'dismissed') THEN excluded.model_label
           ELSE next_step_outcomes.model_label
         END,
         suggested_done = CASE
           WHEN next_step_outcomes.outcome IN ('pending', 'dismissed') THEN excluded.suggested_done
           ELSE next_step_outcomes.suggested_done
         END,
         suggested_hash = CASE
           WHEN next_step_outcomes.outcome IN ('pending', 'dismissed') THEN excluded.suggested_hash
           ELSE next_step_outcomes.suggested_hash
         END,
         suggested_len = CASE
           WHEN next_step_outcomes.outcome IN ('pending', 'dismissed') THEN excluded.suggested_len
           ELSE next_step_outcomes.suggested_len
         END,
         shown_at = COALESCE(next_step_outcomes.shown_at, excluded.shown_at),
         edit_clicked_at = CASE
           WHEN next_step_outcomes.outcome IN ('pending', 'dismissed')
             AND next_step_outcomes.suggested_hash != excluded.suggested_hash THEN NULL
           ELSE next_step_outcomes.edit_clicked_at
         END,
         dismissed_at = CASE
           WHEN next_step_outcomes.outcome IN ('pending', 'dismissed')
             AND next_step_outcomes.suggested_hash != excluded.suggested_hash THEN NULL
           ELSE next_step_outcomes.dismissed_at
         END,
         outcome = CASE
           WHEN next_step_outcomes.outcome IN ('pending', 'dismissed')
             AND next_step_outcomes.suggested_hash != excluded.suggested_hash THEN 'pending'
           ELSE next_step_outcomes.outcome
         END,
         updated_at = excluded.updated_at`,
    ).run(
      snap.threadId,
      snap.turnKey,
      snap.source,
      snap.modelLabel,
      snap.done ? 1 : 0,
      promptHash,
      promptTrimmed.length,
      now,
      now,
    );
    setActiveSuggestedText(snap.threadId, snap.turnKey, snap.prompt);
  };

  const recordOutcomeEditClick = (threadId: string, turnKey: string, now = Date.now()) => {
    const snap = resolveOutcomeSnapshot(threadId, turnKey);
    if (snap) {
      upsertOutcomeShown(snap, now);
    }
    db.prepare(
      `UPDATE next_step_outcomes
       SET shown_at = COALESCE(shown_at, ?),
           edit_clicked_at = COALESCE(edit_clicked_at, ?),
           outcome = CASE WHEN outcome = 'dismissed' THEN 'pending' ELSE outcome END,
           updated_at = ?
       WHERE thread_id = ? AND turn_key = ? AND outcome IN ('pending', 'dismissed')`,
    ).run(now, now, now, threadId, turnKey);
  };

  const recordOutcomeDismiss = (threadId: string, turnKey: string, now = Date.now()) => {
    db.prepare(
      `UPDATE next_step_outcomes
       SET dismissed_at = COALESCE(dismissed_at, ?),
           outcome = CASE WHEN outcome = 'pending' THEN 'dismissed' ELSE outcome END,
           updated_at = ?
       WHERE thread_id = ? AND turn_key = ? AND outcome = 'pending'`,
    ).run(now, now, threadId, turnKey);
  };

  const recordOutcomeDirectSend = (
    snap: OutcomeSnapshotInput,
    submittedPrompt: string,
    now = Date.now(),
  ) => {
    upsertOutcomeShown(snap, now);
    db.prepare(
      `UPDATE next_step_outcomes
       SET outcome = 'sent_direct',
           final_len = ?,
           similarity_pct = 100,
           decided_at = COALESCE(decided_at, ?),
           shown_at = COALESCE(shown_at, ?),
           updated_at = ?
       WHERE thread_id = ? AND turn_key = ? AND outcome IN ('pending', 'dismissed')`,
    ).run(submittedPrompt.trim().length, now, now, now, snap.threadId, snap.turnKey);
    activeTurnSuggestedText.delete(`${snap.threadId}:${snap.turnKey}`);
    room.realtime.publish(STATS_UPDATED_TOPIC, { threadId: snap.threadId, outcome: "sent_direct" });
  };

  const recordModelUsage = (args: {
    feature: AmplifierUsageFeature;
    mode: "next-step" | "deep-think" | "enhancer-full" | "enhancer-quick";
    providerId: string;
    modelId: string;
    modelLabel: string;
    usedFallback: boolean;
    threadId?: string | null;
    offeredRewrite?: boolean;
  }) => {
    const now = Date.now();
    const canonicalLabel = normalizeStatsModelLabel(args.modelLabel || args.modelId || args.providerId);
    const event = db.prepare(
      `INSERT INTO model_usage_events (
         feature, mode, provider_id, model_id, model_label, used_fallback, thread_id, created_at, enhance_outcome
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    ).get(
      args.feature,
      args.mode,
      args.providerId.trim(),
      args.modelId.trim(),
      canonicalLabel,
      args.usedFallback ? 1 : 0,
      args.threadId ?? null,
      now,
      args.offeredRewrite ? -1 : null,
    ) as { id: number };
    room.realtime.publish(STATS_UPDATED_TOPIC, { feature: args.feature, modelLabel: canonicalLabel });
    return event.id;
  };

  const queryNextStepStats = (days: number | null): NextStepStatsSummary => {
    const cutoffMs = days !== null ? Date.now() - days * 24 * 60 * 60 * 1000 : null;
    const rows = (
      cutoffMs === null
        ? db
            .prepare(
              `SELECT thread_id, turn_key, source, model_label, suggested_done, outcome, shown_at, similarity_pct,
                      COALESCE(decided_at, shown_at, updated_at) AS decided_at
               FROM next_step_outcomes
               WHERE shown_at IS NOT NULL`,
            )
            .all()
        : db
            .prepare(
              `SELECT thread_id, turn_key, source, model_label, suggested_done, outcome, shown_at, similarity_pct,
                      COALESCE(decided_at, shown_at, updated_at) AS decided_at
               FROM next_step_outcomes
               WHERE shown_at IS NOT NULL
                 AND COALESCE(decided_at, dismissed_at, shown_at, updated_at) >= ?`,
            )
            .all(cutoffMs)
    ) as NextStepOutcomeRow[];
    const usageRows = (
      cutoffMs === null
        ? db
            .prepare(
              `SELECT feature, mode, provider_id, model_id, model_label, used_fallback
               FROM model_usage_events`,
            )
            .all()
        : db
            .prepare(
              `SELECT feature, mode, provider_id, model_id, model_label, used_fallback
               FROM model_usage_events
               WHERE created_at >= ?`,
            )
            .all(cutoffMs)
    ) as ModelUsageRow[];
    const enhanceStats = db.prepare(
      `SELECT model_label AS modelLabel, SUM(enhance_outcome) AS accepted, COUNT(*) AS totalDecided
       FROM model_usage_events
       WHERE feature = 'enhancer' AND enhance_decided_at >= ? AND enhance_outcome IN (0, 1)
       GROUP BY model_label`,
    ).all(cutoffMs ?? 0) as Omit<EnhanceModelStats, "acceptanceRatePct">[];
    const enhanceEvents = db.prepare(
      `SELECT thread_id, model_label, enhance_outcome, enhance_decided_at, enhance_similarity_pct, linked_turn_key
       FROM model_usage_events
       WHERE feature = 'enhancer' AND enhance_decided_at >= ? AND enhance_outcome IN (0, 1)`,
    ).all(cutoffMs ?? 0) as EnhanceOutcomeEventRow[];
    return {
      ...aggregateNextStepOutcomeRows(rows, days, usageRows, enhanceStats, enhanceEvents),
      modelHealth: queryModelHealth(),
    };
  };

  const cancelInFlightNextStepForThread = (threadId: string, turnKey?: string): boolean => {
    let cancelled = false;
    for (const [key, job] of inFlightSuggestions.entries()) {
      if (job.threadId !== threadId) continue;
      if (turnKey && job.turnKey !== turnKey) continue;
      job.controller.abort();
      inFlightSuggestions.delete(key);
      activeAttemptLabel.delete(key);
      cancelled = true;
    }
    return cancelled;
  };

  async function runHiddenWorker(args: {
    mode: "next-step" | "enhancer-full" | "enhancer-quick" | "deep-think";
    scope: string;
    projectId: string | null;
    prompt: string;
    modelCfg: AmplifierModelSelection;
    signal?: AbortSignal;
  }): Promise<{
    rawText: string;
    resolvedLabel: string;
    actualProviderId: string;
    actualModelId: string;
    error: string | null;
    cancelled: boolean;
  }> {
    const { mode, scope, prompt, modelCfg, signal } = args;
    const providerId = modelCfg.providerId;
    const model = modelCfg.model;
    const reasoningLevel = asReasoningLevel(modelCfg.reasoningLevel);
    const serviceTier = asServiceTier(modelCfg.serviceTier);
    // Never silently escalate a provider to full access for a text-only task.
    const permissionMode = "accept-edits" as const;
    const startedAt = Date.now();
    let workerId: string | null = null;
    let onAbort: (() => void) | null = null;

    if (signal?.aborted || disposed) {
      safeLog.info(`run cancelled before spawn mode=${mode} scope=${scope}`);
      return {
        rawText: "",
        resolvedLabel: model || providerId,
        actualProviderId: providerId,
        actualModelId: model,
        error: null,
        cancelled: true,
      };
    }

    try {
      const projectId = args.projectId;
      if (!projectId) throw new Error("Cannot start amplifier worker: no project is selected.");
      const providers = await room.sdk.providers.list();
      const provider = providers.find((item) => item.id === providerId);
      if (!provider?.capabilities?.permissionModes?.includes("accept-edits")) {
        throw new Error(`${providerId}: restricted worker mode unavailable; choose a provider that supports accept-edits.`);
      }
      const spawnPromise = room.sdk.threads.spawn({
        projectId,
        executionTarget: "local",
        environment: { type: "project-default" },
        providerId,
        model,
        ...(reasoningLevel ? { reasoningLevel } : {}),
        ...(serviceTier ? { serviceTier } : {}),
        permissionMode,
        visibility: "hidden",
        title: "Cognitive Amplifier worker",
        prompt,
      });

      let onSpawnAbort: (() => void) | null = null;
      const spawnOutcome = await Promise.race([
        spawnPromise.then(
          (value) => ({ kind: "spawned" as const, value }),
          (err: unknown) => ({ kind: "error" as const, err }),
        ),
        new Promise<{ kind: "aborted" }>((resolve) => {
          if (!signal) return;
          onSpawnAbort = () => resolve({ kind: "aborted" });
          if (signal.aborted) {
            onSpawnAbort();
            return;
          }
          signal.addEventListener("abort", onSpawnAbort, { once: true });
        }),
      ]);
      if (onSpawnAbort && signal) {
        signal.removeEventListener("abort", onSpawnAbort);
        onSpawnAbort = null;
      }

      if (spawnOutcome.kind === "aborted" || signal?.aborted || disposed) {
        safeLog.info(`run cancelled mid-spawn mode=${mode} scope=${scope} ms=${Date.now() - startedAt}`);
        if (spawnOutcome.kind === "spawned") {
          const lateId = spawnOutcome.value?.id ?? null;
          if (lateId) workerId = lateId;
        } else {
          // Ensure late-resolving spawn cleans up its worker without leaking or throwing
          void spawnPromise.then(
            (lateSpawned) => {
              const lateId = lateSpawned?.id ?? null;
              if (lateId) {
                safeLog.info(`cleaning worker resolved after cancel mode=${mode} scope=${scope} worker=${lateId}`);
                void cleanupWorker(lateId);
              }
            },
            () => {},
          );
        }
        return {
          rawText: "",
          resolvedLabel: model || providerId,
          actualProviderId: providerId,
          actualModelId: model,
          error: null,
          cancelled: true,
        };
      }

      if (spawnOutcome.kind === "error") {
        throw spawnOutcome.err;
      }

      const spawned = spawnOutcome.value;
      workerId = spawned?.id ?? null;
      if (!workerId) throw new Error("Worker thread failed to start");
      activeWorkerIds.add(workerId);

      const activeId = workerId;
      const waitPromise = room.sdk.threads.wait({
        threadId: activeId,
        status: "idle",
        timeoutMs: workerTimeoutMs(reasoningLevel),
      });
      waitPromise.catch(() => {});

      const abortPromise = new Promise<"aborted">((resolve) => {
        if (!signal) return;
        onAbort = () => {
          void room.sdk.threads.stop({ threadId: activeId, endProcesses: true }).catch(() => {});
          resolve("aborted");
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      });

      const outcome = await Promise.race([
        waitPromise.then(
          () => ({ kind: "done" as const, err: null as unknown }),
          (err: unknown) => ({ kind: "error" as const, err }),
        ),
        abortPromise.then(() => ({ kind: "aborted" as const, err: null as unknown })),
      ]);

      if (onAbort && signal) {
        signal.removeEventListener("abort", onAbort);
        onAbort = null;
      }

      if (outcome.kind === "aborted" || signal?.aborted || disposed) {
        safeLog.info(
          `run cancelled mode=${mode} scope=${scope} worker=${activeId} ms=${Date.now() - startedAt}`,
        );
        return {
          rawText: "",
          resolvedLabel: model || providerId,
          actualProviderId: providerId,
          actualModelId: model,
          error: null,
          cancelled: true,
        };
      }

      const waitError =
        outcome.kind === "error"
          ? outcome.err instanceof Error
            ? outcome.err.message
            : String(outcome.err)
          : null;

      const [out, workerDetails, workerTimeline] = await Promise.all([
        room.sdk.threads.output({ threadId: activeId }).catch(() => null),
        room.sdk.threads.get({ threadId: activeId }).catch(() => null),
        room.sdk.threads.timeline({ threadId: activeId, segmentLimit: "12" }).catch(() => null),
      ]);

      if (signal?.aborted || disposed) {
        safeLog.info(
          `run cancelled post-wait mode=${mode} scope=${scope} worker=${activeId} ms=${Date.now() - startedAt}`,
        );
        return {
          rawText: "",
          resolvedLabel: model || providerId,
          actualProviderId: providerId,
          actualModelId: model,
          error: null,
          cancelled: true,
        };
      }

      const outRec = out as Record<string, unknown> | null;
      const detailsRec = workerDetails as {
        thread?: Record<string, unknown>;
        execution?: { model?: string; reasoningLevel?: string };
      } | null;
      const workerThread = detailsRec?.thread ?? (workerDetails as Record<string, unknown> | null);
      const outHasError = typeof outRec?.error === "string" && outRec.error.trim().length > 0;
      const rawTextEarly =
        textFromUnknown(outRec?.output).trim() ||
        (!outHasError ? textFromUnknown(outRec?.text ?? outRec?.result).trim() : "") ||
        assistantTextFromTimeline(workerTimeline).trim();
      if (waitError && (workerThread?.status !== "idle" || !rawTextEarly || outHasError)) {
        const status = typeof workerThread?.status === "string" ? workerThread.status : "unknown";
        const detail =
          (typeof workerThread?.error === "string" && workerThread.error) ||
          (typeof workerThread?.statusDetail === "string" && workerThread.statusDetail) ||
          (typeof outRec?.error === "string" && outRec.error) ||
          waitError;
        safeLog.warn(
          `worker ${activeId} ended status=${status} provider=${String(workerThread?.providerId ?? "?")} model=${detailsRec?.execution?.model ?? "?"} requested=${providerId}/${model} detail=${String(detail).slice(0, 400)}`,
        );
        throw new Error(String(detail).slice(0, 400));
      }

      const actualProvider =
        typeof workerThread?.providerId === "string" ? workerThread.providerId : providerId;
      const actualModel = detailsRec?.execution?.model ?? model;
      const actualEffort = detailsRec?.execution?.reasoningLevel ?? reasoningLevel ?? "";
      const fallback = (workerTimeline as { modelFallback?: unknown } | null)?.modelFallback ?? null;
      const resolvedLabel = fallback
        ? `${actualModel} (fallback)`
        : actualModel || actualProvider;
      const elapsedMs = Date.now() - startedAt;

      safeLog.info(
        `run mode=${mode} scope=${scope} requested=${providerId}/${model}${reasoningLevel ? `(${reasoningLevel})` : ""} actual=${actualProvider}/${actualModel}${actualEffort ? `(${actualEffort})` : ""} fallback=${fallback ? JSON.stringify(fallback) : "none"} ms=${elapsedMs}`,
      );

      const rawText = rawTextEarly || assistantTextFromTimeline(workerTimeline);
      if (!rawText.trim()) {
        const outputType = outRec?.output == null ? "null" : typeof outRec.output;
        safeLog.warn(
          `worker ${activeId} returned no text outputType=${outputType} timelineRows=${Array.isArray(workerTimeline?.rows) ? workerTimeline.rows.length : 0}`,
        );
      }
      return {
        rawText,
        resolvedLabel,
        actualProviderId: actualProvider,
        actualModelId: actualModel,
        error: typeof outRec?.error === "string" ? outRec.error : null,
        cancelled: false,
      };
    } finally {
      if (onAbort && signal) {
        signal.removeEventListener("abort", onAbort);
      }
      if (workerId) {
        activeWorkerIds.delete(workerId);
        await cleanupWorker(workerId);
      }
    }
  }

  interface ThreadRecordLike {
    id?: string;
    projectId?: string;
    title?: string | null;
    status?: string;
    visibility?: string;
    originPluginId?: string | null;
    archivedAt?: number | null;
    purpose?: { text?: string | null; goal?: string | null; sourceSeq?: number } | null;
  }

  function unwrapThread(details: unknown): ThreadRecordLike | null {
    if (!details || typeof details !== "object") return null;
    const rec = details as Record<string, unknown>;
    if (rec.thread && typeof rec.thread === "object") {
      return rec.thread as ThreadRecordLike;
    }
    return rec as ThreadRecordLike;
  }

  async function readOpeningRequests(threadId: string): Promise<string[]> {
    try {
      const events = await room.sdk.threads.events.list({
        threadId, types: ["client/turn/requested"], order: "asc", limit: "12",
      });
      return events
        .filter(event => event.type === "client/turn/requested" && event.data.initiator === "user")
        .map(event => event.type === "client/turn/requested"
          ? event.data.input.filter(part => part.type === "text").map(part => part.text).join("\n")
          : "")
        .filter(text => text.trim());
    } catch {
      return [];
    }
  }

  async function readThreadContextForNextStep(threadId: string, segmentLimit = "10") {
    const details = await room.sdk.threads.get({ threadId });
    const thread = unwrapThread(details);
    if (!thread) return null;
    if (thread.visibility === "hidden" || thread.originPluginId === room.pluginId) return null;
    if (thread.archivedAt !== null && thread.archivedAt !== undefined) return null;
    if (thread.status !== "idle") return { eligible: false as const, reason: "running" as const, thread };

    const timeline = await room.sdk.threads.timeline({ threadId, segmentLimit });
    const rows: TimelineRow[] = Array.isArray(timeline?.rows) ? timeline.rows : [];
    const messages = rows
      .filter(
        (r) =>
          r.kind === "conversation" &&
          (r.role === "user" || r.role === "assistant") &&
          typeof r.text === "string" &&
          r.text.trim().length > 0,
      )
      .map((r) => ({
        id: r.id ?? "",
        role: r.role as "user" | "assistant",
        text: r.text!.trim(),
        seqEnd: r.sourceSeqEnd ?? 0,
      }));

    if (messages.length === 0) return { eligible: false as const, reason: "empty" as const, thread };
    const last = messages[messages.length - 1];
    if (last.role !== "assistant") {
      return { eligible: false as const, reason: "waiting_for_assistant" as const, thread };
    }

    const turnKey = `${last.id || "msg"}:${last.seqEnd || timeline?.maxSeq || messages.length}`;
    return {
      eligible: true as const,
      thread,
      turnKey,
      messages,
    };
  }

  async function readOptionalContextForEnhancer(threadId: string | null | undefined) {
    if (!threadId) return { contextBlock: "", contextSignature: "new" };
    try {
      const [details, timeline] = await Promise.all([
        room.sdk.threads.get({ threadId }).catch(() => null),
        room.sdk.threads.timeline({ threadId, segmentLimit: "4" }).catch(() => null),
      ]);
      const thread = unwrapThread(details);
      const title = typeof thread?.title === "string" && thread.title ? thread.title : "";
      const rows: TimelineRow[] = Array.isArray(timeline?.rows) ? timeline.rows : [];
      const filtered = rows
        .filter(
          (r) =>
            r.kind === "conversation" &&
            (r.role === "user" || r.role === "assistant") &&
            typeof r.text === "string" &&
            r.text.trim().length > 0,
        )
        .slice(-MAX_CONTEXT_ENHANCER);
      const recent = filtered.map((r, idx) => {
        const isLatest = idx === filtered.length - 1;
        const maxChars = isLatest ? MAX_CHARS_ENHANCER_LATEST : MAX_CHARS_ENHANCER_EARLIER;
        const headRatio = r.role === "assistant" ? (isLatest ? 0.35 : 0.45) : 0.5;
        return `${r.role === "user" ? "USER" : "ASSISTANT"}: ${clipHeadTail(r.text!, maxChars, headRatio)}`;
      });

      const lines = [title ? `Thread title: ${title}` : "", ...recent].filter(Boolean);
      return {
        contextBlock: lines.join("\n"),
        contextSignature: `${threadId}:${timeline?.maxSeq ?? lines.length}`,
      };
    } catch {
      return { contextBlock: "", contextSignature: threadId };
    }
  }

  function buildNextStepPrompt(
    thread: any,
    messages: Array<{ role: "user" | "assistant"; text: string }>,
    customSteering: string,
    instructions: string,
    openingRequests: readonly string[] = [],
    previousGoal?: string,
  ): string {
    const title = typeof thread.title === "string" && thread.title ? thread.title : "(untitled)";
    const purposeText =
      thread.purpose && typeof thread.purpose.text === "string" ? thread.purpose.text : "";
    const { transcript, includedUserTexts } = formatNextStepTranscript(messages);
    const openingContext = openingRequests
      .map((text) => text.trim())
      .filter((text) => text.length > 0 && !includedUserTexts.has(text))
      .slice(0, 3)
      .map((text, idx) => `[Opening user request ${idx + 1}]: ${clipHeadTail(text, 800)}`)
      .join("\n");

    return [
      instructions,
      "Do NOT call any tools, do NOT run shell commands, and do NOT read or modify any files.",
      "",
      `Thread title: ${title}`,
      purposeText ? `Current thread status: ${purposeText}` : "",
      customSteering.trim() ? `User's personal steering rules:\n${customSteering.trim()}` : "",
      openingContext
        ? `Opening user requests (why this thread began; later explicit changes of direction take precedence):\n${openingContext}`
        : "",
      "Recent conversation:",
      transcript,
      "",
      'Identify the user’s current goal in one short plain-English line as inferredGoal (max ~14 words), grounded in the conversation. Leave it empty if unclear.',
      'Only include rationale when it adds concrete info about why this move matters now (4–12 words); leave rationale empty rather than writing generic filler.',
      previousGoal ? `Previously established thread goal: ${previousGoal}` : "",
      'For the Goal banner, write tldrOrigin in 5–10 words: the main project or outcome the user would come back to this thread for. Use the thread title and sustained work as anchors. Keep an established goal across small follow-ups and status checks. Change it when the user clearly redirects the thread. Ignore incidental opening requests and setup instructions. If unclear, leave it empty.',
      'For the Now banner, write tldrNow in 6–12 words: current state and the main open item or blocker.',
      'Reply with ONLY a valid JSON object and nothing else: {"done": false, "prompt": "...", "rationale": "...", "inferredGoal": "...", "tldrOrigin": "...", "tldrNow": "..."}',
    ]
      .filter(Boolean)
      .join("\n");
  }

  function resolveEnhancerInstructions(cfg: Record<string, unknown>, variant: EnhancerVariant): string {
    const raw = variant === "quick" ? cfg.enhancerQuickPrompt : cfg.enhancerFullPrompt;
    if (typeof raw === "string" && raw.trim().length > 0) return raw.trim();
    return variant === "quick" ? DEFAULT_ENHANCER_QUICK_PROMPT : DEFAULT_ENHANCER_FULL_PROMPT;
  }

  function buildEnhancerPrompt(
    draft: string,
    contextBlock: string,
    customSteering: string,
    instructions: string,
  ): string {
    return [
      instructions.trim(),
      "Do NOT call any tools, do NOT run shell commands, and do NOT read or modify any files.",
      "",
      contextBlock
        ? `Current thread context (use this to resolve references like 'that', 'it', 'option 2', and keep continuity):\n${contextBlock}\n`
        : "",
      customSteering.trim() ? `User's personal steering & style rules:\n${customSteering.trim()}\n` : "",
      "User's raw draft:",
      draft,
      "",
      'Reply with ONLY a valid JSON object and nothing else: {"changed": true, "enhanced": "...", "summary": "..."}',
    ]
      .filter(Boolean)
      .join("\n");
  }

  let airlockUnavailable = false;

  async function runWorkerWithFallback<T>(args: {
    mode: "next-step" | "enhancer-full" | "enhancer-quick" | "deep-think" | "steering-scan";
    scope: string;
    projectId: string | null;
    prompt: string;
    primaryModel: AmplifierModelSelection;
    fallbackModels: readonly AmplifierModelSelection[];
    localOnly?: boolean;
    retryPrimary?: boolean;
    signal?: AbortSignal;
    emptyErrorLabel: string;
    parse: (rawText: string) => T | null;
    onAttempt?: (modelLabel: string) => void;
  }): Promise<
    | { cancelled: true }
    | {
        cancelled: false;
        parsed: T;
        resolvedLabel: string;
        providerId: string;
        modelId: string;
        usedFallback: boolean;
      }
  > {
    const airlock = args.mode === "next-step";
    const toolFree = args.mode === "enhancer-full" || args.mode === "enhancer-quick" || args.mode === "deep-think" || args.mode === "steering-scan";
    const randomMode = isRandomModel(args.primaryModel);
    const fallbacks = args.localOnly ? args.fallbackModels.filter(isOnDeviceEnhancerModel) : args.fallbackModels;
    let chain = buildCandidateModelChain(args.primaryModel, fallbacks)
      .filter((candidate) => !args.localOnly || isOnDeviceEnhancerModel(candidate))
      .filter((candidate) => !airlock || randomMode || supportsAirlockNextStep(candidate))
      .filter((candidate) => !toolFree || candidate.providerId !== "pi" || supportsAirlockPi(candidate));
    if (args.localOnly && !chain.length) {
      throw new Error("Local-only Enhance needs Apple FM (On-Device). Select it or add it to the Prompt Enhancer fallback list.");
    }
    if (!airlock && !toolFree && randomMode && chain.length > 0) {
      const providers = await room.sdk.providers.list().catch(() => []);
      const acceptEditsProviders = new Set(
        providers
          .filter((item) => item?.capabilities?.permissionModes?.includes("accept-edits"))
          .map((item) => item.id),
      );
      if (acceptEditsProviders.size > 0) {
        const eligible = chain.filter((candidate) => (args.mode !== "deep-think" && supportsAirlockPi(candidate)) || acceptEditsProviders.has(candidate.providerId));
        if (eligible.length > 0) chain = eligible;
      }
    }
    if (randomMode && chain.length > 1) {
      const now = Date.now();
      const live: AmplifierModelSelection[] = [];
      const blocked: AmplifierModelSelection[] = [];
      for (const candidate of chain) {
        if (blockedUntilFor(candidate) > now) blocked.push(candidate);
        else live.push(candidate);
      }
      if (live.length > 0 && blocked.length > 0) {
        chain = [...live, ...blocked];
      }
    }
    if (randomMode && !chain.length) {
      throw new Error("Add a fallback model to use Random.");
    }
    if (airlock && !chain.length) {
      throw new Error("Next Step uses Airlock. Select a supported model or add one to the Next Step fallback list.");
    }
    if ((airlock || toolFree) && !room.experimental_aiServices?.complete) {
      if (args.localOnly) throw new Error("Local-only Enhance is unavailable. Update Cloudroom and retry.");
      throw new Error(airlock
        ? "Airlock completions are unavailable in this Cloudroom version. Update Cloudroom and retry Next Step."
        : "Enhance and Deep Think require tool-free completion. Update Cloudroom and retry.");
    }
    let lastError = "";
    let lastModelLabel = args.primaryModel.model || args.primaryModel.providerId;
    let earliestCooldown = Infinity;
    let attempts = 0;
    const providersWithoutLogin = new Set<string>();

    for (let i = 0; i < chain.length; i += 1) {
      if (args.signal?.aborted || disposed) return { cancelled: true };
      const candidate = chain[i];
      if (providersWithoutLogin.has(candidate.providerId)) continue;
      const isPrimary = randomMode ? i === 0 : modelSelectionKey(candidate) === modelSelectionKey(args.primaryModel);
      const candidateKey = quotaKey(candidate);
      const { blockedUntil, cooldownKind } = cooldownInfoFor(candidate);
      const skipForCooldown = blockedUntil > Date.now() && (
        cooldownKind === "transient"
          ? (randomMode || !isPrimary)
          : !(isPrimary && args.retryPrimary && !randomMode)
      );
      if (skipForCooldown) {
        earliestCooldown = Math.min(earliestCooldown, blockedUntil);
        const next = chain[i + 1];
        if (!next) break;
        safeLog.info(
          `quota skip mode=${args.mode} scope=${args.scope} model=${candidate.providerId}/${candidate.model} kind=${cooldownKind ?? "quota"} until=${new Date(blockedUntil).toISOString()} next=${next.providerId}/${next.model}`,
        );
        continue;
      }
      if (isOnDeviceEnhancerModel(candidate) && !args.localOnly && args.prompt.length > APPLE_FM_MAX_PROMPT_CHARS && i + 1 < chain.length) {
        const next = chain[i + 1];
        safeLog.info(
          `context skip mode=${args.mode} scope=${args.scope} model=${candidate.providerId}/${candidate.model} chars=${args.prompt.length} next=${next.providerId}/${next.model}`,
        );
        continue;
      }
      attempts += 1;
      lastModelLabel = candidate.model || candidate.providerId;
      args.onAttempt?.(randomMode ? RANDOM_MODEL_LABEL : lastModelLabel);
      const attemptStarted = Date.now();
      let errMsg = "";
      let errCode: string | null = null;
      let errAuth = false;
      let airlockRateLimited = false;
      let airlockCanTryAnotherModel = false;
      try {
        if (airlock && candidate.providerId === "pi" && !supportsAirlockPi(candidate)) {
          throw Object.assign(new Error("Pi models are not supported by Airlock text-only completion."), { code: "unsupported_provider" });
        }
        if (!airlock && !toolFree) {
          throw new Error("This feature requires tool-free completion.");
        }
        const outputSchema = args.mode === "deep-think"
          ? DEEP_THINK_OUTPUT_SCHEMA
          : args.mode === "steering-scan"
            ? STEERING_OUTPUT_SCHEMA
            : airlock
              ? NEXT_STEP_OUTPUT_SCHEMA
              : ENHANCE_OUTPUT_SCHEMA;
        const directSdkModelId = `${candidate.providerId}/${candidate.model}`;
        const airlockModelId = supportsAirlockPi(candidate)
          ? `airlock/pi:${candidate.model.replace("/", ":")}`
          : candidate.providerId === "codex"
            ? `airlock/${candidate.model}`
            : `airlock/${candidate.providerId}:${candidate.model}`;
        const reasoningEffort = nextStepReasoningEffort(
          candidate.reasoningLevel,
          candidate.providerId === "acp-antigravity" ||
            (candidate.providerId === "pi" && candidate.model.startsWith("venice-direct/")),
        );
        const timeoutMs = workerTimeoutMs(candidate.reasoningLevel ?? undefined);
        const completeWith = async (modelId: string) =>
          room.experimental_aiServices!.complete({
            model: modelId,
            prompt: args.prompt,
            outputSchema,
            reasoningEffort,
            timeoutMs,
          });
        let transportUsed = airlockUnavailable ? "sdk-direct" : "airlock";
        let rawObj: Record<string, unknown>;
        if (airlockUnavailable) {
          rawObj = await completeWith(directSdkModelId);
        } else {
          try {
            rawObj = await completeWith(airlockModelId);
          } catch (airlockErr) {
            const msg = airlockErr instanceof Error ? airlockErr.message : String(airlockErr);
            const looksMissingAirlock = !isOnDeviceEnhancerModel(candidate) && /returned no result/i.test(msg);
            if (!looksMissingAirlock || args.signal?.aborted || disposed) throw airlockErr;
            safeLog.info(`airlock route unavailable for ${airlockModelId} (${msg}); retrying via SDK model=${directSdkModelId}`);
            rawObj = await completeWith(directSdkModelId);
            airlockUnavailable = true;
            transportUsed = "sdk-direct";
          }
        }
        const result = {
          rawText: JSON.stringify(rawObj),
          resolvedLabel: candidate.model,
          actualProviderId: candidate.providerId,
          actualModelId: candidate.model,
          error: null,
          cancelled: false,
        };
        const { rawText, resolvedLabel, actualProviderId, actualModelId, error, cancelled } = result;
        if (cancelled || args.signal?.aborted || disposed) {
          return { cancelled: true };
        }
        if (isVerificationRequired(error || "") || isVerificationRequired(rawText)) {
          errAuth = true;
          throw new Error(`${candidate.providerId}: verification required. Complete account verification with this provider, or choose another provider/model below.`);
        }
        if (isQuotaStatus(rawText)) throw new Error(rawText.trim().slice(0, 400));
        if (error) throw new Error(error);
        const parsed = args.parse(rawText);
        if (parsed) {
          if (airlock) {
            safeLog.info(`run mode=next-step transport=${transportUsed} scope=${args.scope} provider=${candidate.providerId} model=${candidate.model} ms=${Date.now() - attemptStarted}`);
          }
          clearQuota(candidateKey);
          clearQuota(providerQuotaKey(candidate.providerId));
          recordModelHealthSuccess(candidate);
          return {
            cancelled: false,
            parsed,
            resolvedLabel,
            providerId: actualProviderId,
            modelId: actualModelId,
            usedFallback: !isPrimary || /\(fallback\)\s*$/i.test(resolvedLabel),
          };
        }
        if (airlock) {
          errCode = "invalid_response";
          errMsg = "Airlock returned an invalid Next Step suggestion.";
          airlockCanTryAnotherModel = true;
        } else if (toolFree && randomMode) {
          errCode = "invalid_response";
          const preview = rawText.trim().slice(0, 180);
          errMsg = preview
            ? `${args.emptyErrorLabel} returned unparseable output: ${preview}`
            : `${args.emptyErrorLabel} returned empty output`;
          airlockCanTryAnotherModel = true;
        } else {
          errCode = "invalid_response";
          const preview = rawText.trim().slice(0, 180);
          errMsg = preview
            ? `${args.emptyErrorLabel} returned unparseable output: ${preview}`
            : `${args.emptyErrorLabel} returned empty output`;
        }
      } catch (err) {
        if (args.signal?.aborted || disposed) {
          return { cancelled: true };
        }
        const detail = err instanceof Error ? err.message : String(err);
        const code = typeof err === "object" && err !== null && "code" in err ? err.code : null;
        errCode = typeof code === "string" ? code : null;
        if ((airlock || toolFree) && isVerificationRequired(detail)) {
          errAuth = true;
          errMsg = `${candidate.providerId}: verification required. Complete account verification with this provider, or choose another provider/model below.`;
          airlockCanTryAnotherModel = true;
        } else if (airlock || toolFree) {
          errMsg = airlock ? `Airlock completion failed: ${detail}` : detail;
          airlockRateLimited = code === "rate_limited";
          if (code === "auth_required") {
            errAuth = true;
            providersWithoutLogin.add(candidate.providerId);
          }
          airlockCanTryAnotherModel = toolFree && randomMode || airlockRateLimited || code === "invalid_response" || code === "unsupported_provider" ||
            (supportsAirlockPi(candidate) && code === "service_unavailable" && /missing the Cloudroom \/apple-fm patch/i.test(detail)) ||
            (randomMode && code === "auth_required") ||
            (code !== "auth_required" && code !== "service_unavailable" &&
              (isTokenOrQuotaLimitError(detail) || isModelUnavailableError(detail))) ||
            (toolFree && /verification required|restricted worker mode unavailable/i.test(detail));
          // Airlock reports provider-specific failures such as context-size
          // limits as service_unavailable. Next Step should try its configured
          // fallback instead of treating every upstream 5xx as a dead gateway.
          if (airlock) airlockCanTryAnotherModel = true;
        } else {
          errMsg = detail;
        }
      }

      lastError = errMsg;
      const contextLimited = isContextLimitError(errMsg);
      const quotaLimited = !contextLimited && (airlockRateLimited || ((!airlock || airlockCanTryAnotherModel) && isTokenOrQuotaLimitError(errMsg)));
      const authFailed = errAuth || errCode === "auth_required" || isVerificationRequired(errMsg) ||
        /verification required.*choose another provider/i.test(errMsg);
      const modelUnavailable = isModelUnavailableError(errMsg) || errCode === "unsupported_provider";
      const schemaFailed = errCode === "invalid_response" || /validation failed|unparseable output/i.test(errMsg);
      const errorKind: ModelHealthErrorKind = quotaLimited
        ? "quota"
        : contextLimited
          ? "context"
          : authFailed
            ? "auth"
            : modelUnavailable
              ? "unavailable"
              : schemaFailed
                ? "schema"
                : "transient";
      if (quotaLimited) {
        const until = Date.now() + quotaCooldownMs(errMsg);
        saveQuota(candidateKey, until);
      } else if (!contextLimited && !authFailed && (randomMode || chain.length > 1)) {
        saveTransientCooldown(candidateKey);
      }
      recordModelHealthFailure(candidate, errMsg, errorKind);
      const hasNext = i + 1 < chain.length;
      safeLog.info(
        `model attempt mode=${args.mode} scope=${args.scope} model=${candidate.providerId}/${candidate.model} ms=${Date.now() - attemptStarted} quota=${quotaLimited} kind=${errorKind}`,
      );
      // Verification blocks the provider account just as quota blocks a model.
      const shouldAdvance =
        hasNext &&
        (airlock || toolFree ? airlockCanTryAnotherModel : randomMode || i > 0 ||
          isTokenOrQuotaLimitError(errMsg) ||
          isModelUnavailableError(errMsg) ||
          /verification required|restricted worker mode unavailable/i.test(errMsg));
      if (!shouldAdvance) {
        break;
      }
      const next = chain[i + 1];
      safeLog.warn(
        `fallback advance mode=${args.mode} scope=${args.scope} from=${candidate.providerId}/${candidate.model} to=${next.providerId}/${next.model} reason=${errMsg.slice(0, 160)}`,
      );
    }

    const cooldownMessage = Number.isFinite(earliestCooldown)
      ? `Models on cooldown may become available at ${new Date(earliestCooldown).toISOString()}.`
      : "";
    if (args.localOnly) throw new Error(`Local-only Enhance failed.${lastError || cooldownMessage ? ` ${lastError || cooldownMessage}` : ""}`);
    if (randomMode) {
      const detail = lastError ? `Last error (${lastModelLabel}): ${lastError}` : cooldownMessage || "Check the fallback models and retry.";
      throw new Error(`Random couldn’t run a model from its fallback list. ${detail}`);
    }
    if (chain.length > 1 && lastError) {
      const label = attempts === chain.length ? "All configured models failed" : "Model chain failed";
      throw new Error(`${label} (${attempts} tried; last ${lastModelLabel}): ${lastError}`);
    }
    throw new Error(lastError || cooldownMessage || `${args.emptyErrorLabel} failed`);
  }

  async function generateNextStep(
    threadId: string,
    turnKey: string,
    thread: unknown,
    messages: Array<{ role: "user" | "assistant"; text: string }>,
    retryPrimary = false,
  ): Promise<NextStepSuggestion | null> {
    const inflightKey = `${threadId}:${turnKey}`;
    const existing = inFlightSuggestions.get(inflightKey);
    if (existing && !existing.controller.signal.aborted) return existing.promise;

    const controller = new AbortController();
    let jobEntry: InFlightSuggestionJob | null = null;
    const promise = (async (): Promise<NextStepSuggestion | null> => {
      lastSuggestionErrors.delete(inflightKey);
      try {
        const [cfg, modelCfg, fallbackModels] = await Promise.all([
          getResolvedConfig(),
          getThreadNextStepModel(threadId),
          getFallbackModels("nextStep"),
        ]);
        if (controller.signal.aborted || disposed) return null;
        if (!(await getThreadNextStepSettings(threadId)).enabled) return null;
        const steering = resolveCustomSteering(cfg.customSteering);
        const promptHash = nextStepPromptHash(cfg);
        const [openingRequests, expanded] = await Promise.all([
          readOpeningRequests(threadId),
          readThreadContextForNextStep(threadId, "40").catch(() => undefined),
        ]);
        if (controller.signal.aborted || disposed) return null;
        if (expanded === null || (expanded && (!expanded.eligible || expanded.turnKey !== turnKey))) {
          room.realtime.publish(UPDATED_TOPIC, { threadId, turnKey, status: "stale" });
          return null;
        }
        const title = (thread as ThreadRecordLike).title?.trim() || "";
        const requestPrompt = buildNextStepPrompt(
          thread,
          expanded?.eligible ? expanded.messages : messages,
          steering,
          resolveNextStepInstructions(cfg),
          openingRequests,
          getCachedThreadBrief(threadId, title)?.origin,
        );
        const outcome = await runWorkerWithFallback({
          mode: "next-step",
          scope: threadId,
          projectId: (thread as ThreadRecordLike)?.projectId ?? null,
          prompt: requestPrompt,
          primaryModel: modelCfg,
          fallbackModels,
          retryPrimary,
          signal: controller.signal,
          emptyErrorLabel: "Advisor",
          parse: (rawText) => parseAdvisorJson(rawText),
          onAttempt: (modelLabel) => {
            activeAttemptLabel.set(inflightKey, modelLabel);
            if (!disposed) {
              room.realtime.publish(UPDATED_TOPIC, { threadId, turnKey, status: "generating", modelLabel });
            }
          },
        });
        if (outcome.cancelled || controller.signal.aborted || disposed) {
          return null;
        }
        const { parsed, resolvedLabel, providerId, modelId, usedFallback } = outcome;

        const item: NextStepSuggestion = {
          threadId,
          turnKey,
          prompt: parsed.prompt,
          rationale: parsed.rationale,
          inferredGoal: parsed.inferredGoal,
          done: parsed.done,
          modelLabel: resolvedLabel,
          ...(isRandomModel(modelCfg) ? { randomModel: true } : {}),
          dismissed: false,
          updatedAt: Date.now(),
        };
        if (!disposed && !controller.signal.aborted) {
          recordModelUsage({
            feature: "next-step",
            mode: "next-step",
            providerId,
            modelId,
            modelLabel: resolvedLabel,
            usedFallback,
            threadId,
          });
          saveCachedSuggestion(item, promptHash, requestPrompt);
          setActiveSuggestedText(threadId, turnKey, item.prompt);
          const turnSeq = Number(turnKey.split(":").at(-1) || 0) || 0;
          saveCachedThreadBrief(threadId, turnSeq, title, parsed.tldrOrigin || "", parsed.tldrNow || "");
          room.realtime.publish(UPDATED_TOPIC, { threadId, turnKey, status: "ready" });
        }
        return item;
      } catch (err) {
        if (controller.signal.aborted || disposed) {
          return null;
        }
        const msg = err instanceof Error ? err.message : String(err);
        safeLog.warn(`next-step failed for ${threadId}: ${msg}`);
        lastSuggestionErrors.set(inflightKey, msg);
        if (!disposed) {
          room.realtime.publish(UPDATED_TOPIC, { threadId, turnKey, status: "error", error: msg });
        }
        return null;
      } finally {
        if (inFlightSuggestions.get(inflightKey) === jobEntry) {
          activeAttemptLabel.delete(inflightKey);
          inFlightSuggestions.delete(inflightKey);
        }
      }
    })();

    jobEntry = { threadId, turnKey, promise, controller };
    inFlightSuggestions.set(inflightKey, jobEntry);
    return promise;
  }

  async function enhanceDraft(
    draft: string,
    threadId: string | null | undefined,
    force: boolean,
    variant: EnhancerVariant = "full",
    requestId?: string,
    selectedProjectId?: string | null,
    parentThreadId?: string,
  ): Promise<EnhanceDraftResult> {
    const subId = requestId ?? `anon:${++anonEnhanceCounter}`;
    if (requestId && earlyCancelledRequests.delete(requestId)) {
      return { status: "cancelled", enhanced: "", summary: "", modelLabel: "", error: null };
    }

    let subCancelled = false;
    if (threadId) activeEnhanceThreads.set(subId, threadId);
    if (parentThreadId) activeEnhanceParents.set(subId, parentThreadId);
    const preCancel = new AbortController();
    activeEnhanceRequests.set(subId, () => {
      subCancelled = true;
      preCancel.abort();
      return true;
    });

    try {
      const [cfg, { model: modelCfg, localOnly }, fallbackModels] = await Promise.all([
        getResolvedConfig(),
        threadId ? getThreadEnhancerModel(threadId, parentThreadId) : getModel("enhancer").then((model) => ({ model, localOnly: false })),
        getFallbackModels("enhancer"),
      ]);
      const randomModel = isRandomModel(modelCfg);
      const requestedLabel = randomModel ? RANDOM_MODEL_LABEL : modelCfg.model || modelCfg.providerId;

      if (subCancelled || preCancel.signal.aborted) {
        return { status: "cancelled", enhanced: "", summary: "", modelLabel: requestedLabel, error: null };
      }

      if (!cfg.enhancerEnabled) {
        return { status: "disabled", enhanced: "", summary: "", modelLabel: requestedLabel, error: null };
      }

      const trimmed = draft.trim();
      if (!trimmed) {
        return { status: "unchanged", enhanced: "", summary: "", modelLabel: requestedLabel, error: null };
      }

      const { contextBlock, contextSignature } = await readOptionalContextForEnhancer(threadId);
      if (subCancelled || preCancel.signal.aborted) {
        return { status: "cancelled", enhanced: "", summary: "", modelLabel: requestedLabel, error: null };
      }

      const instructions = resolveEnhancerInstructions(cfg as Record<string, unknown>, variant);
      const threadDetails = threadId ? await room.sdk.threads.get({ threadId }).catch(() => null) : null;
      if (preCancel.signal.aborted) {
        return { status: "cancelled", enhanced: "", summary: "", modelLabel: requestedLabel, error: null };
      }
      const projectId = threadId ? unwrapThread(threadDetails)?.projectId ?? null : selectedProjectId ?? null;
      const draftHash = hashDraftText(trimmed);
      const enhanceConfigHash = createHash("sha256")
        .update(
          JSON.stringify({
            providerId: modelCfg.providerId,
            model: modelCfg.model,
            reasoningLevel: modelCfg.reasoningLevel ?? null,
            serviceTier: modelCfg.serviceTier ?? null,
            localOnly,
            fallbacks: fallbackModels.map((item) => modelSelectionKey(item)),
            customSteering: resolveCustomSteering(cfg.customSteering),
            fullInstructions: resolveEnhancerInstructions(cfg, "full"),
            quickInstructions: resolveEnhancerInstructions(cfg, "quick"),
          }),
        )
        .digest("hex")
        .slice(0, 16);
      const cacheKey = createHash("sha256")
        .update(
          JSON.stringify({
            variant,
            instructions,
            projectId,
            draft: trimmed,
            contextSignature,
            providerId: modelCfg.providerId,
            model: modelCfg.model,
            reasoningLevel: modelCfg.reasoningLevel ?? null,
            serviceTier: modelCfg.serviceTier ?? null,
            localOnly,
            fallbacks: fallbackModels.map((item) => modelSelectionKey(item)),
            customSteering: resolveCustomSteering(cfg.customSteering),
          }),
        )
        .digest("hex");

      if (!force) {
        const hit = enhanceCache.get(cacheKey);
        if (hit) {
          const hitResult: EnhanceDraftResult = {
            status: hit.changed ? "ready" : "unchanged",
            enhanced: hit.enhanced,
            summary: hit.summary,
            modelLabel: hit.modelLabel,
            ...(randomModel ? { randomModel } : {}),
            usedFallback: hit.usedFallback,
            ...(hit.usageEventId !== undefined ? { usageEventId: hit.usageEventId } : {}),
            error: null,
          };
          setThreadEnhanceRecord(threadId, {
            draftHash,
            configHash: enhanceConfigHash,
            variant,
            status: hit.changed ? "ready" : "unchanged",
            result: hitResult,
            modelLabel: hit.modelLabel,
            updatedAt: Date.now(),
          });
          return hitResult;
        }
      }

      const existing = inFlightEnhancements.get(cacheKey);
      if (existing && !existing.controller.signal.aborted) {
        existing.subscribers.add(subId);
        let resolveSubCancel: ((res: EnhanceDraftResult) => void) | null = null;
        const subCancelPromise = new Promise<EnhanceDraftResult>((resolve) => {
          resolveSubCancel = resolve;
        });
        activeEnhanceRequests.set(subId, () => {
          subCancelled = true;
          existing.subscribers.delete(subId);
          if (existing.subscribers.size === 0) {
            existing.controller.abort();
          }
          resolveSubCancel?.({
            status: "cancelled",
            enhanced: "",
            summary: "",
            modelLabel: requestedLabel,
            error: null,
          });
          return true;
        });
        try {
          const res = await Promise.race([existing.promise, subCancelPromise]);
          if (subCancelled) {
            return { status: "cancelled", enhanced: "", summary: "", modelLabel: requestedLabel, error: null };
          }
          return res;
        } finally {
          existing.subscribers.delete(subId);
        }
      }

      const controller = new AbortController();
      const subscribers = new Set<string>([subId]);
      let resolveSubCancel: ((res: EnhanceDraftResult) => void) | null = null;
      const subCancelPromise = new Promise<EnhanceDraftResult>((resolve) => {
        resolveSubCancel = resolve;
      });
      activeEnhanceRequests.set(subId, () => {
        subCancelled = true;
        subscribers.delete(subId);
        if (subscribers.size === 0) {
          controller.abort();
        }
        resolveSubCancel?.({
          status: "cancelled",
          enhanced: "",
          summary: "",
          modelLabel: requestedLabel,
          error: null,
        });
        return true;
      });

      let entry: InFlightEnhanceJob | null = null;
      const jobId = `${subId}:${++anonEnhanceCounter}`;
      if (threadId) {
        setThreadEnhanceRecord(threadId, {
          draftHash,
          configHash: enhanceConfigHash,
          variant,
          status: "generating",
          jobKey: cacheKey,
          jobId,
          result: null,
          modelLabel: runnableModelLabel(modelCfg, fallbackModels),
          updatedAt: Date.now(),
        });
        if (!disposed) {
          room.realtime.publish(ENHANCE_UPDATED_TOPIC, {
            threadId,
            draftHash,
            status: "generating",
            modelLabel: runnableModelLabel(modelCfg, fallbackModels),
          });
        }
      }
      const jobPromise = (async (): Promise<EnhanceDraftResult> => {
        try {
          const outcome = await runWorkerWithFallback({
            mode: variant === "quick" ? "enhancer-quick" : "enhancer-full",
            scope: threadId ?? "new-thread",
            projectId,
            onAttempt: (modelLabel) => {
              if (!threadId || disposed) return;
              const current = threadEnhanceStates.get(threadId);
              if (current) setThreadEnhanceRecord(threadId, { ...current, modelLabel, updatedAt: Date.now() });
              room.realtime.publish(ENHANCE_UPDATED_TOPIC, { threadId, draftHash, status: "generating", modelLabel });
            },
            prompt: buildEnhancerPrompt(
              trimmed,
              contextBlock,
              resolveCustomSteering(cfg.customSteering),
              instructions,
            ),
            primaryModel: modelCfg,
            fallbackModels,
            localOnly,
            signal: controller.signal,
            emptyErrorLabel: "Enhancer",
            parse: (rawText) =>
              parseEnhancerJson(rawText, {
                allowPlainFallback: variant !== "quick",
              }),
          });
          if (outcome.cancelled || controller.signal.aborted) {
            if (threadId && threadEnhanceStates.get(threadId)?.jobId === jobId) {
              setThreadEnhanceRecord(threadId, null);
              if (!disposed) {
                room.realtime.publish(ENHANCE_UPDATED_TOPIC, { threadId, draftHash, status: "cancelled" });
              }
            }
            return { status: "cancelled", enhanced: "", summary: "", modelLabel: requestedLabel, error: null };
          }
          const { parsed, resolvedLabel, providerId, modelId, usedFallback } = outcome;
          const actuallyChanged =
            parsed.changed &&
            Boolean(parsed.enhanced) &&
            normalizeForCompare(parsed.enhanced) !== normalizeForCompare(trimmed);

          let usageEventId: number | undefined;
          if (!disposed && !controller.signal.aborted) {
            usageEventId = recordModelUsage({
              feature: "enhancer",
              mode: variant === "quick" ? "enhancer-quick" : "enhancer-full",
              providerId,
              modelId,
              modelLabel: resolvedLabel,
              usedFallback,
              threadId,
              offeredRewrite: actuallyChanged,
            });
          }

          if (actuallyChanged && usageEventId !== undefined) {
            enhanceRewrites.set(usageEventId, parsed.enhanced);
            if (enhanceRewrites.size > 1000) enhanceRewrites.delete(enhanceRewrites.keys().next().value!);
          }
          const cached: CachedEnhancement = {
            enhanced: actuallyChanged ? parsed.enhanced : trimmed,
            summary: parsed.summary,
            changed: actuallyChanged,
            modelLabel: resolvedLabel,
            usedFallback,
            usageEventId: actuallyChanged ? usageEventId : undefined,
            updatedAt: Date.now(),
          };
          setEnhanceCache(cacheKey, cached);

          const finalResult: EnhanceDraftResult = {
            status: actuallyChanged ? "ready" : "unchanged",
            enhanced: cached.enhanced,
            summary: cached.summary,
            modelLabel: resolvedLabel,
            ...(randomModel ? { randomModel } : {}),
            usedFallback,
            ...(cached.usageEventId !== undefined ? { usageEventId: cached.usageEventId } : {}),
            error: null,
          };
          if (threadId && threadEnhanceStates.get(threadId)?.jobId === jobId) {
            setThreadEnhanceRecord(threadId, {
              draftHash,
              configHash: enhanceConfigHash,
              variant,
              status: actuallyChanged ? "ready" : "unchanged",
              result: finalResult,
              modelLabel: resolvedLabel,
              updatedAt: Date.now(),
            });
            if (!disposed) {
              room.realtime.publish(ENHANCE_UPDATED_TOPIC, {
                threadId,
                draftHash,
                status: finalResult.status,
              });
            }
          }
          return finalResult;
        } catch (err) {
          if (controller.signal.aborted) {
            if (threadId && threadEnhanceStates.get(threadId)?.jobId === jobId) {
              setThreadEnhanceRecord(threadId, null);
            }
            return { status: "cancelled", enhanced: "", summary: "", modelLabel: requestedLabel, error: null };
          }
          const msg = err instanceof Error ? err.message : String(err);
          safeLog.warn(`enhancer failed: ${msg}`);
          const errorResult: EnhanceDraftResult = {
            status: "error",
            enhanced: "",
            summary: "",
            modelLabel: requestedLabel,
            error: msg,
          };
          if (threadId && threadEnhanceStates.get(threadId)?.jobId === jobId) {
            setThreadEnhanceRecord(threadId, {
              draftHash,
              configHash: enhanceConfigHash,
              variant,
              status: "error",
              result: errorResult,
              modelLabel: requestedLabel,
              updatedAt: Date.now(),
            });
            if (!disposed) {
              room.realtime.publish(ENHANCE_UPDATED_TOPIC, { threadId, draftHash, status: "error" });
            }
          }
          return errorResult;
        } finally {
          if (inFlightEnhancements.get(cacheKey) === entry) {
            inFlightEnhancements.delete(cacheKey);
          }
        }
      })();

      entry = {
        controller,
        subscribers,
        promise: jobPromise,
      };

      inFlightEnhancements.set(cacheKey, entry);
      try {
        const res = await Promise.race([entry.promise, subCancelPromise]);
        if (subCancelled) {
          return { status: "cancelled", enhanced: "", summary: "", modelLabel: requestedLabel, error: null };
        }
        return res;
      } finally {
        entry.subscribers.delete(subId);
      }
    } finally {
      activeEnhanceRequests.delete(subId);
      activeEnhanceThreads.delete(subId);
      activeEnhanceParents.delete(subId);
    }
  }

  async function loadDeepThinkInputs(threadId: string) {
    const details = await room.sdk.threads.get({ threadId });
    const thread = unwrapThread(details);
    if (!thread) throw new Error("Thread not found.");
    const projectId = thread.projectId ?? null;
    const [outline, timeline] = await Promise.all([
      room.sdk.threads.conversationOutline({ threadId }),
      room.sdk.threads.timeline({ threadId, segmentLimit: "40" }),
    ]);
    const rows = timeline.rows
      .filter((row) => row.kind === "conversation")
      .filter(
        (row) =>
          (row.role === "user" || row.role === "assistant") &&
          typeof row.text === "string" &&
          row.text.trim().length > 0,
      );
    const fullText = new Map(rows.map((row) => [row.id, row.text]));
    // The outline follows the conversation, including edits and context clears.
    // Its IDs match timeline rows, which carry the full text of recent corrections.
    const userPrompts = outline.items
      .filter((row) => row.role === "user")
      .map((row) => ({ id: row.id, text: (fullText.get(row.id) || row.preview).trim() }))
      .filter((row) => row.text);
    const recent = outline.items.slice(-20).map((row) => {
      const text = fullText.get(row.id) || row.preview;
      return `${row.role.toUpperCase()}: ${clipHeadTail(text, 900, 0.6)}`;
    });
    const title = typeof thread.title === "string" ? thread.title : "";
    const purpose = thread.purpose && typeof thread.purpose.text === "string" ? thread.purpose.text : "";
    const context = [
      title ? `Thread title: ${title}` : "",
      purpose ? `Thread status: ${purpose}` : "",
      recent.join("\n"),
    ].filter(Boolean).join("\n");
    const lastRow = rows.at(-1);
    const turnKey = lastRow
      ? `${lastRow.id || "msg"}:${lastRow.sourceSeqEnd || timeline?.maxSeq || rows.length}`
      : `deep:${timeline?.maxSeq ?? userPrompts.length}`;
    return { projectId, userPrompts, context, turnKey };
  }

  function startDeepThink(threadId: string): DeepThinkStatus {
    const existing = deepThinkJobs.get(threadId);
    if (existing && !existing.controller.signal.aborted && existing.status.status === "running") {
      return existing.status;
    }
    const controller = new AbortController();
    const status = idleDeepThink();
    status.status = "running";
    status.stage = DEEP_THINK_STAGES[0];
    status.stageIndex = 1;
    deepThinkJobs.set(threadId, { controller, status });
    publishDeepThink(threadId, status);

    void (async () => {
      try {
        const [cfg, modelCfg, fallbackModels] = await Promise.all([
          getResolvedConfig(),
          getThreadNextStepModel(threadId),
          getFallbackModels("nextStep"),
        ]);
        if (!(await getThreadNextStepSettings(threadId)).enabled) {
          publishDeepThink(threadId, idleDeepThink(), controller);
          return;
        }
        const randomModel = isRandomModel(modelCfg);
        const sampled = randomModel ? buildCandidateModelChain(modelCfg, fallbackModels) : [];
        const loaded = await loadDeepThinkInputs(threadId);
        if (controller.signal.aborted || disposed) return;
        const usedModels = new Set<string>();
        const usedProviders = new Set<string>();
        const usedModelIds = new Set<string>();
        let anyFallback = false;
        const chain = await runDeepThinkChain({
          userPrompts: loaded.userPrompts,
          context: loaded.context,
          steering: resolveCustomSteering(cfg.customSteering),
          signal: controller.signal,
          onStage: (index, name) => {
            publishDeepThink(threadId, {
              ...idleDeepThink(),
              status: "running",
              stage: name,
              stageIndex: index,
            }, controller);
          },
          ask: async (prompt) => {
            const outcome = await runWorkerWithFallback({
              mode: "deep-think",
              scope: threadId,
              projectId: loaded.projectId,
              prompt,
              primaryModel: sampled[0] ?? modelCfg,
              fallbackModels: randomModel ? sampled.slice(1) : fallbackModels,
              signal: controller.signal,
              emptyErrorLabel: "Deep Think",
              parse: (rawText) => rawText.trim() || null,
            });
            if (outcome.cancelled) throw new Error("cancelled");
            usedModels.add(normalizeStatsModelLabel(outcome.resolvedLabel));
            usedProviders.add(outcome.providerId);
            usedModelIds.add(outcome.modelId);
            if (outcome.usedFallback) anyFallback = true;
            return outcome.parsed;
          },
        });
        if (controller.signal.aborted || disposed) return;
        const review = chain.wordingReview;
        safeLog.info(
          `deep-think wording thread=${threadId} outcome=${review.outcome} additions=${review.additions} falseReject=${review.falseReject} uncitedReject=${review.uncitedReject} missedDrift=${review.missedDrift}`,
        );
        const deepModelLabel = [...usedModels].join(" + ") || modelCfg.model || modelCfg.providerId;
        recordModelUsage({
          feature: "next-step",
          mode: "deep-think",
          providerId: usedProviders.size === 1 ? [...usedProviders][0] : modelCfg.providerId,
          modelId: usedModelIds.size === 1 ? [...usedModelIds][0] : deepModelLabel,
          modelLabel: deepModelLabel,
          usedFallback: anyFallback,
          threadId,
        });
        const suggestion: NextStepSuggestion = {
          threadId,
          turnKey: loaded.turnKey,
          prompt: chain.final.prompt,
          rationale: cleanRationale(chain.final.rationale),
          inferredGoal: cleanInferredGoal(chain.goal.currentObjective),
          done: chain.final.done,
          needsClarification: chain.final.needsClarification,
          source: "deep-think",
          modelLabel: deepModelLabel,
          ...(randomModel ? { randomModel } : {}),
          dismissed: false,
          updatedAt: Date.now(),
        };
        publishDeepThink(threadId, {
          status: "ready",
          stage: DEEP_THINK_STAGES[4],
          stageIndex: 5,
          stageCount: DEEP_THINK_STAGE_COUNT,
          suggestion,
          evidence: chain.final.evidence,
          error: null,
        }, controller);
        setActiveSuggestedText(threadId, suggestion.turnKey, suggestion.prompt);
      } catch (err) {
        if (controller.signal.aborted || disposed) {
          publishDeepThink(threadId, {
            ...idleDeepThink(),
            status: "cancelled",
            error: null,
          }, controller);
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === "cancelled") {
          publishDeepThink(threadId, { ...idleDeepThink(), status: "cancelled" }, controller);
          return;
        }
        safeLog.warn(`deep-think failed for ${threadId}: ${msg}`);
        publishDeepThink(threadId, {
          ...idleDeepThink(),
          status: "error",
          error: msg,
        }, controller);
      }
    })();

    return deepThinkJobs.get(threadId)?.status ?? status;
  }

  room.rpc.register(rpcContract, {
    async get_thread_enhancer_model({ threadId, parentThreadId }) {
      return getThreadEnhancerModel(threadId, parentThreadId);
    },
    async set_thread_enhancer_model({ threadId, model, localOnly, parentThreadId }) {
      if (model === undefined && localOnly === undefined) return getThreadEnhancerModel(threadId, parentThreadId);
      const normalized = model ? normalizeModelSelection(model) : null;
      const modelJson = model === undefined ? null : JSON.stringify(normalized);
      const localOnlyValue = localOnly === undefined ? null : Number(localOnly);
      saveThreadEnhancerSettings.run(threadId, modelJson, localOnlyValue, localOnlyValue, localOnlyValue, localOnlyValue);
      for (const [requestId, activeThreadId] of activeEnhanceThreads) {
        if (activeThreadId === threadId || activeEnhanceParents.get(requestId) === threadId) cancelEnhanceRequest(requestId);
      }
      setThreadEnhanceRecord(threadId, null);
      if (normalized) {
        clearQuota(quotaKey(normalized));
        clearQuota(providerQuotaKey(normalized.providerId));
      }
      const prefs = await getThreadEnhancerModel(threadId, parentThreadId);
      room.realtime.publish("thread-enhancer-model-updated", prefs);
      return prefs;
    },
    async get_thread_next_step_settings({ threadId }) {
      return getThreadNextStepSettings(threadId);
    },

    async set_thread_next_step_settings({ threadId, enabled, briefEnabled, model }) {
      // Apply partial changes in SQL so simultaneous model/toggle saves preserve each other.
      db.prepare("INSERT OR IGNORE INTO next_step_thread_settings (thread_id) VALUES (?)").run(threadId);
      if (enabled !== undefined) {
        db.prepare("UPDATE next_step_thread_settings SET enabled = ? WHERE thread_id = ?")
          .run(enabled === null ? null : Number(enabled), threadId);
      }
      if (briefEnabled !== undefined) {
        db.prepare("UPDATE next_step_thread_settings SET brief_enabled = ? WHERE thread_id = ?")
          .run(briefEnabled === null ? null : Number(briefEnabled), threadId);
      }
      if (model !== undefined) {
        const normalized = model ? normalizeModelSelection(model) : null;
        db.prepare("UPDATE next_step_thread_settings SET model_json = ? WHERE thread_id = ?")
          .run(normalized ? JSON.stringify(normalized) : null, threadId);
      }
      if (enabled !== undefined) invalidateThreadNextStep(threadId);
      const prefs = await getThreadNextStepSettings(threadId);
      if ((enabled !== undefined || model !== undefined) && prefs.enabled) {
        clearQuota(quotaKey(prefs.model));
        clearQuota(providerQuotaKey(prefs.model.providerId));
        if (enabled !== undefined) scheduleNextStep(threadId);
      }
      room.realtime.publish("thread-next-step-settings-updated", prefs);
      return prefs;
    },
    async get_next_step_model() {
      return getModel("nextStep");
    },

    async set_next_step_model(next) {
      return setModel("nextStep", next);
    },

    async get_next_step_fallbacks() {
      return getFallbackModels("nextStep");
    },

    async set_next_step_fallbacks(next) {
      return setFallbackModels("nextStep", next);
    },

    async get_enhancer_model() {
      return getModel("enhancer");
    },

    async set_enhancer_model(next) {
      return setModel("enhancer", next);
    },

    async get_enhancer_fallbacks() {
      return getFallbackModels("enhancer");
    },

    async set_enhancer_fallbacks(next) {
      return setFallbackModels("enhancer", next);
    },

    async suggest_steering() {
      const listed = await room.sdk.threads.list({ archived: false, limit: 24, includeHidden: false });
      const threads = (Array.isArray(listed) ? listed : []).filter((thread) => {
        if (!thread || thread.visibility === "hidden") return false;
        if (thread.originPluginId === room.pluginId) return false;
        return typeof thread.title === "string" && thread.title.trim().length > 0;
      });
      const projectId = threads.find((thread) => typeof thread.projectId === "string" && thread.projectId)?.projectId ?? null;
      if (!projectId) throw new Error("No project was available to draft a steering note.");

      const sampledThreads = threads.slice(0, 10);
      const timelineResults = await Promise.allSettled(
        sampledThreads.map((thread) => room.sdk.threads.timeline({ threadId: thread.id, segmentLimit: "16" })),
      );
      const samples: ScannedThreadSample[] = [];
      const seenMessages = new Set<string>();
      let totalCollected = 0;

      for (let i = 0; i < sampledThreads.length && totalCollected < 24; i += 1) {
        const res = timelineResults[i];
        if (!res || res.status !== "fulfilled") continue;
        const rows: TimelineRow[] = Array.isArray(res.value?.rows) ? res.value.rows : [];
        const userMsgs: string[] = [];
        const recentUserRows = rows
          .filter((r) => r.kind === "conversation" && r.role === "user" && typeof r.text === "string")
          .slice(-6);
        for (const r of recentUserRows) {
          if (totalCollected >= 24 || userMsgs.length >= 3) break;
          const cleaned = cleanScannedUserMessage(r.text!);
          if (!cleaned) continue;
          const dedupeKey = cleaned.toLowerCase();
          if (seenMessages.has(dedupeKey)) continue;
          seenMessages.add(dedupeKey);
          userMsgs.push(cleaned);
          totalCollected += 1;
        }
        if (userMsgs.length > 0) {
          samples.push({
            title: String(sampledThreads[i].title).trim(),
            messages: userMsgs,
          });
        }
      }

      const threadTitles = threads.slice(0, 12).map((thread) => String(thread.title).trim());
      const prompt = buildSteeringScanPrompt({ threadTitles, samples });
      const [modelCfg, fallbackModels] = await Promise.all([
        getModel("enhancer"),
        getFallbackModels("enhancer"),
      ]);
      const outcome = await runWorkerWithFallback({
        mode: "steering-scan",
        scope: "steering-scan",
        projectId,
        prompt,
        primaryModel: modelCfg,
        fallbackModels,
        emptyErrorLabel: "Steering scan",
        parse: (rawText) => {
          try {
            const parsed = JSON.parse(rawText) as { suggestion?: unknown };
            if (typeof parsed?.suggestion === "string") return sanitizeSteeringScanOutput(parsed.suggestion);
          } catch {
            // Plain text is only accepted when a provider returns it directly.
          }
          return sanitizeSteeringScanOutput(rawText);
        },
      });
      if (outcome.cancelled) throw new Error("Steering scan was cancelled");
      return { suggestion: outcome.parsed };
    },

    async get_custom_steering() {
      const cfg = await getResolvedConfig();
      return { text: resolveCustomSteering(cfg.customSteering) };
    },

    async set_custom_steering({ text, overwrite }) {
      const cfg = await getResolvedConfig();
      const current = resolveCustomSteering(cfg.customSteering);
      text = resolveCustomSteering(text);
      if (current && current !== text && !overwrite) {
        return { status: "needs-confirm" as const, current };
      }
      await room.storage.kv.set(STEERING_KV_KEY, text);
      if (current !== text) {
        invalidateForInstructionChange(
          { nextStep: true, enhancer: true },
          { ...cfg, customSteering: text },
        );
      }
      if (!disposed) room.realtime.publish(STEERING_UPDATED_TOPIC, { text });
      return { status: "saved" as const, current: text };
    },

    async get_advanced_prompts() {
      const cfg = await getResolvedConfig();
      return {
        nextStepPrompt: normalizeNextStepOverride(cfg.nextStepPrompt),
        enhancerFullPrompt: normalizeEnhancerOverride(cfg.enhancerFullPrompt, DEFAULT_ENHANCER_FULL_PROMPT),
        enhancerQuickPrompt: normalizeEnhancerOverride(cfg.enhancerQuickPrompt, DEFAULT_ENHANCER_QUICK_PROMPT),
        defaults: {
          nextStepPrompt: DEFAULT_NEXT_STEP_PROMPT,
          enhancerFullPrompt: DEFAULT_ENHANCER_FULL_PROMPT,
          enhancerQuickPrompt: DEFAULT_ENHANCER_QUICK_PROMPT,
        },
      };
    },

    async set_advanced_prompts(input) {
      const cfg = await getResolvedConfig();
      const prevNext = resolveNextStepInstructions(cfg);
      const prevFull = resolveEnhancerInstructions(cfg, "full");
      const prevQuick = resolveEnhancerInstructions(cfg, "quick");

      const nextStepPrompt =
        input.nextStepPrompt !== undefined
          ? normalizeNextStepOverride(input.nextStepPrompt)
          : normalizeNextStepOverride(cfg.nextStepPrompt);
      const enhancerFullPrompt =
        input.enhancerFullPrompt !== undefined
          ? normalizeEnhancerOverride(input.enhancerFullPrompt, DEFAULT_ENHANCER_FULL_PROMPT)
          : normalizeEnhancerOverride(cfg.enhancerFullPrompt, DEFAULT_ENHANCER_FULL_PROMPT);
      const enhancerQuickPrompt =
        input.enhancerQuickPrompt !== undefined
          ? normalizeEnhancerOverride(input.enhancerQuickPrompt, DEFAULT_ENHANCER_QUICK_PROMPT)
          : normalizeEnhancerOverride(cfg.enhancerQuickPrompt, DEFAULT_ENHANCER_QUICK_PROMPT);

      const saved: AdvancedPromptOverrides = {
        nextStepPrompt,
        enhancerFullPrompt,
        enhancerQuickPrompt,
      };
      await room.storage.kv.set(ADVANCED_PROMPTS_KV_KEY, saved);

      const nextCfg = { ...cfg, ...saved };
      const nextStepChanged = resolveNextStepInstructions(nextCfg) !== prevNext;
      const enhancerChanged =
        resolveEnhancerInstructions(nextCfg, "full") !== prevFull ||
        resolveEnhancerInstructions(nextCfg, "quick") !== prevQuick;
      if (nextStepChanged || enhancerChanged) {
        invalidateForInstructionChange(
          { nextStep: nextStepChanged, enhancer: enhancerChanged },
          nextCfg,
        );
      }
      if (!disposed) room.realtime.publish(ADVANCED_PROMPTS_UPDATED_TOPIC, saved);
      return saved;
    },

    async get_thread_brief({ threadId }) {
      const [details, timeline, opening] = await Promise.all([
        room.sdk.threads.get({ threadId }),
        room.sdk.threads.timeline({ threadId, segmentLimit: "4" }),
        readOpeningRequests(threadId),
      ]);
      const thread = unwrapThread(details);
      if (!thread) throw new Error("Thread unavailable");
      const cachedBrief = getCachedThreadBrief(threadId, thread.title?.trim() || "");
      return {
        threadId,
        ...buildThreadBrief(thread, timeline.rows, timeline.pendingTodos?.items ?? [], opening, cachedBrief),
      };
    },

    async get_suggestion({ threadId, generate = false, force = false, restore }): Promise<NextStepStatusResponse> {
      const [cfg, modelCfg, fallbackModels] = await Promise.all([
        getResolvedConfig(),
        getThreadNextStepModel(threadId),
        getFallbackModels("nextStep"),
      ]);
      const modelLabel = isRandomModel(modelCfg) ? RANDOM_MODEL_LABEL : modelCfg.model || modelCfg.providerId;
      const autoSuggest = Boolean(cfg.nextStepAuto);
      const promptHash = nextStepPromptHash(cfg);

      if (!(await getThreadNextStepSettings(threadId)).enabled) {
        return { status: "disabled", suggestion: null, error: null, modelLabel, autoSuggest };
      }

      const ctx = await readThreadContextForNextStep(threadId);
      if (!ctx) {
        return { status: "unsupported", suggestion: null, error: null, modelLabel, autoSuggest };
      }
      if (!ctx.eligible) {
        return { status: "idle", suggestion: null, error: null, modelLabel, autoSuggest };
      }
      recordKnownNextStepThread(threadId);

      const inflightKey = `${threadId}:${ctx.turnKey}`;

      if (!force || restore) {
        const cachedRow = getCachedSuggestionRow(threadId, ctx.turnKey);
        if (cachedRow) {
          const configMatches = matchesNextStepPrompt(cachedRow, promptHash);
          if (restore) {
            if (restore.turnKey !== cachedRow.turn_key || restore.updatedAt !== cachedRow.updated_at ||
                !configMatches || cachedRow.dismissed === SUGGESTION_DISMISSED) {
              return { status: "idle", suggestion: null, error: null, modelLabel, autoSuggest };
            }
            if (cachedRow.dismissed === SUGGESTION_HIDDEN) {
              db.prepare("UPDATE suggestions SET dismissed = 0 WHERE thread_id = ? AND turn_key = ?")
                .run(threadId, ctx.turnKey);
              cachedRow.dismissed = 0;
              const outcome = db.prepare(
                `UPDATE next_step_outcomes SET outcome = 'pending', dismissed_at = NULL, updated_at = ?
                 WHERE thread_id = ? AND turn_key = ? AND outcome = 'dismissed'`,
              ).run(Date.now(), threadId, ctx.turnKey);
              if (outcome.changes) room.realtime.publish(STATS_UPDATED_TOPIC, { threadId, outcome: "pending" });
              room.realtime.publish(UPDATED_TOPIC, { threadId, turnKey: ctx.turnKey, status: "restored" });
            }
          }
          const cached = rowToSuggestion(cachedRow);
          if (configMatches && cachedRow.dismissed === SUGGESTION_HIDDEN) cached.canRestore = true;
          if (isRandomModel(modelCfg)) cached.randomModel = true;
          const isStale = !cached.dismissed && !configMatches;
          if (!isStale) {
            return {
              status: "ready",
              suggestion: cached,
              error: null,
              modelLabel: cached.modelLabel || modelLabel,
              autoSuggest,
            };
          }
        }
      }

      if (restore) return { status: "idle", suggestion: null, error: null, modelLabel, autoSuggest };

      if (inFlightSuggestions.has(inflightKey)) {
        return {
          status: "generating",
          suggestion: null,
          error: null,
          modelLabel: activeAttemptLabel.get(inflightKey) || runnableModelLabel(modelCfg, fallbackModels, supportsAirlockNextStep),
          autoSuggest,
        };
      }

      const prevErr = !force ? lastSuggestionErrors.get(inflightKey) : undefined;
      if (prevErr) {
        return { status: "error", suggestion: null, error: prevErr, modelLabel, autoSuggest };
      }

      if (force || (generate && autoSuggest)) {
        const runningLabel = force && supportsAirlockNextStep(modelCfg)
          ? modelLabel : runnableModelLabel(modelCfg, fallbackModels, supportsAirlockNextStep);
        activeAttemptLabel.set(inflightKey, runningLabel);
        void generateNextStep(threadId, ctx.turnKey, ctx.thread, ctx.messages, force);
        return { status: "generating", suggestion: null, error: null, modelLabel: runningLabel, autoSuggest };
      }

      return { status: "idle", suggestion: null, error: null, modelLabel, autoSuggest };
    },

    async get_suggestion_prompt({ threadId, turnKey, updatedAt }) {
      const row = getCachedSuggestionRow(threadId, turnKey);
      return { prompt: row?.updated_at === updatedAt ? row.request_prompt ?? null : null };
    },

    async mark_suggestion_shown({ threadId, turnKey, source }) {
      const snap = resolveOutcomeSnapshot(threadId, turnKey, source);
      if (!snap) return { ok: false };
      upsertOutcomeShown(snap);
      return { ok: true };
    },

    async dismiss_suggestion({ threadId, turnKey, reason = "dismiss", updatedAt, source }) {
      const cached = getCachedSuggestionRow(threadId, turnKey);
      const deep = deepThinkJobs.get(threadId)?.status.suggestion;
      const current = source === "deep-think" ? deep : source === "next-step" ? cached : (deep?.turnKey === turnKey ? deep : cached);
      const currentTurn = current && ("turnKey" in current ? current.turnKey : current.turn_key);
      const currentUpdated = current && ("updatedAt" in current ? current.updatedAt : current.updated_at);
      if (!current || currentTurn !== turnKey || (updatedAt !== undefined && currentUpdated !== updatedAt)) return { ok: false };
      if ("dismissed" in current && current.dismissed) return { ok: false };
      cancelInFlightNextStepForThread(threadId, turnKey);
      if (reason === "edit") {
        recordOutcomeEditClick(threadId, turnKey);
      } else {
        recordOutcomeDismiss(threadId, turnKey);
      }
      clearDeepThinkJob(threadId, { abortRunning: true });
      lastSuggestionErrors.delete(`${threadId}:${turnKey}`);
      const canRestore = reason === "dismiss" && current === cached && Boolean(cached.prompt || cached.done);
      markSuggestionDismissed(threadId, turnKey, canRestore ? SUGGESTION_HIDDEN : SUGGESTION_DISMISSED);
      room.realtime.publish(UPDATED_TOPIC, { threadId, turnKey, status: "dismissed" });
      return { ok: true };
    },

    async get_next_step_stats(input) {
      const days = input?.days ?? null;
      return queryNextStepStats(days);
    },

    async reset_next_step_stats() {
      const resOutcomes = db.prepare("DELETE FROM next_step_outcomes").run();
      const resUsage = db.prepare("DELETE FROM model_usage_events").run();
      db.prepare("DELETE FROM model_health").run();
      activeTurnSuggestedText.clear();
      room.realtime.publish(STATS_UPDATED_TOPIC, { reset: true });
      return { ok: true, deleted: Number(resOutcomes.changes ?? 0) + Number(resUsage.changes ?? 0) };
    },

    async clear_model_cooldown(input) {
      const targetKey = input?.modelKey?.trim();
      let cleared = 0;
      if (targetKey) {
        const sep = targetKey.indexOf("|");
        const providerId = sep > 0 ? targetKey.slice(0, sep) : "";
        const hadQuota = quotaBlockedUntil.has(targetKey) || (providerId ? quotaBlockedUntil.has(providerQuotaKey(providerId)) : false);
        const hadTransient = transientBlockedUntil.has(targetKey);
        if (hadQuota || hadTransient) cleared = 1;
        clearQuota(targetKey);
        if (providerId) clearQuota(providerQuotaKey(providerId));
      } else {
        const keys = new Set<string>([...quotaBlockedUntil.keys(), ...transientBlockedUntil.keys()]);
        cleared = keys.size;
        quotaBlockedUntil.clear();
        transientBlockedUntil.clear();
        transientFailureStreak.clear();
        db.prepare("DELETE FROM quota_cooldowns").run();
      }
      if (!disposed) room.realtime.publish(STATS_UPDATED_TOPIC, { cooldownCleared: targetKey ?? "all" });
      return { ok: true, cleared };
    },

    async send_suggestion({ threadId, turnKey, prompt }) {
      const [cfg, modelCfg] = await Promise.all([
        getResolvedConfig(),
        getThreadNextStepModel(threadId),
      ]);
      if (!(await getThreadNextStepSettings(threadId)).enabled) {
        return {
          ok: false,
          status: "disabled" as const,
          reason: "Next Step is disabled in Settings.",
          canRefresh: false,
        };
      }

      if (inFlightNextStepSends.has(threadId)) {
        return {
          ok: false,
          status: "busy" as const,
          reason: "A Next Step is already being sent for this thread.",
          canRefresh: false,
        };
      }

      inFlightNextStepSends.add(threadId);
      try {
        const ctx = await readThreadContextForNextStep(threadId).catch(() => null);
        if (!ctx) {
          return {
            ok: false,
            status: "unsupported" as const,
            reason: "This thread is no longer eligible for Next Step.",
            canRefresh: false,
          };
        }
        // A visible suggestion can be queued during the next active turn.
        const canQueue = ctx.reason === "running" &&
          (ctx.thread.status === "active" || ctx.thread.status === "starting" || ctx.thread.status === "stopping");
        if (!ctx.eligible && !canQueue) {
          if (ctx.reason === "waiting_for_assistant") {
            return {
              ok: false,
              status: "stale" as const,
              reason: "New messages arrived in this thread; this Next Step is stale.",
              canRefresh: false,
            };
          }
          return {
            ok: false,
            status: "stale" as const,
            reason: "Thread state changed; this Next Step is no longer valid.",
            canRefresh: false,
          };
        }

        if (ctx.eligible && ctx.turnKey !== turnKey) {
          return {
            ok: false,
            status: "stale" as const,
            reason: "Thread has a newer reply. Refreshing Next Step…",
            canRefresh: true,
          };
        }

        const promptHash = nextStepPromptHash(cfg);
        const deepJob = deepThinkJobs.get(threadId);
        const deepSuggestion = deepJob?.status.status === "ready" ? deepJob.status.suggestion : null;
        const matchesDeep = Boolean(
          deepSuggestion &&
            !deepSuggestion.dismissed &&
            !deepSuggestion.done &&
            !deepSuggestion.needsClarification &&
            deepSuggestion.turnKey === turnKey,
        );

        let cachedRow: CachedSuggestionRow | null = null;
        if (!matchesDeep) {
          cachedRow = getCachedSuggestionRow(threadId, turnKey);
          if (!cachedRow) {
            return {
              ok: false,
              status: "stale" as const,
              reason: "This Next Step is no longer current. Refreshing…",
              canRefresh: true,
            };
          }
          if (cachedRow.dismissed !== 0) {
            return {
              ok: false,
              status: "stale" as const,
              reason: "This Next Step was already sent or dismissed.",
              canRefresh: false,
            };
          }
          if (!matchesNextStepPrompt(cachedRow, promptHash)) {
            return {
              ok: false,
              status: "stale" as const,
              reason: "Next Step instructions changed. Refreshing…",
              canRefresh: true,
            };
          }
        }

        const directSnap: OutcomeSnapshotInput = matchesDeep && deepSuggestion
          ? {
              threadId,
              turnKey,
              source: "deep-think",
              modelLabel: deepSuggestion.modelLabel || modelCfg.model || modelCfg.providerId,
              done: Boolean(deepSuggestion.done),
              prompt: deepSuggestion.prompt,
            }
          : {
              threadId,
              turnKey,
              source: "next-step",
              modelLabel: cachedRow?.model_label || modelCfg.model || modelCfg.providerId,
              done: cachedRow?.done === 1,
              prompt: cachedRow?.prompt ?? "",
            };

        if (directSnap.done || directSnap.prompt.trim() !== prompt) {
          return {
            ok: false,
            status: "stale" as const,
            reason: "This Next Step has changed. Refreshing…",
            canRefresh: true,
          };
        }

        inFlightDirectSendByThread.set(threadId, {
          turnKey,
          promptHash: hashNextStepText(prompt),
        });
        let delivery: "sent" | "queued";
        try {
          const result = await room.sdk.threads.send({
            threadId,
            mode: "queue-if-active",
            fromComposer: true,
            input: [{ type: "text", text: prompt, mentions: [] }],
          });
          delivery = result.delivery;
        } finally {
          inFlightDirectSendByThread.delete(threadId);
        }
        recordOutcomeDirectSend(directSnap, prompt);
        markSuggestionDismissed(threadId, turnKey);
        clearDeepThinkJob(threadId, { abortRunning: true });
        room.realtime.publish(UPDATED_TOPIC, { threadId, turnKey, status: "sent" });
        return { ok: true, status: delivery };
      } finally {
        inFlightNextStepSends.delete(threadId);
      }
    },

    async enhance_draft({ draft, threadId, parentThreadId, projectId, force = false, variant = "full", requestId }) {
      return enhanceDraft(draft, threadId ?? null, force, variant, requestId, projectId, parentThreadId);
    },

    async record_enhance_outcome({ usageEventId, accepted: clientAccepted, submittedText, turnKey }) {
      const rewrite = enhanceRewrites.get(usageEventId)?.trim();
      if (!rewrite || (submittedText === undefined && clientAccepted)) return { ok: false };
      for (const [tid, shown] of shownEnhanceByThread.entries()) {
        if (shown.usageEventId === usageEventId) shownEnhanceByThread.delete(tid);
      }
      const submitted = submittedText?.trim();
      const accepted = submitted !== undefined && submitted === rewrite;
      const normalizedSim = submitted === undefined ? 0 : computePromptSimilarityPct(rewrite, submitted);
      const normalizedTurnKey = turnKey?.trim() || null;
      const result = db.prepare(
        `UPDATE model_usage_events
         SET enhance_outcome = ?,
             enhance_decided_at = ?,
             enhance_similarity_pct = ?,
             linked_turn_key = COALESCE(?, linked_turn_key)
         WHERE id = ? AND feature = 'enhancer'
           AND (enhance_outcome = -1 OR (? = 1 AND enhance_outcome = 0))`,
      ).run(Number(accepted), Date.now(), normalizedSim, normalizedTurnKey, usageEventId, Number(accepted));
      if (result.changes) room.realtime.publish(STATS_UPDATED_TOPIC, { feature: "enhancer" });
      return { ok: true };
    },

    async mark_enhance_shown({ threadId, usageEventId, enhanced }) {
      if (abandonedEnhanceIds.has(usageEventId)) return { ok: false };
      const row = db
        .prepare("SELECT id FROM model_usage_events WHERE id = ? AND feature = 'enhancer'")
        .get(usageEventId) as { id: number } | undefined;
      if (!row) return { ok: false };
      const shownText = enhanceRewrites.get(usageEventId);
      if (!shownText) return { ok: false };
      shownEnhanceByThread.set(threadId, { usageEventId, enhanced: shownText });
      return { ok: true };
    },

    async abandon_enhance_shown({ threadId, usageEventId }) {
      abandonedEnhanceIds.add(usageEventId);
      if (abandonedEnhanceIds.size > 1000) abandonedEnhanceIds.delete(abandonedEnhanceIds.values().next().value!);
      if (shownEnhanceByThread.get(threadId)?.usageEventId === usageEventId) shownEnhanceByThread.delete(threadId);
      return { ok: true };
    },

    async get_enhance_state({ threadId, parentThreadId, draft }) {
      const [cfg, { model: modelCfg, localOnly }, fallbackModels] = await Promise.all([
        getResolvedConfig(),
        getThreadEnhancerModel(threadId, parentThreadId),
        getFallbackModels("enhancer"),
      ]);
      const fallbackLabel = modelCfg.model || modelCfg.providerId;
      if (!cfg.enhancerEnabled) {
        return { status: "idle" as const, result: null, modelLabel: fallbackLabel };
      }
      const record = threadEnhanceStates.get(threadId);
      if (!record) {
        return { status: "idle" as const, result: null, modelLabel: fallbackLabel };
      }
      const draftHash = hashDraftText(draft);
      if (record.draftHash !== draftHash) {
        return { status: "idle" as const, result: null, modelLabel: fallbackLabel };
      }
      const currentConfigHash = createHash("sha256")
        .update(
          JSON.stringify({
            providerId: modelCfg.providerId,
            model: modelCfg.model,
            reasoningLevel: modelCfg.reasoningLevel ?? null,
            serviceTier: modelCfg.serviceTier ?? null,
            localOnly,
            fallbacks: fallbackModels.map((item) => modelSelectionKey(item)),
            customSteering: resolveCustomSteering(cfg.customSteering),
            fullInstructions: resolveEnhancerInstructions(cfg, "full"),
            quickInstructions: resolveEnhancerInstructions(cfg, "quick"),
          }),
        )
        .digest("hex")
        .slice(0, 16);
      if (record.configHash !== currentConfigHash) {
        return { status: "idle" as const, result: null, modelLabel: fallbackLabel };
      }
      return {
        status: record.status,
        result: record.result,
        modelLabel: record.modelLabel || fallbackLabel,
        variant: record.variant,
      };
    },

    async resume_enhance({ threadId, draft, requestId }) {
      const record = threadEnhanceStates.get(threadId);
      if (!record || record.status !== "generating" || record.draftHash !== hashDraftText(draft) || !record.jobKey) return null;
      const job = inFlightEnhancements.get(record.jobKey);
      if (!job || job.controller.signal.aborted) return null;
      if (earlyCancelledRequests.delete(requestId)) {
        return { status: "cancelled" as const, enhanced: "", summary: "", modelLabel: record.modelLabel, error: null };
      }
      job.subscribers.add(requestId);
      activeEnhanceThreads.set(requestId, threadId);
      let resolveCancel: ((result: EnhanceDraftResult) => void) | undefined;
      const cancelled = new Promise<EnhanceDraftResult>((resolve) => { resolveCancel = resolve; });
      activeEnhanceRequests.set(requestId, () => {
        job.subscribers.delete(requestId);
        // A recovered banner controls the original job as well.
        job.controller.abort();
        resolveCancel?.({ status: "cancelled", enhanced: "", summary: "", modelLabel: record.modelLabel, error: null });
        return true;
      });
      try {
        return await Promise.race([job.promise, cancelled]);
      } finally {
        job.subscribers.delete(requestId);
        activeEnhanceRequests.delete(requestId);
        activeEnhanceThreads.delete(requestId);
      }
    },

    async dismiss_enhance_state({ threadId, draft }) {
      if (!draft) {
        threadEnhanceStates.delete(threadId);
        return { ok: true };
      }
      const record = threadEnhanceStates.get(threadId);
      if (record && record.draftHash === hashDraftText(draft)) {
        threadEnhanceStates.delete(threadId);
      }
      return { ok: true };
    },

    async cancel_enhance({ requestId }) {
      const cancelled = cancelEnhanceRequest(requestId);
      return { ok: true, cancelled };
    },

    async cancel_next_step({ threadId, turnKey }) {
      clearTimeout(nextStepTimers.get(threadId));
      nextStepTimers.delete(threadId);
      const cancelled = cancelInFlightNextStepForThread(threadId, turnKey);
      let resolvedTurnKey = turnKey;
      if (!resolvedTurnKey) {
        const ctx = await readThreadContextForNextStep(threadId).catch(() => null);
        if (ctx && ctx.eligible) resolvedTurnKey = ctx.turnKey;
      }
      if (resolvedTurnKey) {
        lastSuggestionErrors.delete(`${threadId}:${resolvedTurnKey}`);
        markSuggestionDismissed(threadId, resolvedTurnKey);
      } else {
        for (const key of [...lastSuggestionErrors.keys()]) {
          if (key.startsWith(`${threadId}:`)) lastSuggestionErrors.delete(key);
        }
      }
      return { ok: true, cancelled };
    },

    async get_deep_think({ threadId }) {
      const job = deepThinkJobs.get(threadId);
      if (!job) return idleDeepThink();
      if (job.status.status === "ready" && job.status.suggestion) {
        const ctx = await readThreadContextForNextStep(threadId).catch(() => null);
        if (!ctx || !ctx.eligible || ctx.turnKey !== job.status.suggestion.turnKey) {
          deepThinkJobs.delete(threadId);
          return idleDeepThink();
        }
      }
      return job.status;
    },

    async start_deep_think({ threadId }) {
      return startDeepThink(threadId);
    },

    async cancel_deep_think({ threadId }) {
      const job = deepThinkJobs.get(threadId);
      if (!job || job.status.status !== "running") return { ok: true, cancelled: false };
      job.controller.abort();
      const next = { ...idleDeepThink(), status: "cancelled" as const };
      publishDeepThink(threadId, next);
      return { ok: true, cancelled: true };
    },
  });

  room.cli.register(
    defineCli({
      name: "cognitive-amplifier",
      summary: "Run Next Step suggestions, strategic Prompt Enhancement, or configure feature models",
      commands: {
        suggest: cliCommand({
          summary: "Propose the highest-leverage next prompt for an idle thread",
          positionals: [
            { name: "threadId", description: "Target thread ID", required: true },
          ],
          options: {
            refresh: { type: "boolean", description: "Ignore cached suggestion and regenerate" },
            json: { type: "boolean", description: "Emit JSON output" },
          },
          async run({ positionals, options }) {
            const threadId = positionals.threadId;
            const ctx = await readThreadContextForNextStep(threadId);
            if (!ctx || !ctx.eligible) {
              throw new PluginCliError(
                `Thread ${threadId} is not ready for a Next Step suggestion (must be visible, idle, and end with an assistant reply).`,
                { code: "thread_not_ready" },
              );
            }
            const cfg = await getResolvedConfig();
            const promptHash = nextStepPromptHash(cfg);
            if (!(await getThreadNextStepSettings(threadId)).enabled) {
              throw new PluginCliError("Next Step is off for this thread.", { code: "disabled" });
            }
            let item: NextStepSuggestion | null = null;
            if (!options.refresh) {
              const cachedRow = getCachedSuggestionRow(threadId, ctx.turnKey);
              if (cachedRow) {
                const cached = rowToSuggestion(cachedRow);
                const configMatches = matchesNextStepPrompt(cachedRow, promptHash);
                const fresh = !cached.dismissed && configMatches;
                if (fresh) item = cached;
              }
            }
            item ??= await generateNextStep(threadId, ctx.turnKey, ctx.thread, ctx.messages);
            if (!item) {
              throw new PluginCliError(`Failed to generate Next Step suggestion for ${threadId}.`, {
                code: "suggestion_failed",
              });
            }
            if (options.json) return { exitCode: 0, stdout: JSON.stringify(item, null, 2) };
            return {
              exitCode: 0,
              stdout: `${item.done ? "[DONE]" : "[NEXT]"} (${item.modelLabel}) ${item.prompt || "(no action needed)"}\nWhy: ${item.rationale}`,
            };
          },
        }),
        enhance: cliCommand({
          summary: "Upgrade a messy draft with full or --quick instructions",
          positionals: [
            { name: "draft", description: "Draft prompt text to enhance", required: true, variadic: true },
          ],
          options: {
            quick: { type: "boolean", description: "Use conservative quick-send prompt" },
            thread: { type: "string", description: "Optional thread ID for context" },
            project: { type: "string", description: "Project ID (required without --thread)" },
            json: { type: "boolean", description: "Emit JSON output" },
          },
          async run({ positionals, options }) {
            const draft = positionals.draft.join(" ").trim();
            if (!draft) {
              throw new PluginCliError("Draft text cannot be empty.", { code: "invalid_value" });
            }
            const res = await enhanceDraft(
              draft,
              options.thread ?? null,
              true,
              options.quick ? "quick" : "full",
              undefined,
              options.project ?? null,
            );
            if (res.status === "error") {
              throw new PluginCliError(res.error ?? "Enhancement failed", {
                code: "enhance_failed",
              });
            }
            if (options.json) return { exitCode: 0, stdout: JSON.stringify(res, null, 2) };
            return {
              exitCode: 0,
              stdout: `[${res.status.toUpperCase()}] (${res.modelLabel}) ${res.enhanced}\nUpgrades: ${res.summary}`,
            };
          },
        }),
        model: cliCommand({
          summary: "Show or set a feature's provider/model",
          positionals: [
            { name: "feature", description: "Feature to inspect or configure (next-step | enhancer)" },
            { name: "providerId", description: "Provider ID (when setting)" },
            { name: "model", description: "Model ID (when setting)" },
            { name: "reasoningLevel", description: "Optional reasoning level" },
          ],
          options: {
            json: { type: "boolean", description: "Emit JSON output" },
          },
          async run({ positionals, options }) {
            const featureName = positionals.feature;
            if (!featureName) {
              const current = {
                nextStep: await getModel("nextStep"),
                enhancer: await getModel("enhancer"),
              };
              return {
                exitCode: 0,
                stdout: options.json
                  ? JSON.stringify(current, null, 2)
                  : Object.entries(current)
                      .map(
                        ([name, m]) =>
                          `${name}: ${m.providerId} / ${m.model}${m.reasoningLevel ? ` (${m.reasoningLevel})` : ""}`,
                      )
                      .join("\n"),
              };
            }
            const feature =
              featureName === "next-step" ? "nextStep" : featureName === "enhancer" ? "enhancer" : null;
            if (!feature) {
              throw new PluginCliError(`Unknown feature "${featureName}". Expected "next-step" or "enhancer".`, {
                code: "invalid_value",
              });
            }
            const pId = positionals.providerId;
            const mdl = positionals.model;
            const effort = positionals.reasoningLevel;
            if (!pId) {
              const current = await getModel(feature);
              return {
                exitCode: 0,
                stdout: options.json
                  ? JSON.stringify(current, null, 2)
                  : `${current.providerId} / ${current.model}${current.reasoningLevel ? ` (${current.reasoningLevel})` : ""}`,
              };
            }
            if (pId === RANDOM_MODEL_SELECTION.providerId) {
              const saved = await setModel(feature, RANDOM_MODEL_SELECTION);
              return { exitCode: 0, stdout: options.json ? JSON.stringify(saved, null, 2) : `${featureName} model set to Random` };
            }
            if (!mdl) {
              throw new PluginCliError(
                "Both <providerId> and <model> are required when updating a feature model.",
                { code: "missing_required" },
              );
            }
            if (effort && !asReasoningLevel(effort)) {
              throw new PluginCliError(
                `Invalid reasoningLevel "${effort}". Expected one of: ${[...VALID_REASONING_LEVELS].join(", ")}.`,
                { code: "invalid_value" },
              );
            }
            const providers = await room.sdk.providers.list().catch(() => null);
            if (Array.isArray(providers) && providers.length > 0) {
              const providerMatch = providers.find((p) => p.id === pId);
              if (!providerMatch) {
                throw new PluginCliError(
                  `Unknown provider "${pId}". Available providers: ${providers.map((p) => p.id).join(", ")}.`,
                  { code: "invalid_value" },
                );
              }
            }
            const saved = await setModel(feature, {
              providerId: pId,
              model: mdl,
              reasoningLevel: effort ? asReasoningLevel(effort) ?? null : null,
            });
            return {
              exitCode: 0,
              stdout: options.json
                ? JSON.stringify(saved, null, 2)
                : `Updated ${featureName} model to ${saved.providerId} / ${saved.model}${saved.reasoningLevel ? ` (${saved.reasoningLevel})` : ""}`,
            };
          },
        }),
        stats: cliCommand({
          summary: "Show how often Next Step suggestions were sent, edited, or ignored",
          options: {
            days: { type: "string", description: "Limit to the last N days (default: all time)" },
            json: { type: "boolean", description: "Emit JSON output" },
          },
          async run({ options }) {
            let days: number | null = null;
            if (options.days !== undefined) {
              const parsed = Number(options.days);
              if (!Number.isInteger(parsed) || parsed < 1 || parsed > 3650) {
                throw new PluginCliError("Expected --days to be a whole number between 1 and 3650.", {
                  code: "invalid_value",
                });
              }
              days = parsed;
            }
            const summary = queryNextStepStats(days);
            return {
              exitCode: 0,
              stdout: options.json ? JSON.stringify(summary, null, 2) : formatNextStepStatsCli(summary),
            };
          },
        }),
      },
    }),
  );

  const deletedNextStepThreads = new Set<string>();
  function forgetDeletedThread(threadId: string) {
    deletedNextStepThreads.add(threadId);
    clearTimeout(nextStepTimers.get(threadId));
    nextStepTimers.delete(threadId);
    cancelInFlightNextStepForThread(threadId);
    clearDeepThinkJob(threadId, { abortRunning: true });
    db.prepare("DELETE FROM suggestions WHERE thread_id = ?").run(threadId);
    db.prepare("DELETE FROM thread_briefs WHERE thread_id = ?").run(threadId);
    db.prepare("DELETE FROM next_step_known_threads WHERE thread_id = ?").run(threadId);
    for (const key of lastSuggestionErrors.keys()) if (key.startsWith(`${threadId}:`)) lastSuggestionErrors.delete(key);
  }

  // Retry briefly because the idle event and the final timeline projection can arrive separately.
  function scheduleNextStep(threadId: string, attempt = 0) {
    if (disposed || deletedNextStepThreads.has(threadId)) return;
    clearTimeout(nextStepTimers.get(threadId));
    const delays = [0, 300, 1000, 2500, 5000, 10000];
    nextStepTimers.set(threadId, setTimeout(() => {
      nextStepTimers.delete(threadId);
      void runWithBgNextStepSlot(() => prepareBackgroundNextStep(threadId, attempt, delays.length)).catch(err => {
        const detail = String(err);
        if (/HTTP 404: Thread not found/i.test(detail)) {
          forgetDeletedThread(threadId);
          return;
        }
        safeLog.warn(`background next-step failed for ${threadId}: ${detail}`);
        if (attempt + 1 < delays.length && !disposed) scheduleNextStep(threadId, attempt + 1);
      });
    }, delays[attempt] ?? 10000));
  }

  function rescheduleKnownNextStepThreads(opts: {
    invalidate?: boolean;
    cfg?: Record<string, unknown>;
  } = {}) {
    for (const threadId of knownNextStepThreadIds()) {
      const override = readThreadNextStepOverride(threadId);
      const enabledForThread = opts.cfg
        ? Boolean(opts.cfg.nextStepAuto) && Boolean(override?.enabled ?? opts.cfg.nextStepEnabled)
        : override?.enabled !== 0;
      if (!enabledForThread) {
        cancelInFlightNextStepForThread(threadId);
        clearTimeout(nextStepTimers.get(threadId));
        nextStepTimers.delete(threadId);
        clearDeepThinkJob(threadId, { abortRunning: true });
        if (opts.invalidate) invalidateThreadNextStep(threadId);
      } else {
        if (opts.invalidate) invalidateThreadNextStep(threadId);
        scheduleNextStep(threadId);
      }
    }
  }

  async function prepareBackgroundNextStep(threadId: string, attempt: number, maxAttempts: number) {
    if (disposed || deletedNextStepThreads.has(threadId)) return;
    const [cfg, prefs] = await Promise.all([getResolvedConfig(), getThreadNextStepSettings(threadId)]);
    if (!prefs.enabled || !cfg.nextStepAuto || disposed) return;
    const ctx = await readThreadContextForNextStep(threadId);
    if (deletedNextStepThreads.has(threadId)) return;
    if (!ctx?.eligible) {
      if (ctx && attempt + 1 < maxAttempts && !disposed) scheduleNextStep(threadId, attempt + 1);
      return;
    }
    recordKnownNextStepThread(threadId);
    const inflightKey = `${threadId}:${ctx.turnKey}`;
    if (inFlightSuggestions.has(inflightKey)) return;
    const cached = getCachedSuggestionRow(threadId, ctx.turnKey);
    // A model preference change applies to future generations, including manual refreshes.
    if (cached && (cached.dismissed || matchesNextStepPrompt(cached, nextStepPromptHash(cfg)))) return;
    safeLog.info(`background next-step starting thread=${threadId} attempt=${attempt}`);
    await generateNextStep(threadId, ctx.turnKey, ctx.thread, ctx.messages);
  }

  room.experimental_hooks?.on?.("message.dispatch", (context) => {
    try {
      if (disposed) return { action: "proceed" };
      if (context.queuedMessages.length > 0) return { action: "proceed" };
      if (context.initiator !== "user" || !context.fromComposer) return { action: "proceed" };
      const thread = context.thread;
      if (!thread || thread.visibility === "hidden" || thread.originPluginId === room.pluginId) {
        return { action: "proceed" };
      }

      const submittedText = (context.input?.text ?? "").trim();

      const shownEnhance = shownEnhanceByThread.get(thread.id);
      if (shownEnhance) {
        shownEnhanceByThread.delete(thread.id);
        const existingEnhance = db
          .prepare("SELECT enhance_outcome FROM model_usage_events WHERE id = ? AND feature = 'enhancer'")
          .get(shownEnhance.usageEventId) as { enhance_outcome: number | null } | undefined;
        if (existingEnhance && existingEnhance.enhance_outcome === -1) {
          const rewriteTrimmed = shownEnhance.enhanced.trim();
          const accepted = rewriteTrimmed.length > 0 && submittedText === rewriteTrimmed;
          const simPct = accepted
            ? 100
            : rewriteTrimmed.length > 0
              ? computePromptSimilarityPct(rewriteTrimmed, submittedText)
              : 0;
          const res = db
            .prepare(
              `UPDATE model_usage_events
               SET enhance_outcome = ?,
                   enhance_decided_at = ?,
                   enhance_similarity_pct = ?
               WHERE id = ? AND feature = 'enhancer' AND enhance_outcome = -1`,
            )
            .run(Number(accepted), Date.now(), simPct, shownEnhance.usageEventId);
          if (res.changes) room.realtime.publish(STATS_UPDATED_TOPIC, { feature: "enhancer" });
        }
      }

      const direct = inFlightDirectSendByThread.get(thread.id);
      if (direct && direct.promptHash === hashNextStepText(submittedText)) {
        return { action: "proceed" };
      }

      const openRow = db
        .prepare(
          `SELECT thread_id, turn_key, suggested_hash, suggested_len, edit_clicked_at, updated_at
           FROM next_step_outcomes
           WHERE thread_id = ? AND shown_at IS NOT NULL AND outcome IN ('pending', 'dismissed')
           ORDER BY updated_at DESC
           LIMIT 1`,
        )
        .get(thread.id) as
        | {
            thread_id: string;
            turn_key: string;
            suggested_hash: string;
            suggested_len: number;
            edit_clicked_at: number | null;
            updated_at: number;
          }
        | undefined;
      if (!openRow) return { action: "proceed" };

      const cachedSuggestion = db
        .prepare("SELECT turn_key, prompt, updated_at FROM suggestions WHERE thread_id = ?")
        .get(thread.id) as { turn_key: string; prompt: string; updated_at: number } | undefined;
      if (
        cachedSuggestion &&
        cachedSuggestion.turn_key !== openRow.turn_key &&
        cachedSuggestion.updated_at > openRow.updated_at
      ) {
        return { action: "proceed" };
      }

      const deepSuggestion = deepThinkJobs.get(thread.id)?.status.suggestion;
      let suggestedPrompt: string | undefined;
      if (deepSuggestion && deepSuggestion.turnKey === openRow.turn_key && deepSuggestion.prompt.trim().length > 0) {
        suggestedPrompt = deepSuggestion.prompt;
      } else if (cachedSuggestion && cachedSuggestion.turn_key === openRow.turn_key) {
        suggestedPrompt = cachedSuggestion.prompt;
      } else if (activeTurnSuggestedText.has(`${thread.id}:${openRow.turn_key}`)) {
        suggestedPrompt = activeTurnSuggestedText.get(`${thread.id}:${openRow.turn_key}`);
      }

      const unchanged = submittedText.length > 0 && (suggestedPrompt !== undefined
        ? suggestedPrompt.trim() === submittedText
        : openRow.suggested_len === submittedText.length && openRow.suggested_hash === hashNextStepText(submittedText));
      const similarityPct = unchanged ? 100 : suggestedPrompt !== undefined
        ? computePromptSimilarityPct(suggestedPrompt, submittedText)
        : null;
      const outcome = openRow.edit_clicked_at === null ? "ignored_own_prompt" : unchanged
        ? "sent_direct"
        : classifyPostEditSubmission(similarityPct, submittedText.length, openRow.suggested_len);

      const now = Date.now();
      db.prepare(
        `UPDATE next_step_outcomes
         SET outcome = ?,
             final_len = ?,
             similarity_pct = ?,
             decided_at = COALESCE(decided_at, ?),
             updated_at = ?
         WHERE thread_id = ? AND turn_key = ? AND outcome IN ('pending', 'dismissed')`,
      ).run(outcome, submittedText.length, similarityPct, now, now, thread.id, openRow.turn_key);

      activeTurnSuggestedText.delete(`${thread.id}:${openRow.turn_key}`);
      room.realtime.publish(STATS_UPDATED_TOPIC, { threadId: thread.id, outcome });
    } catch (err) {
      safeLog.warn(`next-step outcome hook failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { action: "proceed" };
  });

  room.events.on("thread.idle", ({ thread }) => {
    if (!thread || disposed || thread.visibility === "hidden" || thread.originPluginId === room.pluginId) return;
    recordKnownNextStepThread(thread.id);
    clearDeepThinkJob(thread.id);
    room.realtime.publish(UPDATED_TOPIC, { threadId: thread.id, status: "thread-idle" });
    scheduleNextStep(thread.id);
  });

  room.events.on("thread.deleted", ({ thread }) => {
    if (!thread || disposed) return;
    forgetDeletedThread(thread.id);
    for (const [requestId, activeThreadId] of activeEnhanceThreads) {
      if (activeThreadId === thread.id) cancelEnhanceRequest(requestId);
    }
    setThreadEnhanceRecord(thread.id, null);
    db.prepare("DELETE FROM enhancer_thread_settings WHERE thread_id = ?").run(thread.id);
    void room.storage.kv.set(enhancerThreadKey(thread.id), null).catch(() => {});
  });

  room.events.on("thread.active", ({ thread }) => {
    if (!thread || thread.visibility === "hidden") return;
    clearTimeout(nextStepTimers.get(thread.id));
    nextStepTimers.delete(thread.id);
    cancelInFlightNextStepForThread(thread.id);
  });

  settings.onChange((next, prev) => {
    if (next.nextStepEnabled === prev.nextStepEnabled && next.nextStepAuto === prev.nextStepAuto) return;
    rescheduleKnownNextStepThreads({ cfg: next });
  });

  // Resume known threads after reloads or model changes without waiting for a UI visit.
  for (const row of db.prepare("SELECT thread_id FROM suggestions").all() as Array<{ thread_id: string }>) {
    recordKnownNextStepThread(row.thread_id);
  }
  for (const threadId of knownNextStepThreadIds()) {
    scheduleNextStep(threadId);
  }
  const startupRecentSweepTimer = setTimeout(() => {
    void (async () => {
      if (disposed) return;
      try {
        const cfg = await settings.get();
        if (!cfg.nextStepAuto || disposed) return;
        const recentWindowMs = 2 * 60 * 60 * 1000;
        const now = Date.now();
        const listed = await room.sdk.threads.list({ archived: false, includeHidden: false, limit: 20 });
        const threads = Array.isArray(listed) ? listed : [];
        let scheduled = 0;
        for (const t of threads) {
          if (disposed || scheduled >= 10) break;
          const id = typeof t?.id === "string" ? t.id : null;
          if (!id || t.visibility === "hidden" || t.originPluginId === room.pluginId) continue;
          if (t.status !== "idle") continue;
          const updatedAt = typeof t.updatedAt === "number" ? t.updatedAt : 0;
          if (updatedAt > 0 && now - updatedAt > recentWindowMs) continue;
          const alreadyCached = Boolean(db.prepare("SELECT 1 FROM suggestions WHERE thread_id = ?").get(id));
          if (alreadyCached) continue;
          scheduleNextStep(id);
          scheduled += 1;
        }
      } catch {
        // ignore startup recent sweep failures
      }
    })();
  }, 1500);

  room.onDispose(async () => {
    disposed = true;
    clearTimeout(orphanSweepTimer);
    clearTimeout(startupRecentSweepTimer);
    bgNextStepQueue.length = 0;
    for (const timer of nextStepTimers.values()) clearTimeout(timer);
    nextStepTimers.clear();
    for (const job of inFlightSuggestions.values()) {
      job.controller.abort();
    }
    inFlightSuggestions.clear();
    for (const job of deepThinkJobs.values()) {
      job.controller.abort();
    }
    deepThinkJobs.clear();
    inFlightNextStepSends.clear();
    inFlightDirectSendByThread.clear();
    activeTurnSuggestedText.clear();
    for (const job of inFlightEnhancements.values()) {
      job.controller.abort();
    }
    inFlightEnhancements.clear();
    activeEnhanceThreads.clear();
    threadEnhanceStates.clear();
    shownEnhanceByThread.clear();
    abandonedEnhanceIds.clear();
    enhanceRewrites.clear();
    activeEnhanceRequests.clear();
    earlyCancelledRequests.clear();
    const workersToClean = [...activeWorkerIds];
    activeWorkerIds.clear();
    if (workersToClean.length > 0) {
      await Promise.allSettled(workersToClean.map((id) => cleanupWorker(id)));
    }
    try {
      room.log.info("cognitive-amplifier plugin disposed");
    } catch {
      // ignore stale plugin context
    }
  });
}
