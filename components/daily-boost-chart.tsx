import { useState } from "react";
import type { IntelligenceBoostDayEntry } from "../lib/next-step-stats";

export interface DailyBoostChartProps {
  daily: readonly IntelligenceBoostDayEntry[];
  trendDeltaPct: number | null;
}

const CHART_W = 360;
const CHART_H = 96;
const PAD_L = 28;
const PAD_R = 10;
const PAD_T = 10;
const PAD_B = 20;
const PLOT_W = CHART_W - PAD_L - PAD_R;
const PLOT_H = CHART_H - PAD_T - PAD_B;

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function formatShortDayLabel(dateKey: string): string {
  const parts = dateKey.split("-").map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return dateKey;
  return `${SHORT_MONTHS[(parts[1] - 1 + 12) % 12]} ${parts[2]}`;
}

export function computeDailyTrendLine(
  points: readonly { x: number; pct: number }[],
): { y1: number; y2: number; x1: number; x2: number; slopePerPoint: number } | null {
  if (points.length < 2) return null;
  const n = points.length;
  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumXY = 0;
  for (let i = 0; i < n; i += 1) {
    sumX += i;
    sumY += points[i].pct;
    sumXX += i * i;
    sumXY += i * points[i].pct;
  }
  const denom = n * sumXX - sumX * sumX;
  const slope = denom !== 0 ? (n * sumXY - sumX * sumY) / denom : 0;
  const intercept = sumY / n - slope * (sumX / n);
  const clampPct = (v: number) => Math.max(0, Math.min(100, v));
  const yStartPct = clampPct(intercept);
  const yEndPct = clampPct(intercept + slope * (n - 1));
  const toY = (pct: number) => PAD_T + PLOT_H - (pct / 100) * PLOT_H;
  return {
    x1: points[0].x,
    y1: toY(yStartPct),
    x2: points[n - 1].x,
    y2: toY(yEndPct),
    slopePerPoint: Math.round(slope * 10) / 10,
  };
}

