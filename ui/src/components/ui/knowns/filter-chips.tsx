"use client";
/** @registry name="filter-chips" type="ui" title="Filter Chips" description="A standalone, fully controlled filter bar: a chip per field showing field, operator and values, an operator menu on the chip, inputs by type (options, numbers, dates, last N days), match all or match any, and a shareable query string. It filters nothing itself, so the value can live in the URL or on the server." */
/**
 * FilterChips edits a filter value and nothing else: no rows, no counting, no data filtering. Every field is one chip
 * in a fixed place. Empty, it is a ghost "+ Field" that opens the field's menu; with a value it reads
 * "Field · operator · values", with the operator a small menu on the chip and a clear button. `collapsed` (or a
 * narrow container, with "auto") folds the ghosts into one "+ Filter" menu. Chips are in the tab order; Backspace or
 * Delete on a focused chip clears it.
 *
 * The value is either the original `Record<fieldId, string[]>` or a `FilterQuery` (operator per field, match all or
 * any). A record keeps producing a record while the query a record cannot say is not used, so existing callers need
 * no change. The value shape and the pure helpers live in ./filter-chips-utils and are re-exported here.
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { cn, focusRing } from "@/ui/lib/knowns/utils";
import { Avatar, AvatarGroup } from "./avatar";
import { Button } from "./button";
import { filterOptions, toggleValue } from "./combobox";
import { Input } from "./input";
import { Menu, MenuCheck, matchIndex, nextIndex } from "./menu";
import { Popover } from "./popover";
import {
  cleanQuery,
  conditionLabel,
  conditionValueText,
  fieldType,
  isComplete,
  isFilterQuery,
  newCondition,
  opLabel,
  opsFor,
  toLegacy,
  toQuery,
  VALUE_OPS,
  valuesText,
  type FilterCondition,
  type FilterFieldLike,
  type FilterInput,
  type FilterOp,
  type FilterQuery,
  type FilterValue,
} from "./filter-chips-utils";

export * from "./filter-chips-utils";

export interface FilterOption {
  value: string;
  label: string;
  /** A glyph before the label. */
  icon?: ReactNode;
  /** A photo URL, or your own avatar node (a person, an agent). Shown in the menu and stacked on the chip. */
  avatar?: string | ReactNode;
  /** Extra words the search matches, e.g. an email. */
  keywords?: string;
}

export interface FilterField extends Omit<FilterFieldLike, "options"> {
  /** A glyph before the label on the chip and in the "+ Filter" menu. */
  icon?: ReactNode;
  /** The choices of an enum, multi or ordinal field. Date, number and boolean fields need none. */
  options?: FilterOption[];
  /** Several values at once. Default true; false picks one and closes the menu. */
  multiple?: boolean;
  /** What two or more values are called on the chip: "people" reads "Assignee · is any of · 2 people". Default "selected". */
  plural?: string;
}

export type { FilterCondition, FilterFieldType, FilterInput, FilterOp, FilterQuery, FilterValue } from "./filter-chips-utils";

export interface FilterChipsProps<V extends FilterInput = FilterInput> {
  fields: FilterField[];
  /** A record or a query. The kind you pass in is the kind onChange gets back, unless the query needs an operator a record cannot say. */
  value: V;
  onChange: (next: V) => void;
  /** true: one "+ Filter" menu instead of a ghost chip per field. "auto" (default): folds when the container is narrow or there are many fields. false: always chips. */
  collapsed?: boolean | "auto";
  /** Show a search box in a menu with more options than this. Default 8. */
  searchFrom?: number;
  /** Label of the "+ Filter" button. Default "Filter". */
  addLabel?: string;
  /** Show the match all / match any switch once two conditions are set. Default true. */
  matchToggle?: boolean;
  className?: string;
  "aria-label"?: string;
}

/* ── The original record helpers (unchanged, still exported for callers and tests) ── */

/** A record without empty entries, without fields that are not in `fields` and without values their options do not have. */
export function cleanValue(fields: FilterField[], value: FilterValue): FilterValue {
  const out: FilterValue = {};
  for (const f of fields) {
    const have = new Set((f.options ?? []).map((o) => o.value));
    const kept = (value[f.id] ?? []).filter((v) => have.has(v));
    if (kept.length) out[f.id] = kept;
  }
  return out;
}

