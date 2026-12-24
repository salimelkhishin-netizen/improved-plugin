import { createHash } from "node:crypto";
import {
  compareModelAcceptance,
  formatPValue,
  type ModelComparisonEntry,
  type ModelComparisonStatus,
  type ModelComparisonSummary,
} from "./model-comparison";
export {
  compareModelAcceptance,
  fisherExactTwoSidedP,
  formatPValue,
  wilsonConfidenceInterval,
  type ModelComparisonEntry,
  type ModelComparisonInput,
  type ModelComparisonStatus,
  type ModelComparisonSummary,
} from "./model-comparison";
export { classifyPostEditSubmission, computePromptSimilarityPct, computeWordsChangedPct } from "./prompt-similarity";

export type NextStepSource = "next-step" | "deep-think";
export type AmplifierUsageFeature = "next-step" | "enhancer";

export type NextStepOutcome =
  | "pending"
  | "sent_direct"
  | "sent_edited"
  | "ignored_own_prompt"
  | "dismissed";

export interface NextStepOutcomeRow {
  thread_id?: string | null;
  turn_key?: string | null;
  source: string;
  model_label: string;
  suggested_done: number;
  outcome: string;
  shown_at: number | null;
  similarity_pct: number | null;
  decided_at?: number | null;
}

export interface EnhanceOutcomeEventRow {
  thread_id: string | null;
  model_label: string;
  enhance_outcome: number;
  enhance_decided_at: number | null;
  enhance_similarity_pct?: number | null;
  linked_turn_key?: string | null;
}

export interface IntelligenceBoostFeatureSummary {
  scorePct: number | null;
  acceptanceRatePct: number | null;
  boosted: number;
  decided: number;
}

export interface IntelligenceBoostDayEntry {
  dateKey: string;
  scorePct: number | null;
  boostPoints: number;
  boostedTurns: number;
  decidedTurns: number;
  nextStepScorePct: number | null;
  nextStepDecided: number;
  enhanceScorePct: number | null;
  enhanceDecided: number;
}

export interface IntelligenceBoostSummary {
  scorePct: number | null;
  boostPoints: number;
  boostedTurns: number;
  decidedTurns: number;
  turnBoostRatePct: number | null;
  nextStep: IntelligenceBoostFeatureSummary;
  enhance: IntelligenceBoostFeatureSummary;
  overlapTurns: number;
  doneOverridesExcluded: number;
  daily: IntelligenceBoostDayEntry[];
  trendDeltaPct: number | null;
}

export interface ModelUsageRow {
  feature: string;
  mode: string;
  provider_id: string;
  model_id: string;
  model_label: string;
  used_fallback: number;
}

export interface ModelUsageEntry {
  modelLabel: string;
  providerId: string;
  modelId: string;
  runs: number;
  usageSharePct: number;
  fallbackRuns: number;
}

export interface FeatureModelUsageSummary {
  totalRuns: number;
  models: ModelUsageEntry[];
}

export interface ModelUsageSummary {
  nextStep: FeatureModelUsageSummary;
  enhancer: FeatureModelUsageSummary;
  combined: FeatureModelUsageSummary;
}

export interface NextStepSourceStats {
  source: NextStepSource;
  totalShown: number;
  totalDecided: number;
  sentDirect: number;
  sentEdited: number;
  ignoredOwnPrompt: number;
  acceptanceRatePct: number | null;
  juiceScorePct: number | null;
  juiceScorePoints: number;
}

export interface NextStepModelStats {
  modelLabel: string;
  runs: number;
  usageSharePct: number | null;
  fallbackRuns: number;
  totalShown: number;
  totalDecided: number;
  sentDirect: number;
  sentEdited: number;
  ignoredOwnPrompt: number;
  acceptanceRatePct: number | null;
  juiceScorePct: number | null;
  juiceScorePoints: number;
  directRatePct: number | null;
  editRatePct: number | null;
  avgEditSimilarityPct: number | null;
  avgEditWordsChangedPct: number | null;
}

export interface EnhanceModelStats {
  modelLabel: string;
  accepted: number;
  totalDecided: number;
  acceptanceRatePct: number;
}

export interface ModelHealthEntry {
  modelKey: string;
  providerId: string;
  modelId: string;
  modelLabel: string;
  successCount: number;
  failureCount: number;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  lastError: string | null;
  lastErrorKind: "quota" | "transient" | "context" | "schema" | "unavailable" | "auth" | null;
  blockedUntil: number | null;
  cooldownKind: "quota" | "transient" | null;
}

