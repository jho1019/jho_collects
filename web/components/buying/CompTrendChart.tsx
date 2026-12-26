"use client";

import { useId } from "react";
import {
  Area,
  AreaChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { useReducedMotion } from "@/components/dashboard/useReducedMotion";
import { usd } from "@/lib/format";
import {
  chartDomain,
  formatAxisDate,
  formatAxisUsd,
  gapVsMax,
  sortChronological,
  type CompPoint,
} from "@/lib/buying/comp-history";
import { wholeUsd } from "./shared";

const BLUE = "#4c8dff";
const AMBER = "#f0b429";
const MONO = "var(--font-mono)";
const TICK = { fontSize: 10.5, fill: "var(--color-ink-muted)", fontFamily: MONO };

type Datum = { observed_on: string; price: number };

function CompTooltip({
  active,
  payload,
  maxAllIn,
}: {
  active?: boolean;
  payload?: ReadonlyArray<{ payload?: Datum }>;
  maxAllIn: number | null;
}) {
  const d = payload?.[0]?.payload;
  if (!active || !d) return null;
  const gap = gapVsMax(d.price, maxAllIn);
  return (
    <div
      className="hero rounded-[3px] px-2.5 py-1.5 font-mono text-[11.5px]"
      style={{ background: "#0d1424", border: "1px solid #1e2d4a" }}
    >
      <div className="text-ink-muted">{d.observed_on}</div>
      <div className="font-semibold tabular-nums text-ink">{usd(d.price)}</div>
      {gap && (
        <div className="tabular-nums" style={{ color: gap.over ? "#ff6b78" : "#5ce0a1" }}>
          {gap.text}
        </div>
      )}
    </div>
  );
}

// Comp price over time with the target max-buy as a dashed amber line. The
// Y domain always includes maxAllIn so the line is never clipped.
export default function CompTrendChart({
  comps,
  maxAllIn,
  className,
}: {
  comps: CompPoint[];
  maxAllIn: number | null;
  /** Height classes, e.g. "h-[150px]". */
  className: string;
}) {
  const reduced = useReducedMotion();
  const gid = `ct${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;

  if (comps.length === 0) {
    return <p className="text-[12px] text-ink-muted">No comps logged yet.</p>;
  }

  const data: Datum[] = sortChronological(comps).map((c) => ({
    observed_on: c.observed_on,
    price: Number(c.price),
  }));
  const domain = chartDomain(
    data.map((d) => d.price),
    maxAllIn,
  );

  return (
    <div className="min-w-0">
      <div className={className}>
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={data} margin={{ top: 14, right: 8, bottom: 0, left: 0 }}>
            <defs>
              <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stopColor={BLUE} stopOpacity={0.18} />
                <stop offset="1" stopColor={BLUE} stopOpacity={0} />
              </linearGradient>
            </defs>
            <XAxis
              dataKey="observed_on"
              tickFormatter={formatAxisDate}
              tick={TICK}
              tickLine={false}
              axisLine={{ stroke: "var(--color-line)" }}
              minTickGap={16}
            />
            <YAxis
              domain={domain}
              tickFormatter={formatAxisUsd}
              tick={TICK}
              tickLine={false}
              axisLine={false}
              width={48}
            />
            <Tooltip
              cursor={{ stroke: "var(--color-line)" }}
              content={(props) => (
                <CompTooltip
                  active={props.active}
                  payload={props.payload as ReadonlyArray<{ payload?: Datum }>}
                  maxAllIn={maxAllIn}
                />
              )}
            />
            {maxAllIn != null && (
              <ReferenceLine
                y={maxAllIn}
                stroke={AMBER}
                strokeDasharray="5 4"
                strokeWidth={1.5}
                label={{
                  value: `MAX ${wholeUsd(maxAllIn)}`,
                  position: "insideTopRight",
                  fill: AMBER,
                  fontFamily: MONO,
                  fontSize: 10.5,
                }}
              />
            )}
            <Area
              type="linear"
              dataKey="price"
              stroke={BLUE}
              strokeWidth={2}
              fill={`url(#${gid})`}
              dot={{ r: 3.5, fill: BLUE, stroke: BLUE }}
              activeDot={{ r: 5, fill: AMBER, stroke: AMBER }}
              isAnimationActive={!reduced}
            />
          </AreaChart>
        </ResponsiveContainer>
      </div>
      {comps.length === 1 && (
        <p className="mt-1.5 text-[11.5px] text-ink-muted">
          1 comp logged — add another to plot trend
        </p>
      )}
    </div>
  );
}