/** A record with `id` set to `values`; an empty list removes the field. */
export function withField(value: FilterValue, id: string, values: string[]): FilterValue {
  const rest: FilterValue = { ...value };
  delete rest[id];
  return values.length ? { ...rest, [id]: values } : rest;
}

/** Fields that currently have a value, in `fields` order. */
export function activeFields<F extends Pick<FilterField, "id">>(fields: F[], value: FilterValue): F[] {
  return fields.filter((f) => (value[f.id]?.length ?? 0) > 0);
}

/** The values of a field that still exist among its options (a stale id from a URL is ignored). */
export function knownValues(field: FilterField, value: FilterValue): string[] {
  const have = new Set((field.options ?? []).map((o) => o.value));
  return (value[field.id] ?? []).filter((v) => have.has(v));
}

/** Chip text for a record field: the option's label for one value, "N plural" for more. */
export function summaryText(field: FilterField, values: string[]): string {
  return valuesText(field, values);
}

/** The name a record chip shows and says: "Status is Done", "Assignee is 2 people". */
export function chipName(field: FilterField, values: string[]): string {
  return `${field.label} is ${summaryText(field, values)}`;
}

/** A container this narrow, or this many empty fields, makes "auto" fold the ghosts into one menu. */
export const COLLAPSE_BELOW = 520;
export const COLLAPSE_FIELDS = 5;
export const shouldCollapse = (mode: boolean | "auto", width: number, empty: number) => (mode === "auto" ? (width > 0 && width < COLLAPSE_BELOW) || empty > COLLAPSE_FIELDS : mode);

/* ── Pieces ── */

const PlusGlyph = () => (
  <svg viewBox="0 0 16 16" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" className="size-3.5">
    <path d="M8 3.5v9M3.5 8h9" />
  </svg>
);
const CrossGlyph = () => (
  <svg viewBox="0 0 16 16" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" className="size-3">
    <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
  </svg>
);
const CaretGlyph = () => (
  <svg viewBox="0 0 16 16" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" className="size-3">
    <path d="m4.5 6.5 3.5 3.5 3.5-3.5" />
  </svg>
);
const SearchGlyph = () => (
  <svg viewBox="0 0 16 16" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" className="size-3.5">
    <circle cx="7" cy="7" r="4" />
    <path d="m10 10 3 3" />
  </svg>
);

function Lead({ o, size = "xs" }: { o: FilterOption; size?: "xs" | "sm" }) {
  if (typeof o.avatar === "string") return <Avatar label={o.label} src={o.avatar} size={size} shape="circle" decorative />;
  if (o.avatar) return <span className="flex-none">{o.avatar}</span>;
  if (o.icon) return <span aria-hidden className="grid size-4 flex-none place-items-center text-muted-foreground [&_svg]:size-4">{o.icon}</span>;
  return null;
}

interface FieldPanelProps {
  field: FilterField;
  condition: FilterCondition;
  searchFrom: number;
  /** A changed bound, or any other part of the condition. */
  onPatch: (patch: Partial<FilterCondition>) => void;
  onToggle: (value: string) => void;
  /** Picking a bound or yes or no closes the panel. */
  onClose: () => void;
}

