"use client";
/** @registry name="agent-inbox" type="block" title="Agent inbox" description="One queue of everything agents are waiting on a person for: approvals, questions, diffs to review and failed runs, plus any kind you render yourself. List and detail panes, filters and groups, J/K/Enter/A/D/E/X keys, bulk actions, optimistic resolves with undo and a restore when the call fails. Controlled: you pass the items and answer onResolve." */

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { cn } from "@/ui/lib/knowns/utils";
import { MotionStyle, RowShell, useMotionList } from "@/ui/lib/knowns/motion";
import type { Actor, Approval } from "@/ui/lib/knowns/types";
import { ApprovalPrompt } from "../../approval-prompt/approval-prompt";
import { Button, type ButtonProps } from "../../button";
import { Empty } from "../../empty";
import { InlineDiff } from "../../diff/inline-diff";
import { Kbd } from "../../kbd";
import { RadioGroup } from "../../radio-group";
import { Select } from "../../select";
import { Sheet } from "../../sheet";
import { Textarea } from "../../textarea";
import { ToolCallCard } from "../../tool-call-card/tool-call-card";
import {
  ACTION_LABEL,
  KIND_LABEL,
  URGENCY_LABEL,
  actionsOf,
  ageText,
  batchText,
  buildSections,
  canQuick,
  filterItems,
  orderOf,
  pruneSelected,
  rowLabel,
  settle,
  step,
  toggleSelected,
  urgencyOf,
  type CustomInboxItem,
  type InboxAction,
  type InboxBatch,
  type InboxFilter,
  type InboxGroupBy,
  type InboxItem,
  type InboxKind,
  type InboxResolution,
  type InboxSection,
} from "./agent-inbox-utils";

export type { InboxAction, InboxGroupBy, InboxItem, InboxKind, InboxResolution, InboxUrgency, ApprovalInboxItem, QuestionInboxItem, DiffInboxItem, FailureInboxItem, CustomInboxItem } from "./agent-inbox-utils";
export { inboxFromApprovals, decisionOf } from "./agent-inbox-utils";

export interface AgentInboxProps {
  /** Everything waiting on a person. Controlled: remove an item here once its resolve went through. */
  items: InboxItem[];
  /**
   * Called when the person answers an item (after the undo window). Return a promise: the item has already left the list, and if the
   * promise rejects it comes back with an error line.
   */
  onResolve?: (item: InboxItem, resolution: InboxResolution) => Promise<unknown> | void;
  /** The item was opened (its unread dot cleared). */
  onRead?: (item: InboxItem) => void;
  /** Draws the detail of a `custom` item. `resolve` answers it like the built in buttons do. */
  renderItem?: (item: CustomInboxItem, ctx: { resolve: (resolution: InboxResolution) => void }) => ReactNode;
  /** How the list is grouped to start with. Default "none". */
  defaultGroupBy?: InboxGroupBy;
  /** How long a resolve waits for Undo before onResolve is called, in ms. 0 calls it at once and offers no undo. Default 5000. */
  undoMs?: number;
  /** Fixes the clock (tests, screenshots). Without it the ages tick every 30 seconds. */
  now?: number;
  /** Replaces the "nothing waiting" state. */
  empty?: ReactNode;
  /** Height of the block. Default 34rem. The panes scroll inside it. */
  className?: string;
}

/* ── Glyphs ── */

const G = ({ children }: { children: ReactNode }) => (
  <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
    {children}
  </svg>
);
const KIND_GLYPH: Record<InboxKind, ReactNode> = {
  approval: (
    <G>
      <path d="M8 1.8 3 3.7v3.7c0 3 2 5.3 5 6.8 3-1.5 5-3.8 5-6.8V3.7z" />
      <path d="m5.9 8 1.5 1.5L10.3 6.6" />
    </G>
  ),
  question: (
    <G>
      <circle cx="8" cy="8" r="6" />
      <path d="M6.3 6.4a1.8 1.8 0 1 1 2.5 1.7c-.5.3-.8.6-.8 1.2M8 11.3v.1" />
    </G>
  ),
  diff: (
    <G>
      <path d="M5 2.5v8M2.5 5 5 2.5 7.5 5M11 13.5v-8M8.5 11 11 13.5 13.5 11" />
    </G>
  ),
  failure: (
    <G>
      <path d="M8 2 14 13H2z" />
      <path d="M8 6.5v3M8 11.3v.1" />
    </G>
  ),
  custom: (
    <G>
      <rect x="2.5" y="3" width="11" height="10" rx="2" />
      <path d="M5.5 6.5h5M5.5 9.5h3" />
    </G>
  ),
};

