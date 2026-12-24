export interface ModelComparisonInput {
  modelLabel: string;
  accepted: number;
  decided: number;
  juiceScorePct?: number | null;
  doneOverrides?: number;
}

export interface ModelComparisonEntry {
  modelLabel: string;
  accepted: number;
  decided: number;
  shareOfDecidedPct: number;
  acceptanceRatePct: number;
  ciLowPct: number;
  ciHighPct: number;
  juiceScorePct: number | null;
  doneOverrides: number;
}

export type ModelComparisonStatus =
  | "insufficient_models"
  | "insufficient_evidence"
  | "significant_leader";

export interface ModelComparisonSummary {
  status: ModelComparisonStatus;
  alpha: number;
  totalDecided: number;
  models: ModelComparisonEntry[];
  leaderLabel: string | null;
  closestChallengerLabel: string | null;
  leaderVsClosestP: number | null;
  leaderVsClosestPAdj: number | null;
  bestVsWorstPAdj: number | null;
  bestVsWorstTargetLabel: string | null;
  hasUnequalSamples: boolean;
  warning: string | null;
}

const WILSON_Z_95 = 1.959963984540054;
const COMPARISON_ALPHA = 0.05;

const logFactCache: number[] = [0, 0];

function logFactorial(n: number): number {
  if (n <= 1) return 0;
  for (let i = logFactCache.length; i <= n; i += 1) {
    logFactCache[i] = logFactCache[i - 1] + Math.log(i);
  }
  return logFactCache[n];
}

function logChoose(n: number, k: number): number {
  if (k < 0 || k > n) return -Infinity;
  return logFactorial(n) - logFactorial(k) - logFactorial(n - k);
}

/**
 * 95% Wilson score confidence interval for a binomial proportion (k / n).
 * Accurate even for tiny or extreme samples (e.g. 1/1 or 0/5) where Wald intervals collapse.
 */
export function wilsonConfidenceInterval(
  accepted: number,
  decided: number,
  z = WILSON_Z_95,
): { low: number; high: number } {
  if (decided <= 0) return { low: 0, high: 0 };
  const k = Math.max(0, Math.min(decided, accepted));
  const p = k / decided;
  const z2 = z * z;
  const denom = 1 + z2 / decided;
  const center = (p + z2 / (2 * decided)) / denom;
  const half = (z / denom) * Math.sqrt((p * (1 - p)) / decided + z2 / (4 * decided * decided));
  return {
    low: Math.max(0, center - half),
    high: Math.min(1, center + half),
  };
}

/**
 * Exact two-sided Fisher's exact test p-value for comparing two binomial rates:
 * (a / n1) vs (c / n2). Exact at every sample size, including severely unequal samples.
 */
export function fisherExactTwoSidedP(
  aAccepted: number,
  aDecided: number,
  bAccepted: number,
  bDecided: number,
): number {
  const r1 = Math.max(0, Math.round(aDecided));
  const r2 = Math.max(0, Math.round(bDecided));
  const a = Math.max(0, Math.min(r1, Math.round(aAccepted)));
  const c = Math.max(0, Math.min(r2, Math.round(bAccepted)));
  if (r1 <= 0 || r2 <= 0) return 1;

  const c1 = a + c;
  const total = r1 + r2;
  if (c1 === 0 || c1 === total) return 1;

  const logDenom = logChoose(total, c1);
  const prob = (x: number) => Math.exp(logChoose(r1, x) + logChoose(r2, c1 - x) - logDenom);
  const pObserved = prob(a);
  const threshold = pObserved * (1 + 1e-12);

  const xMin = Math.max(0, c1 - r2);
  const xMax = Math.min(r1, c1);
  let pSum = 0;
  for (let x = xMin; x <= xMax; x += 1) {
    const px = prob(x);
    if (px <= threshold) pSum += px;
  }
  return Math.max(0, Math.min(1, pSum));
}

function roundP(p: number): number {
  if (p < 0.0001) return Math.round(p * 1_000_000) / 1_000_000;
  return Math.round(p * 10_000) / 10_000;
}

export function formatPValue(p: number | null): string {
  if (p === null || !Number.isFinite(p)) return "—";
  if (p < 0.001) return "<0.001";
  if (p < 0.01) return p.toFixed(3);
  return p.toFixed(2);
}

