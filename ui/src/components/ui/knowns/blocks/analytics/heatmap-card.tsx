"use client";
/** @registry name="heatmap-card" type="block" title="Heatmap card" description="A card around the heatmap grid: a title, a headline total with its change, and a period switch where each range carries its own data and change. Pointing at or focusing a cell rings it, brightens its row and column labels and swaps the headline to that cell's value, which rolls with the number. Switching the period fades the cells in once; nothing plays on first render or with reduced motion." */

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { AnimatedNumber } from "../../animated-number";
import { Heatmap, type HeatActive, type HeatValue } from "../../heatmap/heatmap";
import { SegmentedControl } from "../../segmented-control";
import { EASE, MOTION, TickNumber, prefersReducedMotion } from "@/ui/lib/knowns/motion";
import { cn } from "@/ui/lib/knowns/utils";

export interface HeatmapPeriod {
  /** Stable id, e.g. "7d". */
  id: string;
  /** The text on the switch, e.g. "7 days". */
  label: string;
  /** values[row][column] for this period. */
  values: HeatValue[][];
  /** The change against the period before, as a fraction: 0.082 is +8.2%. */
  delta: number;
  /** The line under the headline total for this period, e.g. "runs in the last 7 days". */
  caption?: string;
}

export interface HeatmapCardProps {
  title: string;
  /** A small mark before the title (an icon, 16px). */
  icon?: ReactNode;
  rows: string[];
  columns: string[];
  periods: HeatmapPeriod[];
  /** Controlled period id. Leave it out to let the card keep it. */
  period?: string;
  defaultPeriod?: string;
  onPeriodChange?: (id: string) => void;
  /** The thing counted, shown after the headline number: "runs". */
  unit?: string;
  /** A value as text for the headline, the legend and screen readers. Default: grouped integers. */
  format?: (n: number) => string;
  /** The line shown while a cell is active: "Tue 14:00". `columnEnd` is the last column of a merged cell (narrow containers merge columns); equal to `column` for a single one. Default "row, column" or "row, first to last". */
  cellLabel?: (row: string, column: string, columnEnd: string) => string;
  /** Fit a narrow card: merge every `bucket` columns under `below` px so the whole range shows without scrolling. Default: pairs under 480 px, a label every 3 buckets. Pass false to keep every column. */
  narrow?: { bucket: number; below?: number; columnLabelEvery?: number } | false;
  /** "down" when a fall is good news (cost, errors): the change turns green when it drops. Default "up". */
  goodWhen?: "up" | "down";
  /** Show only every nth column label. Default 1. */
  columnLabelEvery?: number;
  /** Names the grid for assistive tech. Default: the title. */
  gridLabel?: string;
  className?: string;
}

const PERCENT: Intl.NumberFormatOptions = { style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1, signDisplay: "exceptZero" };
const grouped = (n: number) => new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(Math.round(n));

const Arrow = ({ up }: { up: boolean }) => (
  <svg aria-hidden="true" viewBox="0 0 12 12" className={cn("size-3 flex-none", !up && "rotate-180")}>
    <path d="M6 9.5V2.5M3 5.5l3-3 3 3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

/** The sum of every finite value in a grid. */
export function totalOf(values: readonly (readonly HeatValue[])[]): number {
  let sum = 0;
  for (const row of values) for (const v of row) if (typeof v === "number" && Number.isFinite(v)) sum += v;
  return sum;
}

export function HeatmapCard({ title, icon, rows, columns, periods, period: periodProp, defaultPeriod, onPeriodChange, unit = "", format = grouped, cellLabel = (r, c, end) => (end === c ? `${r}, ${c}` : `${r}, ${c} to ${end}`), narrow = { bucket: 2, columnLabelEvery: 3 }, goodWhen = "up", columnLabelEvery = 1, gridLabel, className }: HeatmapCardProps) {
  const uid = useId();
  const [kept, setKept] = useState(defaultPeriod ?? periods[0]?.id ?? "");
  const id = periodProp ?? kept;
  const current = periods.find((p) => p.id === id) ?? periods[0];
  const [cell, setCell] = useState<HeatActive | null>(null);
  const total = useMemo(() => (current ? totalOf(current.values) : 0), [current]);
  const picked = cell ? cell.value : null;
  const showing = typeof picked === "number" && Number.isFinite(picked);
  const headline = showing ? (picked as number) : total;
  const delta = current?.delta ?? 0;
  const shown = Math.abs(delta) < 0.0005 ? 0 : delta;
  const good = shown === 0 ? null : goodWhen === "up" ? shown > 0 : shown < 0;

  // A period switch fades the new cells in once. The data is already the new data; only the opacity catches up.
  const body = useRef<HTMLDivElement>(null);
  const lastId = useRef(id);
  useEffect(() => {
    if (lastId.current === id) return;
    lastId.current = id;
    setCell(null);
    const el = body.current;
    if (!el || prefersReducedMotion() || typeof el.animate !== "function") return;
    const a = el.animate([{ opacity: 0.2 }, { opacity: 1 }], { duration: MOTION.base, easing: EASE.out });
    return () => a.cancel();
  }, [id]);

  if (!current) return null;
  const line = showing && cell ? cellLabel(rows[cell.row] ?? "", columns[cell.from] ?? "", columns[cell.to] ?? "") : current.caption;
  const text = `${format(headline)}${unit ? ` ${unit}` : ""}`;

  return (
    <section aria-labelledby={`${uid}-title`} className={cn("w-full rounded-2xl border border-border bg-card p-5 text-card-foreground shadow-xs", className)}>
      <div className="flex items-center gap-2.5">
        {icon && (
          <span aria-hidden="true" className="grid size-8 flex-none place-items-center rounded-[9px] bg-muted text-foreground/80 [&_svg]:size-4">
            {icon}
          </span>
        )}
        <h3 id={`${uid}-title`} className="min-w-0 flex-1 text-[14px] leading-tight font-medium">
          {title}
        </h3>
        <SegmentedControl
          size="sm"
          aria-label="Period"
          value={current.id}
          onValueChange={(v) => {
            if (periodProp === undefined) setKept(v);
            onPeriodChange?.(v);
          }}
          options={periods.map((p) => ({ value: p.id, label: p.label }))}
        />
      </div>

      <div className="mt-5 flex items-end gap-2.5">
        <span className="sr-only" aria-live="polite" aria-atomic="true">
          {text}
        </span>
        <span aria-hidden="true" className="inline-flex items-baseline gap-2">
          <TickNumber value={headline} format={format} className="text-[36px] leading-none font-semibold tracking-tight" />
          {unit && <span className="text-[13px] text-muted-foreground">{unit}</span>}
        </span>
        <span
          className={cn(
            "mb-1 ml-auto inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[12.5px] font-medium",
            good === null ? "bg-muted text-muted-foreground" : good ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-400" : "bg-red-500/12 text-red-700 dark:text-red-400",
            showing && "invisible",
          )}
          aria-hidden={showing || undefined}
        >
          {good !== null && <Arrow up={shown > 0} />}
          <AnimatedNumber value={shown} format={PERCENT} />
        </span>
      </div>
      <p className="mt-1.5 min-h-[18px] text-[12.5px] leading-snug text-muted-foreground">{line}</p>

      <div ref={body} className="mt-4 [--hm-bg:var(--hm-card-bg,var(--card))]">
        <Heatmap label={gridLabel ?? title} rows={rows} columns={columns} values={current.values} format={format} columnLabelEvery={columnLabelEvery} narrow={narrow || undefined} onActiveChange={setCell} />
      </div>
    </section>
  );
}

export default HeatmapCard;