/* ── Small hooks ── */

function useNow(fixed: number | undefined, every = 30000) {
  const [now, setNow] = useState(() => fixed ?? Date.now());
  useEffect(() => {
    if (fixed !== undefined) return;
    const t = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(t);
  }, [fixed, every]);
  return fixed ?? now;
}

/** Width of an element, so the block answers to its own size and not the window's. */
function useWide(ref: RefObject<HTMLElement | null>, at: number) {
  const [wide, setWide] = useState(true);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const read = () => {
      const w = el.getBoundingClientRect().width;
      setWide(w === 0 || w >= at); // unmeasured (hidden, or no layout): keep the wide layout
    };
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, at]);
  return wide;
}

const BREAKPOINT = 672;
const safeId = (s: string) => s.replace(/\s+/g, "_");

/* ── The block ── */

export function AgentInbox({ items, onResolve, onRead, renderItem, defaultGroupBy = "none", undoMs = 5000, now: nowProp, empty, className }: AgentInboxProps) {
  const uid = useId();
  const root = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  const wide = useWide(root, BREAKPOINT);
  const now = useNow(nowProp);

  const [filter, setFilter] = useState<InboxFilter>({});
  const [groupBy, setGroupBy] = useState<InboxGroupBy>(defaultGroupBy);
  const [active, setActive] = useState<string | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [read, setRead] = useState<ReadonlySet<string>>(new Set());
  const [batches, setBatches] = useState<InboxBatch[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [said, setSaid] = useState("");
  // The undo bar keeps its last text while it fades out.
  const [lastBar, setLastBar] = useState("");

  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const pending = useRef(new Map<number, InboxBatch>());
  const batchId = useRef(0);
  const onResolveRef = useRef(onResolve);
  useLayoutEffect(() => {
    onResolveRef.current = onResolve;
  });

  /* What is on screen. */
  const live = useMemo(() => items.filter((i) => !hidden.has(i.id)).map((i) => (i.unread && read.has(i.id) ? { ...i, unread: false } : i)), [items, hidden, read]);
  const shown = useMemo(() => filterItems(live, filter), [live, filter]);
  const sections = useMemo(() => buildSections(shown, groupBy), [shown, groupBy]);
  const order = useMemo(() => orderOf(sections), [sections]);
  const byId = useMemo(() => new Map(shown.map((i) => [i.id, i])), [shown]);
  const current = active && byId.has(active) ? active : (order[0] ?? null);
  const currentItem = current ? byId.get(current) : undefined;
  const optId = (id: string) => `${uid}-${safeId(id)}`;

  /* Housekeeping: forget what left. */
  const [prunedItems, setPrunedItems] = useState(items);
  if (prunedItems !== items) {
    setPrunedItems(items);
    const ids = new Set(items.map((i) => i.id));
    setHidden((h) => {
      const next = new Set([...h].filter((id) => ids.has(id)));
      return next.size === h.size ? h : next;
    });
    setSelected((s) => pruneSelected(s, ids));
  }
  // A selection keeps only rows that are on screen. Keyed by the row ids, not the array, so it settles in one pass.
  const orderKey = order.join("\u0000");
  const [prunedOrder, setPrunedOrder] = useState({ key: orderKey, size: selected.size });
  if (prunedOrder.key !== orderKey || prunedOrder.size !== selected.size) {
    setPrunedOrder({ key: orderKey, size: selected.size });
    if (selected.size && order.length) setSelected((s) => pruneSelected(s, new Set(order)));
  }

  /* Mark read when an item is open: the detail pane shows it, or the phone sheet does. */
  const openId = wide ? current : sheetOpen ? current : null;
  useEffect(() => {
    const it = openId ? byId.get(openId) : undefined;
    if (!it || !it.unread) return;
    // Marks it read together with the onRead call, once per opened item.
    const markRead = (item: InboxItem) => {
      setRead((r) => new Set(r).add(item.id));
      onRead?.(item);
    };
    markRead(it);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openId]);

  useEffect(() => {
    // Only scroll the active row into view while keyboard focus is inside the inbox, so mounting on a dashboard never yanks page scroll.
    if (current && root.current?.contains(document.activeElement)) {
      document.getElementById(optId(current))?.scrollIntoView?.({ block: "nearest" });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current]);

  /* New arrivals are announced once. */
  const seen = useRef<Set<string> | null>(null);
  useEffect(() => {
    const ids = new Set(items.map((i) => i.id));
    if (seen.current) {
      const fresh = items.filter((i) => !seen.current!.has(i.id));
      if (fresh.length === 1) setSaid(`New ${KIND_LABEL[fresh[0]!.kind].toLowerCase()} from ${fresh[0]!.agent}: ${fresh[0]!.title}`);
      else if (fresh.length > 1) setSaid(`${fresh.length} new items`);
    }
    seen.current = ids;
  }, [items]);

  /* The resolve queue: leave at once, call onResolve after the undo window, restore on failure. */
  const commit = useCallback((b: InboxBatch) => {
    pending.current.delete(b.id);
    const t = timers.current.get(b.id);
    if (t) clearTimeout(t);
    timers.current.delete(b.id);
    setBatches((all) => all.filter((x) => x.id !== b.id));
    for (const { item, resolution } of b.entries) {
      Promise.resolve()
        .then(() => onResolveRef.current?.(item, resolution))
        .catch(() => {
          setHidden((h) => {
            const next = new Set(h);
            next.delete(item.id);
            return next;
          });
          const msg = `Couldn't ${ACTION_LABEL[item.kind][resolution.action].toLowerCase()}: ${item.title}. It is back in the list.`;
          setError(msg);
          setSaid(msg);
        });
    }
  }, []);

  const resolveMany = useCallback(
    (entries: { item: InboxItem; resolution: InboxResolution }[]) => {
      if (!entries.length) return;
      const ids = new Set(entries.map((e) => e.item.id));
      setError(null);
      setActive((a) => settle(order, ids, a ?? current));
      setSelected((s) => pruneSelected(s, new Set([...s].filter((id) => !ids.has(id)))));
      setHidden((h) => new Set([...h, ...ids]));
      setSheetOpen(false);
      const b: InboxBatch = { id: ++batchId.current, entries };
      if (undoMs <= 0) {
        setSaid(batchText(b));
        commit(b);
        return;
      }
      pending.current.set(b.id, b);
      setBatches((all) => [...all, b]);
      setSaid(`${batchText(b)}. Press Z to undo.`);
      timers.current.set(b.id, setTimeout(() => commit(b), undoMs));
    },
    [commit, order, current, undoMs],
  );

  const undo = useCallback(() => {
    const b = [...pending.current.values()].pop();
    if (!b) return;
    const t = timers.current.get(b.id);
    if (t) clearTimeout(t);
    timers.current.delete(b.id);
    pending.current.delete(b.id);
    setBatches((all) => all.filter((x) => x.id !== b.id));
    setHidden((h) => {
      const next = new Set(h);
      b.entries.forEach((e) => next.delete(e.item.id));
      return next;
    });
    setActive(b.entries[0]!.item.id);
    setSaid(`Undone: ${batchText(b)}`);
  }, []);

  // Leaving the page must not drop a decision: send what is waiting.
  useEffect(
    () => () => {
      timers.current.forEach(clearTimeout);
      timers.current.clear();
      [...pending.current.values()].forEach((b) => {
        pending.current.delete(b.id);
        for (const { item, resolution } of b.entries) void Promise.resolve(onResolveRef.current?.(item, resolution)).catch(() => {});
      });
    },
    [],
  );

  const resolveOne = useCallback((item: InboxItem, resolution: InboxResolution) => resolveMany([{ item, resolution }]), [resolveMany]);

  /** What a key or the bulk bar acts on: the selection, else the open item. */
  const targets = (): InboxItem[] => (selected.size ? shown.filter((i) => selected.has(i.id)) : currentItem ? [currentItem] : []);
  const apply = (action: InboxAction) => {
    const list = targets();
    const ok = list.filter((i) => canQuick(i, action));
    if (ok.length) resolveMany(ok.map((item) => ({ item, resolution: { action } })));
    else if (list.length === 1 && list[0]!.kind === "question" && action === "approve") {
      if (!wide) setSheetOpen(true);
      setSaid("This question needs an answer. Type it in the detail pane.");
      requestAnimationFrame(() => detailRef.current?.querySelector<HTMLElement>("textarea,input")?.focus());
    }
  };

  const move = (dir: 1 | -1) => {
    const next = step(order, current, dir);
    if (!next) return;
    setActive(next);
    const it = byId.get(next);
    if (it) setSaid(rowLabel(it, order.indexOf(next), order.length, now));
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const t = e.target as HTMLElement;
    if (e.metaKey || e.ctrlKey || e.altKey || t.closest("input,textarea,select,[contenteditable='true']")) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const onList = t === listRef.current;
    if (k === "j" || (k === "ArrowDown" && onList)) move(1);
    else if (k === "k" || (k === "ArrowUp" && onList)) move(-1);
    else if (k === "Enter" && onList) {
      if (!current) return;
      if (wide) detailRef.current?.querySelector<HTMLElement>("textarea,input,button")?.focus();
      else setSheetOpen(true);
    } else if (k === "a") apply("approve");
    else if (k === "d") apply("deny");
    else if (k === "e") apply("done");
    else if (k === "x") {
      if (!current) return;
      setSelected((s) => toggleSelected(s, current));
    } else if (k === "z") undo();
    else if (k === "Escape" && selected.size) setSelected(new Set());
    else return;
    e.preventDefault();
  };

  const agents = useMemo(() => [...new Set(live.map((i) => i.agent))].sort(), [live]);
  const latest = batches[batches.length - 1];
  const latestText = latest ? batchText(latest) : null;
  if (latestText !== null && latestText !== lastBar) setLastBar(latestText);
  const sel = shown.filter((i) => selected.has(i.id));
  const eligible = (a: InboxAction) => sel.filter((i) => canQuick(i, a)).length;
  const activeFilters = [filter.agent, filter.kind, filter.urgency].filter(Boolean).length + (groupBy !== "none" ? 1 : 0);
  const activeIndex = current ? order.indexOf(current) : -1;

  const filterSelects = (
    <>
      <Select size="sm" aria-label="Filter by agent" value={filter.agent ?? ""} onChange={(e) => setFilter((f) => ({ ...f, agent: e.target.value || undefined }))} options={[{ value: "", label: "All agents" }, ...agents.map((a) => ({ value: a, label: a }))]} />
      <Select size="sm" aria-label="Filter by kind" value={filter.kind ?? ""} onChange={(e) => setFilter((f) => ({ ...f, kind: (e.target.value || undefined) as InboxKind | undefined }))} options={[{ value: "", label: "All kinds" }, ...(Object.keys(KIND_LABEL) as InboxKind[]).map((k) => ({ value: k, label: KIND_LABEL[k] }))]} />
      <Select size="sm" aria-label="Filter by urgency" value={filter.urgency ?? ""} onChange={(e) => setFilter((f) => ({ ...f, urgency: (e.target.value || undefined) as InboxFilter["urgency"] }))} options={[{ value: "", label: "Any urgency" }, { value: "high", label: URGENCY_LABEL.high }, { value: "normal", label: URGENCY_LABEL.normal }, { value: "low", label: URGENCY_LABEL.low }]} />
      <Select size="sm" aria-label="Group by" value={groupBy} onChange={(e) => setGroupBy(e.target.value as InboxGroupBy)} options={[{ value: "none", label: "No groups" }, { value: "agent", label: "By agent" }, { value: "kind", label: "By kind" }]} />
    </>
  );

  const detail = currentItem ? <Detail item={currentItem} now={now} resolve={(r) => resolveOne(currentItem, r)} renderItem={renderItem} /> : null;

  return (
    <div ref={root} onKeyDown={onKeyDown} className={cn("@container/inbox relative flex h-[34rem] min-w-0 flex-col overflow-hidden rounded-[14px] border bg-card text-foreground", className)}>
      <MotionStyle />
      <div className="flex min-h-0 flex-col gap-2 border-b px-3 py-2.5">
        {selected.size ? (
          <div className="flex min-h-7 flex-wrap items-center gap-1.5" role="toolbar" aria-label="Bulk actions">
            <span className="mr-1 text-[13px] font-medium tabular-nums">{selected.size} selected</span>
            <Button size="sm" variant="primary" disabled={!eligible("approve")} onClick={() => apply("approve")}>
              Approve
            </Button>
            <Button size="sm" variant="secondary" disabled={!eligible("deny")} onClick={() => apply("deny")}>
              Deny
            </Button>
            <Button size="sm" variant="ghost" disabled={!eligible("done")} onClick={() => apply("done")}>
              Done
            </Button>
            <span className="flex-1" />
            <Button size="sm" variant="quiet" onClick={() => setSelected(new Set(order))}>
              Select all
            </Button>
            <Button size="sm" variant="quiet" onClick={() => setSelected(new Set())}>
              Clear
            </Button>
          </div>
        ) : (
          <div className="flex min-h-7 flex-wrap items-center gap-x-2 gap-y-2">
            <h2 className="mr-1 text-[14px] font-semibold tracking-tight">Inbox</h2>
            <span className="rounded-full bg-muted px-1.5 text-[11.5px] font-medium tabular-nums text-muted-foreground">{live.length}</span>
            <span className="flex-1" />
            <div className="hidden gap-2 @lg/inbox:flex">
              {filterSelects}
            </div>
            <Button size="sm" variant="secondary" className="@lg/inbox:hidden" onClick={() => setFilterOpen(true)} aria-haspopup="dialog">
              Filter{activeFilters ? ` (${activeFilters})` : ""}
            </Button>
          </div>
        )}
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 @2xl/inbox:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
        <div className="relative min-h-0 min-w-0">
          <div
            ref={listRef}
            role="listbox"
            tabIndex={0}
            aria-label="Waiting on you"
            aria-multiselectable="true"
            aria-activedescendant={current ? optId(current) : undefined}
            className="group/list h-full overflow-y-auto overscroll-contain py-1 outline-none @2xl/inbox:border-r"
          >
            {order.length ? (
              <InboxList key={`${filter.agent}|${filter.kind}|${filter.urgency}|${groupBy}`} sections={sections} groupBy={groupBy} current={current} selected={selected} now={now} optId={optId} anySelected={selected.size > 0} onOpen={(id) => { setActive(id); if (!wide) setSheetOpen(true); }} onToggle={(id) => setSelected((s) => toggleSelected(s, id))} />
            ) : live.length ? (
              <Empty size="sm" title="Nothing matches" description="Clear a filter to see the rest." actions={<Button size="sm" variant="secondary" onClick={() => setFilter({})}>Clear filters</Button>} />
            ) : (
              (empty ?? <Empty size="sm" icon={KIND_GLYPH.approval} title="Nothing is waiting on you" description="When an agent needs an answer, an approval or a review, it lands here." />)
            )}
          </div>
      {/* Undo bar. Always mounted so the live text is stable; it only fades. */}
      <div className={cn("pointer-events-none absolute inset-x-2 bottom-2 flex justify-center transition-opacity duration-(--kn-dur-fast) ease-(--kn-ease-out)", latest ? "opacity-100" : "opacity-0")} aria-hidden={!latest || undefined}>
        <div className={cn("flex max-w-full items-center gap-3 rounded-[12px] bg-foreground py-1.5 pr-1.5 pl-3.5 text-[13px] text-background shadow-lg", latest && "pointer-events-auto")}>
          <span className="min-w-0 truncate">{lastBar}</span>
          <button type="button" tabIndex={latest ? 0 : -1} onClick={undo} className={cn("inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[8px] px-2.5 font-medium text-background underline-offset-2 hover:bg-background/15", "focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-background")}>
            Undo
            <Kbd size="sm" className="border-background/30 bg-transparent text-background/80">
              Z
            </Kbd>
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" className="absolute inset-x-2 bottom-2 flex items-center gap-3 rounded-[12px] bg-red-600 py-2 pr-2 pl-3.5 text-[13px] text-white shadow-lg dark:bg-red-700">
          <span className="min-w-0 flex-1">{error}</span>
          <button type="button" onClick={() => setError(null)} className="inline-flex h-7 shrink-0 items-center rounded-[8px] px-2.5 font-medium hover:bg-white/15 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-white">
            Dismiss
          </button>
        </div>
      )}

        </div>
        {wide && (
          <div ref={detailRef} className="min-h-0 min-w-0 overflow-y-auto" aria-label="Detail" role="region">
            {detail ?? <Empty size="sm" title="Pick an item" description="Use J and K to move, Enter to open." />}
          </div>
        )}
      </div>

      <Sheet open={filterOpen} onOpenChange={setFilterOpen} side="bottom" title="Filter" footer={<div className="flex w-full items-center gap-2"><Button variant="primary" onClick={() => setFilterOpen(false)}>Show {order.length} {order.length === 1 ? "item" : "items"}</Button><Button variant="ghost" disabled={!activeFilters} onClick={() => { setFilter({}); setGroupBy("none"); }}>Clear all</Button></div>}>
        {filterOpen && <div className="grid gap-3 [&_select]:w-full">{filterSelects}</div>}
      </Sheet>

      {!wide && (
        <Sheet open={sheetOpen} onOpenChange={setSheetOpen} side="bottom" title={currentItem ? currentItem.title : "Detail"} bodyClassName="px-0 py-0" footer={currentItem && hasFooter(currentItem) ? <ActionRow item={currentItem} resolve={(r) => resolveOne(currentItem, r)} /> : undefined}>
          <div ref={detailRef}>{detail}</div>
        </Sheet>
      )}

      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {said}
      </div>
      <span className="sr-only">{activeIndex >= 0 ? `Item ${activeIndex + 1} of ${order.length}.` : ""} Keys: J and K move, Enter opens, A approves, D denies, E marks done, X selects, Z undoes.</span>
    </div>
  );
}