export interface NextStepStatsSummary {
  windowDays: number | null;
  totalShown: number;
  totalDecided: number;
  sentDirect: number;
  sentEdited: number;
  ignoredOwnPrompt: number;
  dismissedOnly: number;
  pending: number;
  acceptanceRatePct: number | null;
  juiceScorePct: number | null;
  juiceScorePoints: number;
  directRatePct: number | null;
  editRatePct: number | null;
  ignoreRatePct: number | null;
  avgEditSimilarityPct: number | null;
  avgEditWordsChangedPct: number | null;
  bySource: NextStepSourceStats[];
  bySuggestedDone: {
    active: {
      totalDecided: number;
      sentDirect: number;
      sentEdited: number;
      ignoredOwnPrompt: number;
    };
    done: {
      totalDecided: number;
      ignoredOwnPrompt: number;
    };
  };
  byModel: NextStepModelStats[];
  enhanceByModel: EnhanceModelStats[];
  modelUsage: ModelUsageSummary;
  intelligenceBoost: IntelligenceBoostSummary;
  modelComparison: {
    nextStep: ModelComparisonSummary;
    enhance: ModelComparisonSummary;
  };
  modelHealth?: ModelHealthEntry[];
}

export function normalizeStatsModelLabel(label: string): string {
  const cleaned = label.trim().replace(/\s*\(fallback\)\s*$/i, "").trim();
  return cleaned || "Unknown";
}

export function hashNextStepText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  return createHash("sha256").update(trimmed).digest("hex").slice(0, 16);
}

export function computeEditedJuiceCredit(similarityPct: number | null): number {
  if (typeof similarityPct !== "number" || !Number.isFinite(similarityPct)) {
    return 0.5;
  }
  return Math.max(0, Math.min(100, similarityPct)) / 100;
}

function pct(part: number, total: number): number | null {
  if (total <= 0) return null;
  return Math.round((part / total) * 100);
}

function summarizeFeatureUsage(rows: readonly ModelUsageRow[]): FeatureModelUsageSummary {
  const buckets = new Map<
    string,
    { modelLabel: string; providerId: string; modelId: string; runs: number; fallbackRuns: number }
  >();
  let totalRuns = 0;
  for (const row of rows) {
    const modelLabel = normalizeStatsModelLabel(row.model_label || row.model_id || row.provider_id);
    totalRuns += 1;
    let entry = buckets.get(modelLabel);
    if (!entry) {
      entry = {
        modelLabel,
        providerId: row.provider_id?.trim() || "",
        modelId: row.model_id?.trim() || "",
        runs: 0,
        fallbackRuns: 0,
      };
      buckets.set(modelLabel, entry);
    }
    entry.runs += 1;
    if (Number(row.used_fallback) === 1) entry.fallbackRuns += 1;
    if (!entry.providerId && row.provider_id) entry.providerId = row.provider_id.trim();
    if (!entry.modelId && row.model_id) entry.modelId = row.model_id.trim();
  }
  const models: ModelUsageEntry[] = [...buckets.values()]
    .map((b) => ({
      ...b,
      usageSharePct: totalRuns > 0 ? Math.round((b.runs / totalRuns) * 100) : 0,
    }))
    .sort((a, b) => b.runs - a.runs || a.modelLabel.localeCompare(b.modelLabel));
  return { totalRuns, models };
}

export function aggregateModelUsageRows(rows: readonly ModelUsageRow[]): ModelUsageSummary {
  const nextStepRows: ModelUsageRow[] = [];
  const enhancerRows: ModelUsageRow[] = [];
  for (const row of rows) {
    if (row.feature === "enhancer") enhancerRows.push(row);
    else nextStepRows.push(row);
  }
  return {
    nextStep: summarizeFeatureUsage(nextStepRows),
    enhancer: summarizeFeatureUsage(enhancerRows),
    combined: summarizeFeatureUsage(rows),
  };
}

const TURN_OVERLAP_WINDOW_MS = 15_000;

