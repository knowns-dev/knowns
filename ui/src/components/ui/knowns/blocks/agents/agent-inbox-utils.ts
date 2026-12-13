/** @registry part-of="agent-inbox" */
/** Pure logic of the agent inbox: item model, filters, groups, keyboard order, selection, the resolve queue and the screen-reader text. No React. */
import type { Actor, Approval } from "@/ui/lib/knowns/types";

export type InboxKind = "approval" | "question" | "diff" | "failure" | "custom";
export type InboxUrgency = "high" | "normal" | "low";
export type InboxAction = "approve" | "deny" | "done";
export type InboxGroupBy = "none" | "agent" | "kind";

export interface InboxBase {
  id: string;
  /** The agent that is waiting. */
  agent: string;
  /** One line: what it wants. */
  title: string;
  /** A second muted line in the list. */
  summary?: string;
  /** Epoch ms. The age in the list counts from it. */
  createdAt: number;
  /** Default "normal". High sorts first and shows a red mark (never colour alone: the word is in the row's label). */
  urgency?: InboxUrgency;
  /** Show the unread dot. Opening the item clears it on screen and calls onRead. */
  unread?: boolean;
  /** The task or run it belongs to, shown in the detail header. */
  task?: string;
}
export interface ApprovalInboxItem extends InboxBase {
  kind: "approval";
  /** The command, message or request body to read before deciding. */
  detail?: string;
}
export interface QuestionInboxItem extends InboxBase {
  kind: "question";
  prompt: string;
  choices?: string[];
  /** A free text box next to (or instead of) the choices. Default true when there are no choices. */
  allowText?: boolean;
}
export interface DiffInboxItem extends InboxBase {
  kind: "diff";
  path: string;
  before?: string;
  after?: string;
  /** A unified diff, instead of before and after. */
  patch?: string;
}
export interface FailureInboxItem extends InboxBase {
  kind: "failure";
  /** The tool that failed. */
  tool: string;
  error: string;
  input?: unknown;
  /** Epoch ms of the attempt. Default createdAt. */
  startedAt?: number;
}
export interface CustomInboxItem extends InboxBase {
  kind: "custom";
  /** Which of the three answers it takes. Default: only Done. */
  actions?: InboxAction[];
  /** Anything the custom renderer needs. */
  data?: unknown;
}
export type InboxItem = ApprovalInboxItem | QuestionInboxItem | DiffInboxItem | FailureInboxItem | CustomInboxItem;

/** What the person did. `answer` is the text or choice of a question. */
export interface InboxResolution {
  action: InboxAction;
  answer?: string;
}

export const KIND_LABEL: Record<InboxKind, string> = { approval: "Approval", question: "Question", diff: "Review", failure: "Failed run", custom: "Request" };
export const URGENCY_LABEL: Record<InboxUrgency, string> = { high: "Urgent", normal: "Normal", low: "Low" };
const RANK: Record<InboxUrgency, number> = { high: 0, normal: 1, low: 2 };

/** The words on the buttons, per kind. approve is the main action (key A), deny the other one (key D). */
export const ACTION_LABEL: Record<InboxKind, Record<InboxAction, string>> = {
  approval: { approve: "Approve", deny: "Deny", done: "Done" },
  question: { approve: "Send answer", deny: "Skip", done: "Done" },
  diff: { approve: "Accept", deny: "Request changes", done: "Done" },
  failure: { approve: "Retry", deny: "Skip", done: "Done" },
  custom: { approve: "Approve", deny: "Deny", done: "Done" },
};
/** The past tense, for the undo bar and the announcements. */
export const ACTION_DONE: Record<InboxKind, Record<InboxAction, string>> = {
  approval: { approve: "Approved", deny: "Denied", done: "Marked done" },
  question: { approve: "Answered", deny: "Skipped", done: "Marked done" },
  diff: { approve: "Accepted", deny: "Changes requested", done: "Marked done" },
  failure: { approve: "Retrying", deny: "Skipped", done: "Marked done" },
  custom: { approve: "Approved", deny: "Denied", done: "Marked done" },
};

export const urgencyOf = (i: InboxItem): InboxUrgency => i.urgency ?? "normal";

/** The actions an item accepts. Done is always there. */
export function actionsOf(item: InboxItem): InboxAction[] {
  if (item.kind === "custom") return Array.from(new Set<InboxAction>([...(item.actions ?? []), "done"]));
  return ["approve", "deny", "done"];
}

/** Whether a keyboard shortcut or a bulk bar may apply the action without more input. A question needs its answer first, so it takes only Skip and Done in bulk. */
export function canQuick(item: InboxItem, action: InboxAction): boolean {
  if (!actionsOf(item).includes(action)) return false;
  return !(item.kind === "question" && action === "approve");
}