/* ── The list ── */

function InboxList({ sections, groupBy, current, selected, now, optId, anySelected, onOpen, onToggle }: { sections: InboxSection[]; groupBy: InboxGroupBy; current: string | null; selected: ReadonlySet<string>; now: number; optId: (id: string) => string; anySelected: boolean; onOpen: (id: string) => void; onToggle: (id: string) => void }) {
  const flat = useMemo(() => sections.flatMap((s) => s.items.map((item) => ({ item, group: s.key, label: s.label }))), [sections]);
  const rows = useMotionList(flat, (r) => r.item.id);
  const total = flat.length;
  // A group label goes above the first row of each group that is not on its way out.
  const heads: boolean[] = [];
  let prev: string | null = null;
  for (const row of rows) {
    heads.push(groupBy !== "none" && !row.exiting && row.item.group !== prev);
    if (!row.exiting) prev = row.item.group;
  }
  return (
    <>
      {rows.map((row, n) => {
        const { item, label } = row.item;
        const head = heads[n];
        const isActive = item.id === current;
        const isSel = selected.has(item.id);
        return (
          <div key={row.key}>
            {head && <div data-inbox-group="" className="sticky top-0 z-[1] bg-card px-3.5 pt-2.5 pb-1 text-[11.5px] font-medium tracking-wide text-muted-foreground uppercase">{label}</div>}
            <RowShell row={row} as="div" id={optId(item.id)} role="option" aria-selected={isSel} aria-label={rowLabel(item, n, total, now)} data-active={isActive || undefined} data-unread={item.unread || undefined} onClick={() => onOpen(item.id)} innerClassName={cn("group/row relative mx-1.5 flex cursor-default items-start gap-2.5 rounded-[10px] px-2 py-2 transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out)", isActive ? "bg-[color-mix(in_srgb,var(--muted)_80%,transparent)] group-focus-visible/list:outline-solid group-focus-visible/list:outline-2 group-focus-visible/list:-outline-offset-2 group-focus-visible/list:outline-ring" : "hover:bg-[color-mix(in_srgb,var(--muted)_45%,transparent)]")}>
              <span
                aria-hidden="true"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggle(item.id);
                }}
                className={cn("mt-px grid size-5 shrink-0 place-items-center rounded-[6px] text-muted-foreground", isSel || anySelected ? "bg-transparent" : "")}
              >
                <span className={cn("grid size-4 place-items-center rounded-[5px] border transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out)", isSel ? "border-transparent bg-[color:var(--kn-accent,var(--primary))] text-[color:var(--kn-accent-foreground,var(--primary-foreground))]" : cn("bg-background", anySelected ? "" : "hidden group-hover/row:grid"))}>
                  {isSel && (
                    <svg viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="m2.5 6.2 2.2 2.2 4.8-4.8" />
                    </svg>
                  )}
                </span>
                <span className={cn(isSel || anySelected ? "hidden" : "group-hover/row:hidden")}>{KIND_GLYPH[item.kind]}</span>
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-2">
                  <span className={cn("min-w-0 flex-1 truncate text-[13.5px] leading-snug", item.unread ? "font-semibold text-foreground" : "font-normal text-muted-foreground")}>{item.title}</span>
                  <span className="flex shrink-0 items-center gap-1.5 text-[12px] tabular-nums text-muted-foreground">
                    {urgencyOf(item) === "high" && <span aria-hidden="true" className="size-1.5 rounded-full bg-red-500" />}
                    {ageText(item.createdAt, now)}
                  </span>
                </span>
                <span className="block truncate text-[12.5px] text-muted-foreground">
                  {item.agent}
                  {item.summary ? ` · ${item.summary}` : ""}
                </span>
              </span>
            </RowShell>
          </div>
        );
      })}
    </>
  );
}