export function compareModelAcceptance(
  inputs: readonly ModelComparisonInput[],
  alpha = COMPARISON_ALPHA,
): ModelComparisonSummary {
  const valid = inputs.filter((item) => item.decided > 0);
  const totalDecided = valid.reduce((sum, item) => sum + item.decided, 0);

  const enriched = valid
    .map((item) => {
      const ci = wilsonConfidenceInterval(item.accepted, item.decided);
      return {
        entry: {
          modelLabel: item.modelLabel,
          accepted: item.accepted,
          decided: item.decided,
          shareOfDecidedPct: totalDecided > 0 ? Math.round((item.decided / totalDecided) * 100) : 0,
          acceptanceRatePct: Math.round((item.accepted / item.decided) * 100),
          ciLowPct: Math.round(ci.low * 100),
          ciHighPct: Math.round(ci.high * 100),
          juiceScorePct: item.juiceScorePct ?? null,
          doneOverrides: item.doneOverrides ?? 0,
        },
        ciLow: ci.low,
        rate: item.accepted / item.decided,
      };
    })
    .sort((a, b) => {
      if (Math.abs(b.ciLow - a.ciLow) > 1e-9) return b.ciLow - a.ciLow;
      if (Math.abs(b.rate - a.rate) > 1e-9) return b.rate - a.rate;
      return b.entry.decided - a.entry.decided || a.entry.modelLabel.localeCompare(b.entry.modelLabel);
    });

  const models = enriched.map((item) => item.entry);

  if (models.length < 2) {
    return {
      status: "insufficient_models",
      alpha,
      totalDecided,
      models,
      leaderLabel: models[0]?.modelLabel ?? null,
      closestChallengerLabel: null,
      leaderVsClosestP: null,
      leaderVsClosestPAdj: null,
      bestVsWorstPAdj: null,
      bestVsWorstTargetLabel: null,
      hasUnequalSamples: false,
      warning:
        models.length === 1
          ? `Only ${models[0].modelLabel} (${models[0].decided} decided) has data—need at least 2 models to compare.`
          : null,
    };
  }

  const decidedCounts = models.map((m) => m.decided);
  const minDecided = Math.min(...decidedCounts);
  const maxDecided = Math.max(...decidedCounts);
  const hasUnequalSamples = minDecided > 0 && maxDecided / minDecided >= 2;

  const leader = models[0];
  const challengers = models.slice(1).map((challenger) => ({
    challenger,
    rawP: fisherExactTwoSidedP(leader.accepted, leader.decided, challenger.accepted, challenger.decided),
  }));

  // Holm-Bonferroni step-down adjustment across all (M - 1) comparisons against the leader.
  const sortedByP = [...challengers].sort((a, b) => a.rawP - b.rawP);
  const m = sortedByP.length;
  let runningMax = 0;
  const adjusted = sortedByP.map((item, idx) => {
    const pAdj = Math.min(1, Math.max(runningMax, item.rawP * (m - idx)));
    runningMax = pAdj;
    return { ...item, pAdj };
  });

  // Hardest challenger to beat (largest adjusted p-value); ties prefer higher acceptance rate or larger n.
  const closest = [...adjusted].sort(
    (a, b) =>
      b.pAdj - a.pAdj ||
      b.challenger.acceptanceRatePct - a.challenger.acceptanceRatePct ||
      b.challenger.decided - a.challenger.decided,
  )[0];
  // Strongest separation against any other model (smallest adjusted p-value).
  const strongestGap = adjusted[0];

  const allSignificant = adjusted.every((item) => item.pAdj < alpha);
  const status: ModelComparisonStatus = allSignificant ? "significant_leader" : "insufficient_evidence";

  let warning: string | null = null;
  if (!allSignificant) {
    const sampleNote = hasUnequalSamples
      ? ` Unequal sample sizes (${minDecided}–${maxDecided} decided turns) widen uncertainty.`
      : "";
    const partialLeadNote =
      strongestGap && strongestGap.pAdj < alpha && strongestGap.challenger.modelLabel !== closest.challenger.modelLabel
        ? ` ${leader.modelLabel} does reliably beat ${strongestGap.challenger.modelLabel} (adj. p=${formatPValue(strongestGap.pAdj)}).`
        : "";
    warning = `Insufficient evidence to crown ${leader.modelLabel} #1 over ${closest.challenger.modelLabel} (adj. Fisher p=${formatPValue(closest.pAdj)}, α=${alpha}).${sampleNote}${partialLeadNote}`;
  }

  return {
    status,
    alpha,
    totalDecided,
    models,
    leaderLabel: leader.modelLabel,
    closestChallengerLabel: closest.challenger.modelLabel,
    leaderVsClosestP: roundP(closest.rawP),
    leaderVsClosestPAdj: roundP(closest.pAdj),
    bestVsWorstPAdj: roundP(strongestGap.pAdj),
    bestVsWorstTargetLabel: strongestGap.challenger.modelLabel,
    hasUnequalSamples,
    warning,
  };
}
