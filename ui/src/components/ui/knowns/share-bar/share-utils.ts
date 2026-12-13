/** @registry part-of="share-bar" */
/** Five real hues (indigo, green, amber, red, sky) from the chart variables: grey would read as "other" or disabled. */
export const SHARE_COLORS = [
  "var(--chart-1, oklch(0.585 0.2 277))",
  "var(--chart-3, oklch(0.66 0.14 160))",
  "var(--chart-4, oklch(0.74 0.15 75))",
  "var(--chart-5, oklch(0.62 0.19 20))",
  "oklch(0.66 0.13 235)",
];

export interface ShareInput {
  key: string;
  label: string;
  value: number;
  /** Any CSS colour. Defaults to the chart palette (`--chart-1..5`). */
  color?: string;
}

export interface SharePart extends ShareInput {
  color: string;
  /** 0..1 of the total. */
  share: number;
  /** Where the part starts in the bar, 0..1. */
  start: number;
}

/** Parts with a positive, finite value, largest first (ties keep the order given), with colour, share and start. */
export function rankShares(items: ShareInput[]): { parts: SharePart[]; total: number } {
  const kept = items.map((item, i) => ({ item, i })).filter(({ item }) => Number.isFinite(item.value) && item.value > 0);
  const total = kept.reduce((sum, { item }) => sum + item.value, 0);
  kept.sort((a, b) => b.item.value - a.item.value || a.i - b.i);
  let start = 0;
  const parts = kept.map(({ item }, rank) => {
    const part: SharePart = {
      ...item,
      color: item.color ?? SHARE_COLORS[rank % SHARE_COLORS.length] ?? "currentColor",
      share: item.value / total,
      start,
    };
    start += part.share;
    return part;
  });
  return { parts, total };
}

/** "41%", "9.3%": one decimal under 10%, none above. */
export function percentText(share: number, locale?: string): string {
  const pct = share * 100;
  return new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: pct < 10 ? 1 : 0 }).format(share);
}

/** Delay in ms for part `rank`: at most four steps of 40ms, so a long list never trails. */
export const stagger = (rank: number, step = 40): number => Math.min(rank, 3) * step;