/** "just now", "42s", "7m", "3h", "2d". Ticks as `now` moves. */
export function ageText(createdAt: number, now: number): string {
  const s = Math.max(0, Math.round((now - createdAt) / 1000));
  if (s < 10) return "just now";
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

export interface InboxFilter {
  agent?: string;
  kind?: InboxKind;
  urgency?: InboxUrgency;
}

export function filterItems(items: readonly InboxItem[], f: InboxFilter): InboxItem[] {
  return items.filter((i) => (!f.agent || i.agent === f.agent) && (!f.kind || i.kind === f.kind) && (!f.urgency || urgencyOf(i) === f.urgency));
}

/** Urgent first, then newest first. A stable sort, so equal items keep their order. */
export function sortItems(items: readonly InboxItem[]): InboxItem[] {
  return items.map((item, n) => ({ item, n })).sort((a, b) => RANK[urgencyOf(a.item)] - RANK[urgencyOf(b.item)] || b.item.createdAt - a.item.createdAt || a.n - b.n).map((x) => x.item);
}

export interface InboxSection {
  key: string;
  label: string;
  items: InboxItem[];
}

/** Sorted items in sections. "none" gives one section without a label. Sections keep the order their first item has. */
export function buildSections(items: readonly InboxItem[], groupBy: InboxGroupBy): InboxSection[] {
  const sorted = sortItems(items);
  if (groupBy === "none") return sorted.length ? [{ key: "all", label: "", items: sorted }] : [];
  const out: InboxSection[] = [];
  for (const item of sorted) {
    const key = groupBy === "agent" ? item.agent : item.kind;
    const label = groupBy === "agent" ? item.agent : KIND_LABEL[item.kind];
    const at = out.find((s) => s.key === key);
    if (at) at.items.push(item);
    else out.push({ key, label, items: [item] });
  }
  return out;
}

/** The ids in the order they are on screen: what J and K walk. */
export const orderOf = (sections: readonly InboxSection[]): string[] => sections.flatMap((s) => s.items.map((i) => i.id));

/** The id one step from `from` (J is +1, K is -1), stopping at the ends. With nothing active it starts at the top. */
export function step(order: readonly string[], from: string | null | undefined, dir: 1 | -1): string | null {
  if (!order.length) return null;
  const at = from ? order.indexOf(from) : -1;
  if (at < 0) return order[0] as string;
  return order[Math.min(order.length - 1, Math.max(0, at + dir))] as string;
}

/** Where the active row goes when `id` leaves: the next one down, else the one above, else nothing. */
export function settle(order: readonly string[], gone: ReadonlySet<string>, active: string | null): string | null {
  if (!active || !gone.has(active)) return active;
  const at = order.indexOf(active);
  for (let i = at + 1; i < order.length; i++) if (!gone.has(order[i] as string)) return order[i] as string;
  for (let i = at - 1; i >= 0; i--) if (!gone.has(order[i] as string)) return order[i] as string;
  return null;
}

export function toggleSelected(selected: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(selected);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

/** Drop ids that are no longer in the list. Returns the same set when nothing changed. */
export function pruneSelected(selected: ReadonlySet<string>, ids: ReadonlySet<string>): ReadonlySet<string> {
  let changed = false;
  const next = new Set<string>();
  selected.forEach((id) => (ids.has(id) ? next.add(id) : (changed = true)));
  return changed ? next : selected;
}

/** One group of resolutions the person made together (one key press, or one bulk action). They share an undo. */
export interface InboxBatch {
  id: number;
  entries: { item: InboxItem; resolution: InboxResolution }[];
}

/** "Approved Deploy to staging" or "Approved 3 items". */
export function batchText(b: InboxBatch): string {
  const first = b.entries[0];
  if (!first) return "";
  const kinds = new Set(b.entries.map((e) => `${e.item.kind}:${e.resolution.action}`));
  if (b.entries.length === 1) return `${ACTION_DONE[first.item.kind][first.resolution.action]}: ${first.item.title}`;
  const same = kinds.size === 1;
  return same ? `${ACTION_DONE[first.item.kind][first.resolution.action]} ${b.entries.length} items` : `Resolved ${b.entries.length} items`;
}

/** The line a screen reader hears when the active row changes: position, kind, agent, title, urgency and age. */
export function rowLabel(item: InboxItem, index: number, total: number, now: number): string {
  const urgent = urgencyOf(item) === "high" ? ", urgent" : "";
  return `${KIND_LABEL[item.kind]} from ${item.agent}: ${item.title}${urgent}${item.unread ? ", unread" : ""}, ${ageText(item.createdAt, now)}${ageText(item.createdAt, now) === "just now" ? "" : " ago"}, ${index + 1} of ${total}`;
}

/**
 * Approvals of an agent run as inbox items, pending ones only. With `useAgentSnapshot(run)`:
 * `inboxFromApprovals(snap.approvals, snap.actors)`, and `onResolve` emits `approval.resolve` (see {@link decisionOf}).
 */
export function inboxFromApprovals(approvals: readonly Approval[], actors: readonly Actor[] = []): ApprovalInboxItem[] {
  const label = (id: string) => actors.find((a) => a.id === id)?.label ?? id;
  return approvals.filter((a) => !a.decision).map((a) => ({ id: a.id, kind: "approval" as const, agent: label(a.actor), title: a.title, detail: a.detail, task: a.task, createdAt: a.requestedAt, unread: true }));
}

/** The run decision for an inbox resolution, or undefined when it is not one (done). */
export function decisionOf(r: InboxResolution): "approved" | "denied" | undefined {
  return r.action === "approve" ? "approved" : r.action === "deny" ? "denied" : undefined;
}