/** The menu of one field: optional search, then check rows. Arrows, Home, End, Space, Enter and typeahead work on the rows. */
function FieldPanel({ field, selected, replace, searchFrom, onToggle }: { field: FilterField; selected: string[]; replace: boolean; searchFrom: number; onToggle: (value: string) => void }) {
  const [query, setQuery] = useState("");
  const options = field.options ?? [];
  const searchable = options.length > searchFrom;
  const shown = useMemo(() => filterOptions(field.options ?? [], query), [field.options, query]);
  const firstSelected = shown.findIndex((o) => selected.includes(o.value));
  const [cur, setCur] = useState(Math.max(0, firstSelected));
  const rows = useRef<(HTMLElement | null)[]>([]);
  const search = useRef<HTMLInputElement>(null);
  const typed = useRef({ text: "", at: 0 });
  const listId = useId();
  const multiple = !replace && field.multiple !== false;
  const at = Math.min(cur, Math.max(0, shown.length - 1));

  const focusRow = (i: number) => {
    setCur(i);
    rows.current[i]?.focus({ preventScroll: false });
  };

  const onListKey = (e: ReactKeyboardEvent) => {
    const i = Number((e.target as HTMLElement).dataset.index ?? at);
    const items = shown.map(() => ({ disabled: false }));
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusRow(nextIndex(items, i, 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (i === 0 && searchable) search.current?.focus();
      else focusRow(nextIndex(items, i, -1));
    } else if (e.key === "Home") {
      e.preventDefault();
      focusRow(0);
    } else if (e.key === "End") {
      e.preventDefault();
      focusRow(shown.length - 1);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      const o = shown[i];
      if (o) onToggle(o.value);
    } else if (!searchable && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const now = Date.now();
      const t = typed.current;
      t.text = now - t.at > 700 ? e.key : t.text + e.key;
      t.at = now;
      const j = matchIndex(shown.map((o) => ({ label: o.label })), i, t.text);
      if (j >= 0) focusRow(j);
    }
  };

  return (
    <div className="flex w-60 flex-col gap-1 p-1.5">
      {searchable && (
        <Input
          ref={search}
          size="sm"
          icon={<SearchGlyph />}
          aria-label={`Search ${field.label}`}
          aria-controls={listId}
          placeholder={`Search ${field.label.toLowerCase()}`}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setCur(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" && shown.length) {
              e.preventDefault();
              focusRow(Math.max(0, firstSelected));
            }
          }}
        />
      )}
      <ul id={listId} role="listbox" aria-label={field.label} aria-multiselectable={multiple || undefined} onKeyDown={onListKey} className="flex max-h-64 flex-col gap-0.5 overflow-auto">
        {shown.map((o, i) => {
          const on = selected.includes(o.value);
          return (
            <li
              key={o.value}
              ref={(el) => {
                rows.current[i] = el;
              }}
              role="option"
              aria-selected={on}
              data-index={i}
              tabIndex={i === at ? 0 : -1}
              onClick={() => onToggle(o.value)}
              onFocus={() => setCur(i)}
              className={cn("flex cursor-pointer items-center gap-2 rounded-[7px] px-2 py-1.5 text-[13px] outline-none", "transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) motion-reduce:transition-none", "hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-ring/60")}
            >
              <Lead o={o} />
              <span className="min-w-0 flex-1 truncate">{o.label}</span>
              {on && <MenuCheck className="size-3.5 flex-none text-[color:var(--kn-accent,var(--primary))]" />}
            </li>
          );
        })}
        {shown.length === 0 && <li role="presentation" className="px-2 py-3 text-center text-[12.5px] text-muted-foreground">No matches</li>}
      </ul>
    </div>
  );
}