export function aggregateNextStepOutcomeRows(
  rows: readonly NextStepOutcomeRow[],
  windowDays: number | null,
  usageRows: readonly ModelUsageRow[] = [],
  enhanceOutcomes: readonly Omit<EnhanceModelStats, "acceptanceRatePct">[] = [],
  enhanceEvents: readonly EnhanceOutcomeEventRow[] = [],
): NextStepStatsSummary {
  let totalShown = 0;
  let sentDirect = 0;
  let sentEdited = 0;
  let ignoredOwnPrompt = 0;
  let dismissedOnly = 0;
  let pending = 0;
  let editSimSum = 0;
  let editSimCount = 0;
  let juiceSum = 0;

  const roundPts = (val: number) => Math.round(val * 100) / 100;
  const toLocalDateKey = (ms: number | null | undefined): string | null => {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return null;
    const d = new Date(ms);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  };
  const nextDateKey = (dateKey: string): string => {
    const [y, m, d] = dateKey.split("-").map(Number);
    const next = new Date(Date.UTC(y, m - 1, d + 1));
    return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, "0")}-${String(next.getUTCDate()).padStart(2, "0")}`;
  };

  const modelUsage = aggregateModelUsageRows(usageRows);
  const nextStepUsageByModel = new Map(modelUsage.nextStep.models.map((m) => [m.modelLabel, m]));

  const sourceMap = new Map<NextStepSource, NextStepSourceStats>();
  const modelMap = new Map<
    string,
    {
      modelLabel: string;
      totalShown: number;
      totalDecided: number;
      sentDirect: number;
      sentEdited: number;
      ignoredOwnPrompt: number;
      editSimSum: number;
      editSimCount: number;
      juiceSum: number;
      actionableDecided: number;
      actionableAccepted: number;
      actionableJuiceSum: number;
      doneOverrides: number;
    }
  >();
  const activeDone = { totalDecided: 0, sentDirect: 0, sentEdited: 0, ignoredOwnPrompt: 0 };
  const completeDone = { totalDecided: 0, ignoredOwnPrompt: 0 };
  const actionableNextStepTurns: Array<{
    threadId: string | null;
    turnKey: string | null;
    decidedAt: number | null;
    nsCredit: number;
    nsBoosted: boolean;
    enhCredit: number | null;
    enhBoosted: boolean;
    matchedEnhance: boolean;
  }> = [];

  const ensureSource = (source: NextStepSource): NextStepSourceStats => {
    let entry = sourceMap.get(source);
    if (!entry) {
      entry = {
        source,
        totalShown: 0,
        totalDecided: 0,
        sentDirect: 0,
        sentEdited: 0,
        ignoredOwnPrompt: 0,
        acceptanceRatePct: null,
        juiceScorePct: null,
        juiceScorePoints: 0,
      };
      sourceMap.set(source, entry);
    }
    return entry;
  };

  const ensureModel = (modelLabel: string) => {
    let entry = modelMap.get(modelLabel);
    if (!entry) {
      entry = {
        modelLabel,
        totalShown: 0,
        totalDecided: 0,
        sentDirect: 0,
        sentEdited: 0,
        ignoredOwnPrompt: 0,
        editSimSum: 0,
        editSimCount: 0,
        juiceSum: 0,
        actionableDecided: 0,
        actionableAccepted: 0,
        actionableJuiceSum: 0,
        doneOverrides: 0,
      };
      modelMap.set(modelLabel, entry);
    }
    return entry;
  };

  for (const row of rows) {
    const shown = row.shown_at !== null && row.shown_at !== undefined;
    if (!shown) continue;

    totalShown += 1;
    const source: NextStepSource = row.source === "deep-think" ? "deep-think" : "next-step";
    const srcStats = ensureSource(source);
    srcStats.totalShown += 1;

    const modelLabel = normalizeStatsModelLabel(row.model_label);
    const mdlStats = ensureModel(modelLabel);
    mdlStats.totalShown += 1;

    const isDoneSuggestion = Number(row.suggested_done) === 1;

    switch (row.outcome) {
      case "sent_direct":
        sentDirect += 1;
        juiceSum += 1;
        srcStats.sentDirect += 1;
        srcStats.totalDecided += 1;
        srcStats.juiceScorePoints += 1;
        mdlStats.sentDirect += 1;
        mdlStats.totalDecided += 1;
        mdlStats.juiceSum += 1;
        if (!isDoneSuggestion) {
          activeDone.sentDirect += 1;
          activeDone.totalDecided += 1;
          mdlStats.actionableDecided += 1;
          mdlStats.actionableAccepted += 1;
          mdlStats.actionableJuiceSum += 1;
          actionableNextStepTurns.push({
            threadId: row.thread_id ?? null,
            turnKey: row.turn_key ?? null,
            decidedAt: typeof row.decided_at === "number" ? row.decided_at : typeof row.shown_at === "number" ? row.shown_at : null,
            nsCredit: 1,
            nsBoosted: true,
            enhCredit: null,
            enhBoosted: false,
            matchedEnhance: false,
          });
        } else {
          completeDone.totalDecided += 1;
        }
        break;
      case "sent_edited": {
        const credit = computeEditedJuiceCredit(row.similarity_pct ?? null);
        sentEdited += 1;
        juiceSum += credit;
        srcStats.sentEdited += 1;
        srcStats.totalDecided += 1;
        srcStats.juiceScorePoints += credit;
        mdlStats.sentEdited += 1;
        mdlStats.totalDecided += 1;
        mdlStats.juiceSum += credit;
        if (typeof row.similarity_pct === "number" && Number.isFinite(row.similarity_pct)) {
          editSimSum += row.similarity_pct;
          editSimCount += 1;
          mdlStats.editSimSum += row.similarity_pct;
          mdlStats.editSimCount += 1;
        }
        if (!isDoneSuggestion) {
          activeDone.sentEdited += 1;
          activeDone.totalDecided += 1;
          mdlStats.actionableDecided += 1;
          mdlStats.actionableAccepted += 1;
          mdlStats.actionableJuiceSum += credit;
          actionableNextStepTurns.push({
            threadId: row.thread_id ?? null,
            turnKey: row.turn_key ?? null,
            decidedAt: typeof row.decided_at === "number" ? row.decided_at : typeof row.shown_at === "number" ? row.shown_at : null,
            nsCredit: credit,
            nsBoosted: true,
            enhCredit: null,
            enhBoosted: false,
            matchedEnhance: false,
          });
        } else {
          completeDone.totalDecided += 1;
        }
        break;
      }
      case "ignored_own_prompt":
        ignoredOwnPrompt += 1;
        srcStats.ignoredOwnPrompt += 1;
        srcStats.totalDecided += 1;
        mdlStats.ignoredOwnPrompt += 1;
        mdlStats.totalDecided += 1;
        if (isDoneSuggestion) {
          completeDone.ignoredOwnPrompt += 1;
          completeDone.totalDecided += 1;
          mdlStats.doneOverrides += 1;
        } else {
          activeDone.ignoredOwnPrompt += 1;
          activeDone.totalDecided += 1;
          mdlStats.actionableDecided += 1;
          actionableNextStepTurns.push({
            threadId: row.thread_id ?? null,
            turnKey: row.turn_key ?? null,
            decidedAt: typeof row.decided_at === "number" ? row.decided_at : typeof row.shown_at === "number" ? row.shown_at : null,
            nsCredit: 0,
            nsBoosted: false,
            enhCredit: null,
            enhBoosted: false,
            matchedEnhance: false,
          });
        }
        break;
      case "dismissed":
        dismissedOnly += 1;
        break;
      default:
        pending += 1;
        break;
    }
  }

  for (const usageEntry of modelUsage.nextStep.models) {
    ensureModel(usageEntry.modelLabel);
  }

  const totalDecided = sentDirect + sentEdited + ignoredOwnPrompt;
  const avgEditSimilarityPct = editSimCount > 0 ? Math.round(editSimSum / editSimCount) : null;
  const bySource = (["next-step", "deep-think"] as const)
    .map((s) => sourceMap.get(s))
    .filter((entry): entry is NextStepSourceStats => Boolean(entry))
    .map((entry) => ({
      ...entry,
      juiceScorePoints: roundPts(entry.juiceScorePoints),
      juiceScorePct: pct(entry.juiceScorePoints, entry.totalDecided),
      acceptanceRatePct: pct(entry.sentDirect + entry.sentEdited, entry.totalDecided),
    }));

  const byModel: NextStepModelStats[] = [...modelMap.values()]
    .map((entry) => {
      const usage = nextStepUsageByModel.get(entry.modelLabel);
      const mdlAvgSim = entry.editSimCount > 0 ? Math.round(entry.editSimSum / entry.editSimCount) : null;
      return {
        modelLabel: entry.modelLabel,
        runs: usage?.runs ?? 0,
        usageSharePct: usage ? usage.usageSharePct : modelUsage.nextStep.totalRuns > 0 ? 0 : null,
        fallbackRuns: usage?.fallbackRuns ?? 0,
        totalShown: entry.totalShown,
        totalDecided: entry.totalDecided,
        sentDirect: entry.sentDirect,
        sentEdited: entry.sentEdited,
        ignoredOwnPrompt: entry.ignoredOwnPrompt,
        acceptanceRatePct: pct(entry.sentDirect + entry.sentEdited, entry.totalDecided),
        juiceScorePct: pct(entry.juiceSum, entry.totalDecided),
        juiceScorePoints: roundPts(entry.juiceSum),
        directRatePct: pct(entry.sentDirect, entry.totalDecided),
        editRatePct: pct(entry.sentEdited, entry.totalDecided),
        avgEditSimilarityPct: mdlAvgSim,
        avgEditWordsChangedPct: mdlAvgSim !== null ? 100 - mdlAvgSim : null,
      };
    })
    .sort((a, b) => {
      const aHasDecided = a.totalDecided > 0 ? 1 : 0;
      const bHasDecided = b.totalDecided > 0 ? 1 : 0;
      if (bHasDecided !== aHasDecided) return bHasDecided - aHasDecided;
      const acceptanceDiff =
        (b.sentDirect + b.sentEdited) * a.totalDecided - (a.sentDirect + a.sentEdited) * b.totalDecided;
      if (acceptanceDiff !== 0) return acceptanceDiff;
      return (
        b.totalDecided - a.totalDecided ||
        b.runs - a.runs ||
        b.totalShown - a.totalShown ||
        a.modelLabel.localeCompare(b.modelLabel)
      );
    });

  // Build deduplicated turn-level Intelligence Boost across actionable Next Step + Enhance decisions.
  const effectiveEnhanceEvents: EnhanceOutcomeEventRow[] =
    enhanceEvents.length > 0
      ? enhanceEvents.filter((ev) => ev.enhance_outcome === 0 || ev.enhance_outcome === 1)
      : enhanceOutcomes.flatMap((row) => {
          const decided = Math.max(0, Math.round(row.totalDecided));
          const accepted = Math.max(0, Math.min(decided, Math.round(row.accepted)));
          const out: EnhanceOutcomeEventRow[] = [];
          for (let i = 0; i < decided; i += 1) {
            out.push({
              thread_id: null,
              model_label: row.modelLabel,
              enhance_outcome: i < accepted ? 1 : 0,
              enhance_decided_at: null,
              enhance_similarity_pct: null,
              linked_turn_key: null,
            });
          }
          return out;
        });

  let enhanceBoostPoints = 0;
  let enhanceBoostedCount = 0;
  let enhanceDecidedCount = 0;
  let overlapTurns = 0;
  const standaloneEnhanceTurns: Array<{ credit: number; boosted: boolean; decidedAt: number | null }> = [];
  const dailyBuckets = new Map<
    string,
    {
      boostPoints: number;
      boostedTurns: number;
      decidedTurns: number;
      nsPoints: number;
      nsDecided: number;
      enhPoints: number;
      enhDecided: number;
    }
  >();
  const ensureDailyBucket = (dateKey: string) => {
    let bucket = dailyBuckets.get(dateKey);
    if (!bucket) {
      bucket = {
        boostPoints: 0,
        boostedTurns: 0,
        decidedTurns: 0,
        nsPoints: 0,
        nsDecided: 0,
        enhPoints: 0,
        enhDecided: 0,
      };
      dailyBuckets.set(dateKey, bucket);
    }
    return bucket;
  };

  for (const ev of effectiveEnhanceEvents) {
    const enhBoosted = Number(ev.enhance_outcome) === 1;
    const enhCredit = !enhBoosted
      ? 0
      : typeof ev.enhance_similarity_pct === "number" && Number.isFinite(ev.enhance_similarity_pct)
        ? Math.max(0, Math.min(100, ev.enhance_similarity_pct)) / 100
        : 1;
    enhanceDecidedCount += 1;
    if (enhBoosted) enhanceBoostedCount += 1;
    enhanceBoostPoints += enhCredit;
    const enhDayKey = toLocalDateKey(ev.enhance_decided_at);
    if (enhDayKey) {
      const b = ensureDailyBucket(enhDayKey);
      b.enhPoints += enhCredit;
      b.enhDecided += 1;
    }

    let matchedTurn: (typeof actionableNextStepTurns)[number] | undefined;
    if (ev.thread_id && ev.linked_turn_key) {
      matchedTurn = actionableNextStepTurns.find(
        (t) => !t.matchedEnhance && t.threadId === ev.thread_id && t.turnKey === ev.linked_turn_key,
      );
    }
    if (!matchedTurn && ev.thread_id && typeof ev.enhance_decided_at === "number") {
      let bestDiff = TURN_OVERLAP_WINDOW_MS + 1;
      for (const candidate of actionableNextStepTurns) {
        if (candidate.matchedEnhance || candidate.threadId !== ev.thread_id || candidate.decidedAt === null) {
          continue;
        }
        const diff = Math.abs(candidate.decidedAt - ev.enhance_decided_at);
        if (diff <= TURN_OVERLAP_WINDOW_MS && diff < bestDiff) {
          bestDiff = diff;
          matchedTurn = candidate;
        }
      }
    }

    if (matchedTurn) {
      matchedTurn.matchedEnhance = true;
      matchedTurn.enhCredit = enhCredit;
      matchedTurn.enhBoosted = enhBoosted;
      overlapTurns += 1;
    } else {
      standaloneEnhanceTurns.push({
        credit: enhCredit,
        boosted: enhBoosted,
        decidedAt: typeof ev.enhance_decided_at === "number" ? ev.enhance_decided_at : null,
      });
    }
  }

  let nextStepActionablePoints = 0;
  let nextStepActionableBoosted = 0;
  let combinedBoostPoints = 0;
  let combinedBoostedTurns = 0;
  for (const turn of actionableNextStepTurns) {
    nextStepActionablePoints += turn.nsCredit;
    if (turn.nsBoosted) nextStepActionableBoosted += 1;
    const turnCredit = turn.matchedEnhance ? Math.max(turn.nsCredit, turn.enhCredit ?? 0) : turn.nsCredit;
    const turnBoosted = turn.nsBoosted || turn.enhBoosted;
    combinedBoostPoints += turnCredit;
    if (turnBoosted) combinedBoostedTurns += 1;
    const dayKey = toLocalDateKey(turn.decidedAt);
    if (dayKey) {
      const b = ensureDailyBucket(dayKey);
      b.nsPoints += turn.nsCredit;
      b.nsDecided += 1;
      b.boostPoints += turnCredit;
      if (turnBoosted) b.boostedTurns += 1;
      b.decidedTurns += 1;
    }
  }
  for (const turn of standaloneEnhanceTurns) {
    combinedBoostPoints += turn.credit;
    if (turn.boosted) combinedBoostedTurns += 1;
    const dayKey = toLocalDateKey(turn.decidedAt);
    if (dayKey) {
      const b = ensureDailyBucket(dayKey);
      b.boostPoints += turn.credit;
      if (turn.boosted) b.boostedTurns += 1;
      b.decidedTurns += 1;
    }
  }

  const sortedDayKeys = [...dailyBuckets.keys()].sort();
  const daily: IntelligenceBoostDayEntry[] = [];
  if (sortedDayKeys.length > 0) {
    const firstKey = sortedDayKeys[0];
    const lastKey = sortedDayKeys[sortedDayKeys.length - 1];
    const fillKeys: string[] = [];
    let cursor = firstKey;
    let steps = 0;
    while (cursor <= lastKey && steps < 90) {
      fillKeys.push(cursor);
      if (cursor === lastKey) break;
      cursor = nextDateKey(cursor);
      steps += 1;
    }
    const keysToEmit = fillKeys[fillKeys.length - 1] === lastKey ? fillKeys : sortedDayKeys;
    for (const dateKey of keysToEmit) {
      const b = dailyBuckets.get(dateKey);
      if (!b) {
        daily.push({
          dateKey,
          scorePct: null,
          boostPoints: 0,
          boostedTurns: 0,
          decidedTurns: 0,
          nextStepScorePct: null,
          nextStepDecided: 0,
          enhanceScorePct: null,
          enhanceDecided: 0,
        });
      } else {
        daily.push({
          dateKey,
          scorePct: pct(b.boostPoints, b.decidedTurns),
          boostPoints: roundPts(b.boostPoints),
          boostedTurns: b.boostedTurns,
          decidedTurns: b.decidedTurns,
          nextStepScorePct: pct(b.nsPoints, b.nsDecided),
          nextStepDecided: b.nsDecided,
          enhanceScorePct: pct(b.enhPoints, b.enhDecided),
          enhanceDecided: b.enhDecided,
        });
      }
    }
  }
  const activeDaily = daily.filter((d) => d.decidedTurns > 0 && d.scorePct !== null);
  const trendDeltaPct =
    activeDaily.length >= 2
      ? (activeDaily[activeDaily.length - 1].scorePct ?? 0) - (activeDaily[0].scorePct ?? 0)
      : null;

  const decidedTurns = actionableNextStepTurns.length + standaloneEnhanceTurns.length;
  const intelligenceBoost: IntelligenceBoostSummary = {
    scorePct: pct(combinedBoostPoints, decidedTurns),
    boostPoints: roundPts(combinedBoostPoints),
    boostedTurns: combinedBoostedTurns,
    decidedTurns,
    turnBoostRatePct: pct(combinedBoostedTurns, decidedTurns),
    nextStep: {
      scorePct: pct(nextStepActionablePoints, actionableNextStepTurns.length),
      acceptanceRatePct: pct(nextStepActionableBoosted, actionableNextStepTurns.length),
      boosted: nextStepActionableBoosted,
      decided: actionableNextStepTurns.length,
    },
    enhance: {
      scorePct: pct(enhanceBoostPoints, enhanceDecidedCount),
      acceptanceRatePct: pct(enhanceBoostedCount, enhanceDecidedCount),
      boosted: enhanceBoostedCount,
      decided: enhanceDecidedCount,
    },
    overlapTurns,
    doneOverridesExcluded: completeDone.ignoredOwnPrompt,
    daily,
    trendDeltaPct,
  };

  // Merge any canonicalized Enhance model buckets and build statistical comparisons for both features.
  const mergedEnhanceByModel = new Map<string, { modelLabel: string; accepted: number; totalDecided: number }>();
  for (const row of enhanceOutcomes) {
    if (row.totalDecided <= 0) continue;
    const label = normalizeStatsModelLabel(row.modelLabel);
    const prev = mergedEnhanceByModel.get(label) ?? { modelLabel: label, accepted: 0, totalDecided: 0 };
    prev.accepted += row.accepted;
    prev.totalDecided += row.totalDecided;
    mergedEnhanceByModel.set(label, prev);
  }
  const enhanceByModelList: EnhanceModelStats[] = [...mergedEnhanceByModel.values()]
    .map((row) => ({
      ...row,
      acceptanceRatePct: Math.round((row.accepted / row.totalDecided) * 100),
    }))
    .sort((a, b) =>
      b.accepted * a.totalDecided - a.accepted * b.totalDecided ||
      b.totalDecided - a.totalDecided ||
      a.modelLabel.localeCompare(b.modelLabel),
    );

  const modelComparison = {
    nextStep: compareModelAcceptance(
      [...modelMap.values()]
        .filter((entry) => entry.actionableDecided > 0)
        .map((entry) => ({
          modelLabel: entry.modelLabel,
          accepted: entry.actionableAccepted,
          decided: entry.actionableDecided,
          juiceScorePct: pct(entry.actionableJuiceSum, entry.actionableDecided),
          doneOverrides: entry.doneOverrides,
        })),
    ),
    enhance: compareModelAcceptance(
      enhanceByModelList.map((row) => ({
        modelLabel: row.modelLabel,
        accepted: row.accepted,
        decided: row.totalDecided,
      })),
    ),
  };

  return {
    windowDays,
    totalShown,
    totalDecided,
    sentDirect,
    sentEdited,
    ignoredOwnPrompt,
    dismissedOnly,
    pending,
    acceptanceRatePct: pct(sentDirect + sentEdited, totalDecided),
    juiceScorePct: pct(juiceSum, totalDecided),
    juiceScorePoints: roundPts(juiceSum),
    directRatePct: pct(sentDirect, totalDecided),
    editRatePct: pct(sentEdited, totalDecided),
    ignoreRatePct: pct(ignoredOwnPrompt, totalDecided),
    avgEditSimilarityPct,
    avgEditWordsChangedPct: avgEditSimilarityPct !== null ? 100 - avgEditSimilarityPct : null,
    bySource,
    bySuggestedDone: {
      active: activeDone,
      done: completeDone,
    },
    byModel,
    enhanceByModel: enhanceByModelList,
    modelUsage,
    intelligenceBoost,
    modelComparison,
  };
}

export function formatNextStepStatsCli(summary: NextStepStatsSummary): string {
  const windowLabel = summary.windowDays ? `Last ${summary.windowDays}d` : "All time";
  const hasAny = summary.totalShown > 0 || summary.modelUsage.combined.totalRuns > 0;
  if (!hasAny) {
    return `Cognitive Amplifier stats (${windowLabel}): no Next Step or Enhance runs recorded yet.`;
  }
  const rate = (n: number | null) => (n === null ? "—" : `${n}%`);
  const lines = [`Cognitive Amplifier stats (${windowLabel})`];
  if (summary.intelligenceBoost.decidedTurns > 0) {
    const b = summary.intelligenceBoost;
    lines.push(
      `Intelligence Boost: ${rate(b.scorePct)} (${b.boostedTurns}/${b.decidedTurns} turns boosted, ${b.boostPoints}/${b.decidedTurns} weighted | Next Step ${rate(b.nextStep.scorePct)} ${b.nextStep.boosted}/${b.nextStep.decided} | Enhance ${rate(b.enhance.scorePct)} ${b.enhance.boosted}/${b.enhance.decided})`,
    );
  }
  if (summary.totalShown > 0) {
    lines.push(
      `Shown: ${summary.totalShown} | Decided: ${summary.totalDecided} | Pending: ${summary.pending} | Dismissed: ${summary.dismissedOnly}`,
      `Juice score: ${rate(summary.juiceScorePct)} (${summary.juiceScorePoints}/${summary.totalDecided} weighted) | Sent as-is: ${summary.sentDirect} (${rate(summary.directRatePct)}) | Edited: ${summary.sentEdited} (${rate(summary.editRatePct)}) | Ignored: ${summary.ignoredOwnPrompt} (${rate(summary.ignoreRatePct)})`,
    );
    if (summary.avgEditWordsChangedPct !== null && summary.avgEditSimilarityPct !== null) {
      lines.push(`Avg edited words changed: ${summary.avgEditWordsChangedPct}% (${summary.avgEditSimilarityPct}% kept)`);
    }
    if (summary.bySuggestedDone.done.ignoredOwnPrompt > 0) {
      lines.push(`"Looks complete" overrides: ${summary.bySuggestedDone.done.ignoredOwnPrompt}`);
    }
  }
  const fmtUsage = (label: string, usage: FeatureModelUsageSummary) => {
    if (usage.totalRuns === 0) return;
    const parts = usage.models.map(
      (m) => `${m.modelLabel} ${m.usageSharePct}% (${m.runs}${m.fallbackRuns > 0 ? `, ${m.fallbackRuns} fallback` : ""})`,
    );
    lines.push(`${label} models (${usage.totalRuns} runs): ${parts.join(", ")}`);
  };
  fmtUsage("Next Step", summary.modelUsage.nextStep);
  fmtUsage("Enhance", summary.modelUsage.enhancer);

  if (summary.modelComparison.nextStep.models.length > 0) {
    const cmp = summary.modelComparison.nextStep;
    lines.push("Next Step acceptance by model:");
    for (const m of cmp.models) {
      const juicePart = m.juiceScorePct !== null ? `, ${m.juiceScorePct}% juice` : "";
      const overridePart = m.doneOverrides > 0 ? `, ${m.doneOverrides} done-overrides excluded` : "";
      lines.push(
        `  ${m.modelLabel}: ${m.acceptanceRatePct}% accepted (${m.accepted}/${m.decided}, 95% CI ${m.ciLowPct}-${m.ciHighPct}%, ${m.shareOfDecidedPct}% of turns${juicePart}${overridePart})`,
      );
    }
    if (cmp.warning) lines.push(`  Note: ${cmp.warning}`);
    else if (cmp.status === "significant_leader" && cmp.leaderLabel) {
      lines.push(
        `  Confirmed leader: ${cmp.leaderLabel} (adj. Fisher p=${formatPValue(cmp.leaderVsClosestPAdj)}, α=${cmp.alpha})`,
      );
    }
  }
  lines.push("Enhance acceptance by model:");
  if (summary.modelComparison.enhance.models.length === 0) lines.push("  No decisions recorded yet.");
  for (const m of summary.modelComparison.enhance.models) {
    lines.push(
      `  ${m.modelLabel}: ${m.acceptanceRatePct}% accepted (${m.accepted}/${m.decided}) [95% CI ${m.ciLowPct}-${m.ciHighPct}%, ${m.shareOfDecidedPct}% of turns]`,
    );
  }
  if (summary.modelComparison.enhance.warning) {
    lines.push(`  Note: ${summary.modelComparison.enhance.warning}`);
  } else if (summary.modelComparison.enhance.status === "significant_leader" && summary.modelComparison.enhance.leaderLabel) {
    lines.push(
      `  Confirmed leader: ${summary.modelComparison.enhance.leaderLabel} (adj. Fisher p=${formatPValue(summary.modelComparison.enhance.leaderVsClosestPAdj)}, α=${summary.modelComparison.enhance.alpha})`,
    );
  }
  return lines.join("\n");
}