/* ── The detail ── */

/** A button with its key at the right, after the usual gap. The key hint is for people with a keyboard: touch screens do not show it. */
function KeyButton({ keyName, tone, children, ...rest }: { keyName: string; tone?: "inverse"; children: ReactNode } & Omit<ButtonProps, "iconRight" | "children">) {
  return (
    <Button {...rest} aria-keyshortcuts={keyName} iconRight={<Kbd size="sm" tone={tone} className="pointer-coarse:hidden">{keyName.toUpperCase()}</Kbd>}>
      {children}
    </Button>
  );
}

/** Whether the detail needs the footer band: only when it carries the main answers. An approval has its own buttons, so its Done goes in the header. */
const hasFooter = (item: InboxItem) => item.kind !== "approval" && actionsOf(item).some((a) => a !== "done");

function ActionRow({ item, resolve }: { item: InboxItem; resolve: (r: InboxResolution) => void }) {
  const allowed = actionsOf(item);
  return (
    <div className="flex w-full flex-wrap items-center gap-2">
      {item.kind !== "question" && allowed.includes("approve") && (
        <KeyButton keyName="a" tone="inverse" variant="primary" onClick={() => resolve({ action: "approve" })}>
          {ACTION_LABEL[item.kind].approve}
        </KeyButton>
      )}
      {allowed.includes("deny") && (
        <KeyButton keyName="d" variant="secondary" onClick={() => resolve({ action: "deny" })}>
          {ACTION_LABEL[item.kind].deny}
        </KeyButton>
      )}
      <KeyButton keyName="e" variant="ghost" onClick={() => resolve({ action: "done" })}>
        Done
      </KeyButton>
    </div>
  );
}

