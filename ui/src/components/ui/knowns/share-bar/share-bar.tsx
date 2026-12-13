"use client";
/** @registry name="share-bar" type="ui" title="Share bar" description="One bar of thin ticks that splits a total into parts, ranked largest first. Breakdown slides each part into its own row, Collapse plays it back, and pointing at a part reads its figure in the headline." */

import { useEffect, useId, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { cn, focusRing } from "@/ui/lib/knowns/utils";
import { AnimatedNumber } from "../animated-number";
import { Button } from "../button";
import { percentText, rankShares, stagger, type ShareInput, type SharePart } from "./share-utils";

export type { ShareInput } from "./share-utils";

export interface ShareBarProps {
  /** The parts. Zero, negative and non-finite values are left out. They are ranked largest first. */
  items: ShareInput[];
  /** Controlled: show each part in its own row. */
  expanded?: boolean;
  defaultExpanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  title?: ReactNode;
  /** Under the headline when nothing is pointed at. Default "Total". */
  caption?: ReactNode;
  /** Text for a value. Default: the locale's number format. */
  format?: (value: number) => string;
  locale?: string;
  className?: string;
}

const TICK = 20;
const ROW = 52;
const TRACK_Y = 24;

/** The headline figure: its digits roll when it changes, and are instant with reduced motion. */
function ShareTotal({ value, format }: { value: number; format: (n: number) => string }) {
  return <AnimatedNumber value={value} format={format} className="text-[26px] leading-none font-semibold tracking-tight tabular-nums" />;
}

const ticks = (color: string) => `repeating-linear-gradient(90deg, ${color} 0 2px, transparent 2px 5px)`;

export function ShareBar({ items, expanded: expandedProp, defaultExpanded = false, onExpandedChange, title, caption, format, locale, className }: ShareBarProps) {
  const id = useId();
  const [inner, setInner] = useState(defaultExpanded);
  const expanded = expandedProp ?? inner;
  const [active, setActive] = useState<string | null>(null);
  const [shown, setShown] = useState(false);
  const { parts, total } = useMemo(() => rankShares(items), [items]);
  const fmt = useMemo(() => format ?? ((n: number) => new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(n)), [format, locale]);
  const n = parts.length;

  // One reveal on mount: the ticks fade in, nothing else plays until the person asks.
  useEffect(() => {
    const raf = requestAnimationFrame(() => setShown(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  const toggle = () => {
    const next = !expanded;
    if (expandedProp === undefined) setInner(next);
    onExpandedChange?.(next);
  };

  const point = parts.find((p) => p.key === active);
  const headline = point ? point.value : total;
  const sub = point ? `${point.label} · ${percentText(point.share, locale)}` : (caption ?? "Total");
  const slide = "transition-transform duration-(--kn-dur-slow) ease-(--kn-ease-inout)";
  const fade = "transition-opacity duration-(--kn-dur-fast) ease-(--kn-ease-out)";

  return (
    <div data-slot="share-bar" data-expanded={expanded || undefined} className={cn("flex w-full flex-col gap-4 rounded-xl border border-border bg-card p-4 text-card-foreground", className)}>
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1.5">
          {title && <div className="truncate text-[12.5px] text-muted-foreground">{title}</div>}
          <ShareTotal value={headline} format={fmt} />
          <div className="truncate text-[12.5px] text-muted-foreground">{sub}</div>
        </div>
        {n > 1 && (
          <Button variant="secondary" size="sm" aria-expanded={expanded} aria-controls={`${id}-stage`} onClick={toggle}>
            {expanded ? "Collapse" : "Breakdown"}
          </Button>
        )}
      </div>

      {n > 0 && (
        <div id={`${id}-stage`} role="group" aria-label={typeof title === "string" ? title : "Share by part"} data-kn-m className="relative w-full" style={{ containerType: "inline-size" }}>
          <div style={{ height: TICK }} />
          <div className={cn("grid transition-[grid-template-rows] duration-(--kn-dur-slow) ease-(--kn-ease-inout)", expanded ? "grid-rows-[1fr]" : "grid-rows-[0fr]")}>
            <div className="overflow-hidden">
              <div style={{ height: n * ROW - TICK }} />
            </div>
          </div>
          {parts.map((p, rank) => (
            <Part key={p.key} part={p} rank={rank} expanded={expanded} shown={shown} dimmed={active !== null && active !== p.key} slide={slide} fade={fade} fmt={fmt} locale={locale} onPoint={setActive} />
          ))}
        </div>
      )}

      {/* A table ignores width: 1px, so sr-only on the table itself still widens the page; the wrapper collapses. */}
      <div className="sr-only">
        <table>
          <caption>{typeof title === "string" ? title : "Share by part"}</caption>
          <thead>
            <tr>
              <th scope="col">Part</th>
              <th scope="col">Value</th>
              <th scope="col">Share</th>
            </tr>
          </thead>
          <tbody>
            {parts.map((p) => (
              <tr key={p.key}>
                <th scope="row">{p.label}</th>
                <td>{fmt(p.value)}</td>
                <td>{percentText(p.share, locale)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Part({
  part,
  rank,
  expanded,
  shown,
  dimmed,
  slide,
  fade,
  fmt,
  locale,
  onPoint,
}: {
  part: SharePart;
  rank: number;
  expanded: boolean;
  shown: boolean;
  dimmed: boolean;
  slide: string;
  fade: string;
  fmt: (n: number) => string;
  locale?: string;
  onPoint: (key: string | null) => void;
}) {
  const y = rank * ROW + TRACK_Y;
  const delay = `${stagger(rank)}ms`;
  const vars = { "--sb-c": part.color, "--sb-w": part.share, "--sb-x": part.start } as CSSProperties;
  const pct = percentText(part.share, locale);
  return (
    <>
      <div aria-hidden="true" className={cn("pointer-events-none absolute top-0 left-0 flex w-full items-baseline justify-between gap-3 text-[13px]", fade, expanded ? "opacity-100" : "opacity-0")} style={{ transform: `translate3d(0, ${rank * ROW}px, 0)`, transitionDelay: expanded ? `${160 + stagger(rank)}ms` : "0ms" }}>
        <span className="min-w-0 truncate font-medium">{part.label}</span>
        <span className="shrink-0 text-muted-foreground tabular-nums">
          {fmt(part.value)} <span className="ml-1.5">{pct}</span>
        </span>
      </div>
      <div
        aria-hidden="true"
        className={cn("pointer-events-none absolute top-0 left-0 w-full", slide, fade, expanded ? "opacity-100" : "opacity-0")}
        style={{ ...vars, height: TICK, transform: `translate3d(0, ${y}px, 0)`, backgroundImage: ticks("color-mix(in oklab, var(--sb-c) 16%, transparent)"), transitionDelay: delay }}
      />
      <button
        type="button"
        aria-label={`${part.label}, ${fmt(part.value)}, ${pct}`}
        onPointerEnter={() => onPoint(part.key)}
        onPointerLeave={() => onPoint(null)}
        onFocus={() => onPoint(part.key)}
        onBlur={() => onPoint(null)}
        className={cn("absolute top-0 left-0 block cursor-default rounded-[1px] p-0 outline-none", focusRing, slide)}
        style={{
          ...vars,
          height: TICK,
          width: "max(2px, calc(var(--sb-w) * 100cqw))",
          transform: expanded ? `translate3d(0, ${y}px, 0)` : "translate3d(calc(var(--sb-x) * 100cqw), 0, 0)",
          transitionDelay: delay,
        }}
      >
        <span className={cn("block size-full", fade, shown ? (dimmed ? "opacity-30" : "opacity-100") : "opacity-0")} style={{ backgroundImage: ticks("var(--sb-c)") }} />
      </button>
    </>
  );
}