/** A number bound for gte / lte / eq / between. Typing is local; Enter or leaving the field commits, so a result is not asked for on every keystroke. */
function NumberPanel({ condition, onCommit }: { condition: FilterCondition; onCommit: (patch: Partial<FilterCondition>) => void }) {
  const [from, setFrom] = useState(condition.from ?? "");
  const [to, setTo] = useState(condition.to ?? "");
  const id = useId();
  const commit = () => {
    if (condition.op === "lte" || condition.op === "before") onCommit({ to: to.trim() || undefined });
    else if (condition.op === "between") onCommit({ from: from.trim() || undefined, to: to.trim() || undefined });
    else onCommit({ from: from.trim() || undefined });
  };
  const onKey = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      commit();
    }
  };
  const label = (text: string) => <span className="text-[11.5px] font-medium text-muted-foreground">{text}</span>;
  return (
    <div className="flex w-60 flex-col gap-2 p-2">
      {condition.op === "between" ? (
        <div className="flex items-end gap-2">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <label htmlFor={`${id}-from`}>{label("From")}</label>
            <Input id={`${id}-from`} size="sm" type="number" inputMode="decimal" value={from} onChange={(e) => setFrom(e.target.value)} onBlur={commit} onKeyDown={onKey} />
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <label htmlFor={`${id}-to`}>{label("To")}</label>
            <Input id={`${id}-to`} size="sm" type="number" inputMode="decimal" value={to} onChange={(e) => setTo(e.target.value)} onBlur={commit} onKeyDown={onKey} />
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-v`}>{label(condition.op === "lte" ? "At most" : condition.op === "eq" ? "Value" : "At least")}</label>
          <Input id={`${id}-v`} size="sm" type="number" inputMode="decimal" value={condition.op === "lte" ? to : from} onChange={(e) => (condition.op === "lte" ? setTo : setFrom)(e.target.value)} onBlur={commit} onKeyDown={onKey} />
        </div>
      )}
    </div>
  );
}

/** A date bound, or a relative window for "in the last". Dates are ISO (YYYY-MM-DD) in the value and in the field. */
function DatePanel({ field, condition, onCommit }: { field: FilterField; condition: FilterCondition; onCommit: (patch: Partial<FilterCondition>) => void }) {
  const id = useId();
  if (condition.op === "last") {
    const n = condition.n ?? 7;
    const unit = condition.unit === "week" ? "week" : "day";
    return (
      <div className="flex w-60 flex-col gap-2 p-2">
        <div className="flex items-end gap-2">
          <div className="flex w-16 flex-col gap-1">
            <label htmlFor={`${id}-n`} className="text-[11.5px] font-medium text-muted-foreground">
              Last
            </label>
            <Input id={`${id}-n`} size="sm" type="number" min={1} inputMode="numeric" value={String(n)} onChange={(e) => onCommit({ n: Number(e.target.value) || 0 })} />
          </div>
          <div role="group" aria-label={`${field.label} window`} className="inline-flex h-7 items-center gap-0.5 rounded-[8px] bg-secondary p-0.5 shadow-[0_0_0_1px_color-mix(in_srgb,var(--foreground)_10%,transparent)]">
            {(["day", "week"] as const).map((u) => (
              <button
                key={u}
                type="button"
                aria-pressed={unit === u}
                onClick={() => onCommit({ unit: u })}
                className={cn("h-6 rounded-[6px] px-2 text-[12px] font-medium", unit === u ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground", "transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) motion-reduce:transition-none", focusRing)}
              >
                {u === "day" ? "Days" : "Weeks"}
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }
  if (condition.op === "empty" || condition.op === "not_empty") {
    return <p className="w-60 px-2 py-2 text-[12.5px] text-muted-foreground">No value needed. {condition.op === "empty" ? `${field.label} is blank.` : `${field.label} has a value.`}</p>;
  }
  const two = condition.op === "between";
  return (
    <div className="flex w-60 flex-col gap-2 p-2">
      <div className={cn("flex gap-2", two ? "items-end" : "flex-col")}>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <label htmlFor={`${id}-from`} className="text-[11.5px] font-medium text-muted-foreground">
            {two ? "From" : condition.op === "before" ? "Before" : "After"}
          </label>
          <Input
            id={`${id}-from`}
            size="sm"
            type="date"
            value={(condition.op === "before" ? condition.to : condition.from) ?? ""}
            onChange={(e) => onCommit(two ? { from: e.target.value || undefined } : condition.op === "before" ? { to: e.target.value || undefined } : { from: e.target.value || undefined })}
          />
        </div>
        {two && (
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <label htmlFor={`${id}-to`} className="text-[11.5px] font-medium text-muted-foreground">
              To
            </label>
            <Input id={`${id}-to`} size="sm" type="date" value={condition.to ?? ""} onChange={(e) => onCommit({ to: e.target.value || undefined })} />
          </div>
        )}
      </div>
    </div>
  );
}

/** What a chip says after the field name: avatars (stacked from two) when the options have them, then the values. */
function Summary({ field, values }: { field: FilterField; values: string[] }) {
  const options = field.options ?? [];
  const picked = values.map((v) => options.find((o) => o.value === v)).filter((o): o is FilterOption => Boolean(o));
  const photos = picked.filter((o) => typeof o.avatar === "string");
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      {photos.length === 1 && picked.length === 1 && <Lead o={photos[0]!} />}
      {photos.length > 1 && photos.length === picked.length && (
        <span aria-hidden="true" className="flex">
          <AvatarGroup size="xs" max={3} label={valuesText(field, values)}>
            {photos.map((o) => (
              <Avatar key={o.value} label={o.label} src={o.avatar as string} />
            ))}
          </AvatarGroup>
        </span>
      )}
      <span className="truncate">{valuesText(field, values)}</span>
    </span>
  );
}

const MatchGlyph = ({ any }: { any: boolean }) => (
  <svg viewBox="0 0 16 16" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" className="size-3.5">
    {any ? <path d="M3.5 4.5v7M12.5 4.5v7M6 8h4" /> : <path d="M5.5 3.5v9M10.5 3.5v9" />}
  </svg>
);

/* ── FilterChips ── */

export function FilterChips<V extends FilterInput = FilterInput>({
  fields,
  value,
  onChange,
  collapsed = "auto",
  searchFrom = 8,
  addLabel = "Filter",
  matchToggle = true,
  className,
  "aria-label": label = "Filters",
}: FilterChipsProps<V>) {
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [pending, setPending] = useState<FilterCondition | null>(null);
  const [width, setWidth] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const chips = useRef(new Map<string, HTMLButtonElement | null>());

  useEffect(() => {
    const el = root.current;
    if (!el || collapsed !== "auto" || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, [collapsed]);

  const query = useMemo(() => toQuery(fields, value), [fields, value]);
  const recordKind = !isFilterQuery(value);
  const byId = useMemo(() => new Map(fields.map((f) => [f.id, f])), [fields]);
  const shown = useMemo(() => (pending ? [...query.conditions.filter((c) => !(c.field === pending.field && c.op === pending.op)), pending] : query.conditions), [query, pending]);
  const activeIds = new Set(shown.map((c) => c.field));
  const empty = fields.filter((f) => !activeIds.has(f.id)).length;
  const fold = shouldCollapse(collapsed, width, empty);

  const emit = (next: FilterQuery) => {
    const clean = cleanQuery(fields, next);
    const legacy = recordKind ? toLegacy(clean) : null;
    onChange((legacy ?? clean) as V);
  };

  /** Put a condition in place of the field's condition with `fromOp`. Incomplete conditions stay local until they can filter. */
  const apply = (field: FilterField, fromOp: FilterOp | null, cond: FilterCondition) => {
    const rest = query.conditions.filter((c) => !(c.field === field.id && (fromOp === null ? false : c.op === fromOp)));
    if (isComplete(field, cond)) {
      setPending(null);
      emit({ ...query, conditions: [...rest, cond] });
      return true;
    }
    setPending(cond);
    if (rest.length !== query.conditions.length) emit({ ...query, conditions: rest });
    return false;
  };

  const close = (fieldId: string) => {
    setOpenKey(null);
    setPending((p) => (p && p.field === fieldId ? null : p));
  };

  const openField = (field: FilterField, cond: FilterCondition) => {
    setOpenKey(`${field.id}\u0000${cond.op}`);
    if (isComplete(field, cond)) {
      setPending(null);
      if (!query.conditions.some((c) => c.field === field.id && c.op === cond.op)) emit({ ...query, conditions: [...query.conditions, cond] });
    } else setPending(cond);
  };

  const changeOp = (field: FilterField, current: FilterCondition | undefined, op: FilterOp) => {
    const next: FilterCondition = { field: field.id, op };
    const wasValue = current && VALUE_OPS.includes(current.op);
    if (VALUE_OPS.includes(op) && wasValue) next.values = current.values;
    if (op === "eq" || op === "gte" || op === "after") next.from = current?.from ?? current?.to ?? (wasValue ? current.values?.[0] : undefined);
    if (op === "lte" || op === "before") next.to = current?.to ?? current?.from ?? (wasValue ? current.values?.[0] : undefined);
    if (op === "between") {
      next.from = current?.from;
      next.to = current?.to;
    }
    if (op === "last") {
      next.n = current?.n ?? 7;
      next.unit = current?.unit ?? "day";
    }
    // A field keeps one condition in the bar: the operator menu replaces it.
    apply(field, current?.op ?? null, next);
    setOpenKey(`${field.id}\u0000${op}`);
  };

  const toggleValueFor = (field: FilterField, cond: FilterCondition, v: string, closeAfter: () => void) => {
    const had = cond.values ?? [];
    if (cond.op === "is" || field.multiple === false) {
      apply(field, cond.op, { ...cond, values: had.includes(v) ? [] : [v] });
      closeAfter();
      return;
    }
    const next = cond.op === "has_all" ? (had.includes(v) ? had.filter((x) => x !== v) : [...had, v]) : toggleValue(had, v);
    apply(field, cond.op, { ...cond, values: next });
  };

  const clear = (field: FilterField, op?: FilterOp) => {
    setPending((p) => (p && p.field === field.id && (!op || p.op === op) ? null : p));
    if (openKey?.startsWith(`${field.id}\u0000`)) setOpenKey(null);
    emit({ ...query, conditions: query.conditions.filter((c) => !(c.field === field.id && (!op || c.op === op))) });
    requestAnimationFrame(() => (chips.current.get(field.id)?.isConnected ? chips.current.get(field.id) : add.current)?.focus());
  };

  const menuItems = fields.filter((f) => !activeIds.has(f.id)).map((f) => ({ id: f.id, label: f.label, icon: f.icon }));

  return (
    <div ref={root} role="group" aria-label={label} className={cn("flex flex-wrap items-center gap-2", className)}>
      {fields.map((field) => {
        const conditions = shown.filter((c) => c.field === field.id);
        if (conditions.length === 0) {
          if (fold) return null;
          const ghost = (
            <Button
              key={field.id}
              ref={(el) => {
                chips.current.set(field.id, el);
              }}
              size="sm"
              variant="ghost"
              icon={<PlusGlyph />}
              aria-label={`Add ${field.label} filter`}
              onClick={() => openField(field, newCondition(field))}
              className="max-w-64 border border-dashed text-muted-foreground"
            >
              {field.label}
            </Button>
          );
          return (
            <span key={field.id} className="inline-flex animate-[kn-fade-in_var(--kn-dur-fast)_var(--kn-ease-out)_both] items-center motion-reduce:animate-none">
              {ghost}
            </span>
          );
        }
        return (
          <span key={field.id} className="inline-flex animate-[kn-fade-in_var(--kn-dur-fast)_var(--kn-ease-out)_both] items-center motion-reduce:animate-none">
            {conditions.map((cond, i) => {
              const drafting = openKey === `${field.id}\u0000${cond.op}`;
              const complete = isComplete(field, cond);
              const values = cond.values ?? [];
              const hasPhotos = VALUE_OPS.includes(cond.op) && values.some((v) => typeof (field.options ?? []).find((o) => o.value === v)?.avatar === "string");
              const valueText = conditionValueText(field, cond);
              const closePanel = () => close(field.id);
              return (
                <span key={cond.op} className="inline-flex items-center">
                  <Popover
                    aria-label={`${field.label} filter`}
                    open={drafting}
                    className="p-0!"
                    onOpenChange={(o) => {
                      if (o) setOpenKey(`${field.id}\u0000${cond.op}`);
                      else closePanel();
                    }}
                    trigger={
                      <Button
                        ref={(el) => {
                          if (i === 0) chips.current.set(field.id, el);
                        }}
                        size="sm"
                        variant="secondary"
                        icon={field.icon}
                        onKeyDown={(e: ReactKeyboardEvent) => {
                          if (e.key === "Backspace" || e.key === "Delete") {
                            e.preventDefault();
                            clear(field, cond.op);
                          }
                        }}
                        className={cn("max-w-64 rounded-r-none border-r-0", i > 0 && "rounded-l-none border-l-0", !complete && "text-muted-foreground")}
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          {hasPhotos && valueText ? (
                            <>
                              <span className="truncate">{`${field.label} · ${opLabel(cond.op, values.length)} · `}</span>
                              <Summary field={field} values={values} />
                            </>
                          ) : (
                            <span className="truncate">{conditionLabel(field, cond)}</span>
                          )}
                        </span>
                      </Button>
                    }
                  >
                    <PanelBody key={cond.op} field={field} condition={cond} searchFrom={searchFrom} onPatch={(patch) => apply(field, cond.op, { ...cond, ...patch })} onToggle={(v) => toggleValueFor(field, cond, v, closePanel)} onClose={closePanel} />
                  </Popover>
                  {opsFor(field).length > 1 && (
                    <Menu
                      aria-label={`${field.label} operator`}
                      role="menu"
                      items={opsFor(field).map((op) => ({ id: op, label: opLabel(op, 2), kind: "radio" as const, checked: cond.op === op }))}
                      onSelect={(item) => changeOp(field, cond, item.id as FilterOp)}
                      trigger={
                        <Button size="sm" variant="secondary" aria-label={`${field.label} operator, ${opLabel(cond.op, (cond.values ?? []).length)}`} className="rounded-none border-x-0 px-1.5 text-muted-foreground">
                          <CaretGlyph />
                        </Button>
                      }
                    />
                  )}
                  <button
                    type="button"
                    aria-label={`Clear ${field.label} filter`}
                    onClick={() => clear(field, cond.op)}
                    className={cn(
                      "inline-flex h-7 w-7 items-center justify-center rounded-r-[8px] bg-secondary text-muted-foreground shadow-[0_0_0_1px_color-mix(in_srgb,var(--foreground)_14%,transparent)]",
                      "transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:text-foreground motion-reduce:transition-none pointer-coarse:h-9 pointer-coarse:w-9",
                      focusRing,
                    )}
                  >
                    <CrossGlyph />
                  </button>
                </span>
              );
            })}
          </span>
        );
      })}
      {fold && menuItems.length > 0 && (
        <Menu
          aria-label={`Add a ${addLabel.toLowerCase()}`}
          items={menuItems}
          onSelect={(item) => {
            const field = byId.get(item.id);
            if (field) openField(field, newCondition(field));
          }}
          trigger={
            <Button ref={add} size="sm" variant="ghost" icon={<PlusGlyph />} className="border border-border border-dashed text-muted-foreground">
              {addLabel}
            </Button>
          }
        />
      )}
      {matchToggle && shown.length >= 2 && (
        <div role="group" aria-label="Match" className="inline-flex h-7 items-center gap-0.5 rounded-[8px] bg-secondary p-0.5 shadow-[0_0_0_1px_color-mix(in_srgb,var(--foreground)_10%,transparent)] pointer-coarse:h-9">
          {(["all", "any"] as const).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={query.match === m}
              onClick={() => emit({ ...query, match: m })}
              className={cn(
                "inline-flex h-6 items-center gap-1 rounded-[6px] px-2 text-[12px] font-medium",
                query.match === m ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                "transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) motion-reduce:transition-none pointer-coarse:h-8",
                focusRing,
              )}
            >
              <MatchGlyph any={m === "any"} />
              {m === "all" ? "Match all" : "Match any"}
            </button>
          ))}
        </div>
      )}
      {shown.length >= 2 && (
        <Button size="sm" variant="quiet" onClick={() => emit({ ...query, conditions: [] })}>
          Clear all
        </Button>
      )}
    </div>
  );
}

/** The inputs under a chip, by the field's type and the chosen operator. */
function PanelBody({ field, condition, searchFrom, onPatch, onToggle, onClose }: FieldPanelProps) {
  const type = fieldType(field);
  const options = field.options ?? [];

  if (type === "number") return <NumberPanel key={condition.op} condition={condition} onCommit={onPatch} />;
  if (type === "date") return <DatePanel key={condition.op} field={field} condition={condition} onCommit={onPatch} />;

  if (type === "boolean" && options.length === 0) {
    const current = condition.values?.[0] === "false" ? "false" : "true";
    return <FieldPanel field={{ ...field, multiple: false, options: [{ value: "true", label: "Yes" }, { value: "false", label: "No" }] }} selected={condition.values?.length ? [current] : []} replace searchFrom={searchFrom} onToggle={onToggle} />;
  }

  if (condition.op === "empty" || condition.op === "not_empty") {
    return <p className="w-60 px-2 py-2 text-[12.5px] text-muted-foreground">No value needed. {condition.op === "empty" ? `${field.label} is blank.` : `${field.label} has a value.`}</p>;
  }

  if (condition.op === "gte" || condition.op === "lte") {
    const bound = condition.op === "gte" ? condition.from : condition.to;
    return (
      <FieldPanel
        field={{ ...field, multiple: false }}
        selected={bound ? [bound] : []}
        replace
        searchFrom={searchFrom}
        onToggle={(v) => {
          onPatch(condition.op === "gte" ? { from: v } : { to: v });
          onClose();
        }}
      />
    );
  }

  return <FieldPanel field={field} selected={condition.values ?? []} replace={false} searchFrom={searchFrom} onToggle={onToggle} />;
}