function QuestionBody({ item, resolve }: { item: Extract<InboxItem, { kind: "question" }>; resolve: (r: InboxResolution) => void }) {
  const [choice, setChoice] = useState<string | undefined>();
  const [text, setText] = useState("");
  const choices = item.choices ?? [];
  const allowText = item.allowText ?? !choices.length;
  const answer = text.trim() || choice || "";
  const send = () => answer && resolve({ action: "approve", answer });
  return (
    <div className="flex flex-col gap-3">
      <p className="text-[14px] leading-relaxed">{item.prompt}</p>
      {choices.length > 0 && <RadioGroup aria-label="Your answer" variant="card" size="sm" value={choice} onValueChange={setChoice} options={choices.map((c) => ({ value: c, label: c }))} />}
      {allowText && <Textarea aria-label={choices.length ? "Or write your own answer" : "Your answer"} placeholder={choices.length ? "Or write your own answer" : "Type your answer"} value={text} onChange={(e) => setText(e.target.value)} rows={3} onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); } }} />}
      <div>
        <Button variant="primary" disabled={!answer} onClick={send} iconRight={allowText ? <Kbd size="sm" tone="inverse" className="pointer-coarse:hidden">⌘↵</Kbd> : undefined}>
          Send answer
        </Button>
      </div>
    </div>
  );
}