export function DailyBoostChart({ daily, trendDeltaPct }: DailyBoostChartProps) {
  const activeDays = daily.filter((d) => d.decidedTurns > 0 && d.scorePct !== null);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);

  if (activeDays.length === 0) return null;

  const latestActive = activeDays[activeDays.length - 1];
  const selectedDay =
    (hoveredKey ? activeDays.find((d) => d.dateKey === hoveredKey) : null) ?? latestActive;

  const count = daily.length;
  const xForIndex = (index: number) =>
    count <= 1 ? PAD_L + PLOT_W / 2 : PAD_L + (index / (count - 1)) * PLOT_W;
  const yForPct = (pct: number) => PAD_T + PLOT_H - (Math.max(0, Math.min(100, pct)) / 100) * PLOT_H;

  const plotted = daily
    .map((entry, idx) =>
      entry.decidedTurns > 0 && entry.scorePct !== null
        ? { entry, idx, x: xForIndex(idx), y: yForPct(entry.scorePct), pct: entry.scorePct }
        : null,
    )
    .filter((item): item is NonNullable<typeof item> => Boolean(item));

  const linePoints = plotted.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const baselineY = PAD_T + PLOT_H;
  const areaPath =
    plotted.length >= 2
      ? `M ${plotted[0].x.toFixed(1)} ${baselineY.toFixed(1)} ` +
        plotted.map((p) => `L ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ") +
        ` L ${plotted[plotted.length - 1].x.toFixed(1)} ${baselineY.toFixed(1)} Z`
      : "";
  const trendLine = computeDailyTrendLine(plotted.map((p) => ({ x: p.x, pct: p.pct })));

  const xTicks =
    count === 1
      ? [{ idx: 0, label: formatShortDayLabel(daily[0].dateKey) }]
      : count <= 4
        ? daily.map((d, idx) => ({ idx, label: formatShortDayLabel(d.dateKey) }))
        : [
            { idx: 0, label: formatShortDayLabel(daily[0].dateKey) },
            { idx: Math.floor((count - 1) / 2), label: formatShortDayLabel(daily[Math.floor((count - 1) / 2)].dateKey) },
            { idx: count - 1, label: formatShortDayLabel(daily[count - 1].dateKey) },
          ];

  const trendSummary =
    activeDays.length < 2 || trendDeltaPct === null
      ? `Day 1 (${formatShortDayLabel(latestActive.dateKey)})`
      : trendDeltaPct > 0
        ? `+${trendDeltaPct} pts vs ${formatShortDayLabel(activeDays[0].dateKey)} (${activeDays.length}d)`
        : trendDeltaPct < 0
          ? `${trendDeltaPct} pts vs ${formatShortDayLabel(activeDays[0].dateKey)} (${activeDays.length}d)`
          : `Steady vs ${formatShortDayLabel(activeDays[0].dateKey)} (${activeDays.length}d)`;

  const selectedParts = [`${selectedDay.boostedTurns}/${selectedDay.decidedTurns} turns`];
  if (selectedDay.nextStepDecided > 0 && selectedDay.nextStepScorePct !== null) {
    selectedParts.push(`Next Step ${selectedDay.nextStepScorePct}%`);
  }
  if (selectedDay.enhanceDecided > 0 && selectedDay.enhanceScorePct !== null) {
    selectedParts.push(`Enhance ${selectedDay.enhanceScorePct}%`);
  }

  return (
    <div className="mt-2.5 rounded-md border border-border/60 bg-background/60 px-2.5 py-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-[11px]">
        <span className="font-medium text-foreground">Daily boost</span>
        <span
          className={
            trendDeltaPct !== null && trendDeltaPct > 0
              ? "font-medium text-primary-text"
              : "text-muted-foreground"
          }
        >
          {trendSummary}
        </span>
      </div>

      <svg
        viewBox={`0 0 ${CHART_W} ${CHART_H}`}
        className="mt-1.5 h-24 w-full overflow-visible"
        role="img"
        aria-label={`Daily Intelligence Boost chart across ${activeDays.length} day${activeDays.length === 1 ? "" : "s"}`}
      >
        {[0, 50, 100].map((tick) => {
          const y = yForPct(tick);
          return (
            <g key={tick}>
              <line
                x1={PAD_L}
                y1={y}
                x2={CHART_W - PAD_R}
                y2={y}
                stroke="currentColor"
                strokeOpacity={tick === 0 ? 0.22 : 0.12}
                strokeDasharray={tick === 0 ? undefined : "2 3"}
                className="text-muted-foreground"
              />
              <text
                x={PAD_L - 4}
                y={y + 3}
                textAnchor="end"
                fontSize="8.5"
                fill="currentColor"
                fillOpacity={0.7}
                className="text-muted-foreground tabular-nums"
              >
                {tick}%
              </text>
            </g>
          );
        })}

        {trendLine ? (
          <line
            x1={trendLine.x1}
            y1={trendLine.y1}
            x2={trendLine.x2}
            y2={trendLine.y2}
            stroke="currentColor"
            strokeWidth="1.25"
            strokeDasharray="4 3"
            strokeOpacity={0.45}
            className="text-primary-text"
          />
        ) : null}

        {areaPath ? (
          <path d={areaPath} fill="currentColor" fillOpacity={0.12} className="text-primary-text" />
        ) : null}

        {plotted.length >= 2 ? (
          <polyline
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            points={linePoints}
            className="text-primary-text"
          />
        ) : null}

        {plotted.length === 1 ? (
          <line
            x1={plotted[0].x}
            y1={baselineY}
            x2={plotted[0].x}
            y2={plotted[0].y}
            stroke="currentColor"
            strokeWidth="6"
            strokeLinecap="round"
            strokeOpacity={0.25}
            className="text-primary-text"
          />
        ) : null}

        {plotted.map(({ entry, x, y, pct }) => {
          const active = selectedDay.dateKey === entry.dateKey;
          const label = `${formatShortDayLabel(entry.dateKey)}: ${pct}% (${entry.boostedTurns}/${entry.decidedTurns} turns)`;
          return (
            <g
              key={entry.dateKey}
              className="cursor-pointer text-primary-text"
              onMouseEnter={() => setHoveredKey(entry.dateKey)}
              onMouseLeave={() => setHoveredKey(null)}
              onClick={() => setHoveredKey(entry.dateKey)}
            >
              <circle cx={x} cy={y} r={9} fill="transparent">
                <title>{label}</title>
              </circle>
              <circle
                cx={x}
                cy={y}
                r={active ? 4 : 2.75}
                fill="currentColor"
                stroke="var(--background, #fff)"
                strokeWidth="1.25"
              />
            </g>
          );
        })}

        {xTicks.map(({ idx, label }) => (
          <text
            key={`${idx}-${label}`}
            x={xForIndex(idx)}
            y={CHART_H - 4}
            textAnchor={count === 1 ? "middle" : idx === 0 ? "start" : idx === count - 1 ? "end" : "middle"}
            fontSize="8.5"
            fill="currentColor"
            fillOpacity={0.75}
            className="text-muted-foreground"
          >
            {label}
          </text>
        ))}
      </svg>

      <div className="mt-1 flex flex-wrap items-baseline justify-between gap-2 text-[11px] text-muted-foreground">
        <span>
          <span className="font-medium text-foreground">{formatShortDayLabel(selectedDay.dateKey)}:</span>{" "}
          <span className="font-medium text-primary-text">{selectedDay.scorePct}%</span> ({selectedParts.join(" · ")})
        </span>
        {activeDays.length === 1 ? (
          <span>Trend starts once a second day is logged.</span>
        ) : null}
      </div>
    </div>
  );
}