function Detail({ item, now, resolve, renderItem }: { item: InboxItem; now: number; resolve: (r: InboxResolution) => void; renderItem?: AgentInboxProps["renderItem"] }) {
  const actor: Actor = { id: "agent", type: "agent", label: item.agent };
  const tool: Actor = { id: "tool", type: "tool", label: item.kind === "failure" ? item.tool : "tool" };
  let body: ReactNode;
  if (item.kind === "approval") {
    const a: Approval = { id: item.id, actor: "agent", title: item.title, detail: item.detail, task: item.task, requestedAt: item.createdAt };
    body = <ApprovalPrompt approvals={[a]} actors={[actor]} history={0} live={false} onDecision={(_, d) => resolve({ action: d === "approved" ? "approve" : "deny" })} />;
  } else if (item.kind === "question") body = <QuestionBody key={item.id} item={item} resolve={resolve} />;
  else if (item.kind === "diff") body = <InlineDiff path={item.path} before={item.before} after={item.after} patch={item.patch} />;
  else if (item.kind === "failure")
    body = <ToolCallCard variant="card" actors={[actor, tool]} now={now} span={{ id: item.id, from: "agent", to: "tool", startedAt: item.startedAt ?? item.createdAt, endedAt: item.createdAt, outcome: "failure", summary: item.title, input: item.input, error: item.error }} name={item.tool} />;
  else body = renderItem ? renderItem(item, { resolve }) : item.summary ? <p className="text-[14px] leading-relaxed text-muted-foreground">{item.summary}</p> : null;

  return (
    <article className="flex min-h-full flex-col gap-4 p-4" aria-label={item.title}>
      <header className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px] text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            {KIND_GLYPH[item.kind]}
            {KIND_LABEL[item.kind]}
          </span>
          {item.kind !== "approval" && (
            <>
              <span aria-hidden="true">·</span>
              <span>{item.agent}</span>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">{ageText(item.createdAt, now) === "just now" ? "just now" : `${ageText(item.createdAt, now)} ago`}</span>
            </>
          )}
          {urgencyOf(item) === "high" && <span className="rounded-full bg-red-500/10 px-2 text-[11.5px] font-medium text-red-700 dark:text-red-300">Urgent</span>}
          {!hasFooter(item) && (
            <span className="ml-auto">
              <KeyButton keyName="e" size="xs" variant="ghost" onClick={() => resolve({ action: "done" })}>
                Done
              </KeyButton>
            </span>
          )}
        </div>
        {item.kind !== "approval" && <h3 className="text-[16px] leading-snug font-semibold tracking-tight">{item.title}</h3>}
        {item.task && item.kind !== "approval" && <p className="text-[12.5px] text-muted-foreground">{item.task}</p>}
      </header>
      <div className="min-w-0 flex-1">{body}</div>
      {hasFooter(item) && (
        <div data-inbox-footer="" className="sticky bottom-0 -mx-4 -mb-4 hidden border-t bg-card px-4 py-3 @2xl/inbox:block">
          <ActionRow item={item} resolve={resolve} />
        </div>
      )}
    </article>
  );
}

export default AgentInbox;

