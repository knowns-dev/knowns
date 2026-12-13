"use client";
/** @registry name="approval-prompt" type="ui" title="Approval prompt" description="Requests waiting for a human decision with a preview and Approve / Deny." */

import { useEffect, useState, type ReactNode } from "react";
import type { Actor, Approval, ApprovalDecision } from "@/ui/lib/knowns/types";
import { useAgentSnapshot, type AgentRun } from "@/ui/lib/knowns/run";
import { actorColors, rootAgent } from "@/ui/lib/knowns/status";
import { actorIcon } from "@/ui/lib/knowns/icons/actor-icon";
import { MOTION, MotionStyle, RowShell, prefersReducedMotion } from "@/ui/lib/knowns/motion";
import { Button } from "../button";
import { CodeBlock } from "../code-block/code-block";

export interface ApprovalPromptProps {
  /** With a run, decisions are emitted to it as `approval.resolve`. */
  run?: AgentRun;
  approvals?: Approval[];
  actors?: Actor[];
  /** Called on every decision (with or without a run). */
  onDecision?: (approval: Approval, decision: ApprovalDecision) => void;
  /** Adds an Edit button between Deny and Approve: the person changes the proposal before deciding. Called with the request; Edit does not resolve it. */
  onEdit?: (approval: Approval) => void;
  /** How many resolved requests to keep listed under the pending ones. Default 3. */
  history?: number;
  /** Rendered when nothing is waiting and there is no history. Default: nothing. */
  empty?: ReactNode;
  /** Announce new requests to screen readers (an sr-only aria-live region). Default true; turn it off for demos that ask on a timer. */
  live?: boolean;
  /** Shows that button in its pressed state (scaled to .97), for a scripted demo that decides for the visitor; the real press already scales the same way. */
  pressed?: ApprovalDecision;
  /** Replaces the code block under the title: a diff, a cost line, any node. */
  renderDetail?: (approval: Approval) => ReactNode;
  /** How `detail` reads: "code" (a command, a diff, JSON) in a code block, or "text" (a reason in sentences, such as why a refund) as a paragraph. Default "code". */
  detailAs?: "code" | "text";
  /** The words on the card, for another language or another verb ("Decline" instead of "Deny"). */
  labels?: Partial<ApprovalPromptLabels>;
  /** The clock the "ago" times are read against. Leave it out for the wall clock; a replay passes its own. */
  now?: number;
  className?: string;
}

export interface ApprovalPromptLabels {
  approve: string;
  deny: string;
  edit: string;
  /** After the asker's name: "Writer wants to". */
  wantsTo: string;
  approved: string;
  denied: string;
  /** The region's name for screen readers. Give each prompt its own when a page shows more than one. */
  region: string;
}

export const APPROVAL_PROMPT_LABELS: ApprovalPromptLabels = { approve: "Approve", deny: "Deny", edit: "Edit", wantsTo: "wants to", approved: "Approved", denied: "Denied", region: "Approvals" };

const cn = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

function ago(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago`;
}

interface MotionBook {
  prev: Map<string, Approval>;
  entering: Set<string>;
  decided: Set<string>;
  fresh: Set<string>;
  leaving: Map<string, Approval>;
}

/**
 * Updates the motion book for this render and returns a copy of what to play. The book lives across renders (the
 * approvals are rebuilt on every render, so it cannot be state compared in render); only its `prev` is written after commit.
 */
function trackMotion(book: { current: MotionBook | null }, pending: Approval[], approvals: Approval[]) {
  if (!book.current) book.current = { prev: new Map(pending.map((a) => [a.id, a])), entering: new Set(), decided: new Set(), fresh: new Set(), leaving: new Map() };
  const mo = book.current;
  const ids = new Set(pending.map((a) => a.id));
  const resolvedIds = new Set(approvals.filter((a) => a.decision).map((a) => a.id));
  const replaced = [...mo.prev.keys()].some((id) => !ids.has(id) && !resolvedIds.has(id));
  for (const a of pending) if (!mo.prev.has(a.id) && !replaced && mo.prev.size + mo.leaving.size > 0) mo.entering.add(a.id);
  for (const [id, a] of mo.prev)
    if (!ids.has(id) && mo.decided.has(id) && resolvedIds.has(id)) {
      mo.leaving.set(id, a);
      mo.fresh.add(id);
    }
  return { entering: new Set(mo.entering), fresh: new Set(mo.fresh), leaving: [...mo.leaving.values()] };
}

/** After commit: remember what was pending, and return the book while rows are still leaving. */
function settleMotion(book: { current: MotionBook | null }, pending: Approval[]) {
  const mo = book.current;
  if (!mo) return null;
  mo.prev = new Map(pending.map((a) => [a.id, a]));
  return mo.leaving.size ? mo : null;
}

/** On a touch screen the decision buttons are 44px tall, a full finger, one step past Button's own coarse-pointer height. */
const TOUCH = "pointer-coarse:h-11 pointer-coarse:px-4";

/** Requests waiting for a human decision, newest first, with Approve / Deny. */
export function ApprovalPrompt({ run, approvals: approvalsProp, actors: actorsProp, onDecision, onEdit, history = 3, empty = null, live = true, pressed, renderDetail, detailAs = "code", labels: labelsProp, now: nowProp, className }: ApprovalPromptProps) {
  const labels = { ...APPROVAL_PROMPT_LABELS, ...labelsProp };
  const snap = useAgentSnapshot(run);
  const approvals = snap?.approvals ?? approvalsProp ?? [];
  const actors = snap?.actors ?? actorsProp ?? [];
  const colors = actorColors(actors);
  const root = rootAgent(actors);

  const [tick, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (nowProp !== undefined) return;
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, [nowProp]);
  const now = nowProp ?? tick;

  const pending = approvals.filter((a) => !a.decision).sort((a, b) => b.requestedAt - a.requestedAt);
  const resolved = approvals
    .filter((a) => a.decision)
    .sort((a, b) => (b.decidedAt ?? 0) - (a.decidedAt ?? 0))
    .slice(0, history);

  // Motion tells what happened here, nothing else: a request that arrives while the others stay slides in; one decided
  // with these buttons folds away while its resolved row arrives with the outcome (Approved pops a check, Denied
  // shakes once). A list swapped or changed from outside (another item shown, a state switch) just changes. Each
  // plays once; nothing plays on first render.
  // The book is a mutable box kept for the component's life, like a ref: it compares against the last commit, since
  // the approvals are rebuilt every render.
  const [m] = useState<{ current: MotionBook | null }>(() => ({ current: null }));
  const mo = trackMotion(m, pending, approvals);
  const [, bump] = useState(0);
  useEffect(() => {
    const book = settleMotion(m, pending);
    if (!book) return;
    const t = setTimeout(() => {
      book.leaving.clear();
      bump((n) => n + 1);
    }, MOTION.fast);
    return () => clearTimeout(t);
  });
  const reduced = prefersReducedMotion();
  const pendingRows = [
    ...pending.map((a) => ({ item: a, key: a.id, entering: !reduced && mo.entering.has(a.id), exiting: false })),
    ...(reduced ? [] : mo.leaving.map((a) => ({ item: a, key: a.id, entering: false, exiting: true }))),
  ];
  const isFresh = (id: string) => !reduced && mo.fresh.has(id);

  const decide = (a: Approval, decision: ApprovalDecision) => {
    m.current?.decided.add(a.id);
    run?.emit({ type: "approval.resolve", id: a.id, decision });
    onDecision?.(a, decision);
  };

  if (!pendingRows.length && !resolved.length) return <>{empty}</>;

  const avatar = (id: string, size: string) => {
    const actor = actors.find((x) => x.id === id);
    return (
      <span
        aria-hidden="true"
        style={{ ["--hue" as string]: colors.get(id) ?? "var(--muted-foreground)" }}
        className={cn("grid flex-none place-items-center rounded-lg border border-border [border-color:color-mix(in_srgb,var(--hue)_55%,var(--border))] [background:color-mix(in_srgb,var(--hue)_10%,var(--card))] text-[11px] font-semibold text-[var(--hue)]", size)}
      >
        <span className="grid size-[62%] place-items-center [&>svg]:size-full">{actor ? actorIcon(actor, actor === root) : "?"}</span>
      </span>
    );
  };
  const nameOf = (id: string) => actors.find((x) => x.id === id)?.label ?? id;

  return (
    <section aria-label={labels.region} className={cn("flex flex-col", className)}>
      <MotionStyle />
      {live && (
        <div aria-live="polite" className="sr-only">
          {pending.length ? `${pending.length} ${pending.length === 1 ? "request needs" : "requests need"} your approval` : ""}
        </div>
      )}

      {pendingRows.map(({ item: a, key, entering, exiting }) => (
        <RowShell key={key} row={{ entering, exiting }} as="div" innerClassName="pb-3">
        <article
          aria-label={`${nameOf(a.actor)} asks: ${a.title}`}
          // A plain card: the default border and shadow, no coloured outline, glow or side stripe. The amber clock on the
          // avatar is the one quiet "waiting on you" signal; the buttons say the rest.
          className="overflow-hidden rounded-2xl border bg-card text-card-foreground shadow-xs"
        >
          <div className="flex items-start gap-3 px-4 pb-3 pt-3.5">
            <div className="relative shrink-0">
              {avatar(a.actor, "size-9")}
              <span aria-hidden="true" className="absolute -bottom-1 -right-1 grid size-4 place-items-center rounded-full border-2 border-card bg-amber-500 text-amber-950">
                {/* Dark ink on the amber fill: a white clock read 2.1:1. */}
                <svg viewBox="0 0 16 16" className="size-2.5">
                  <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="2.2" />
                  <path d="M8 4.5V8l2.5 1.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
                </svg>
              </span>
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline justify-between gap-3">
                <p className="min-w-0 truncate text-[13px] text-muted-foreground">
                  <span className="font-semibold text-foreground">{nameOf(a.actor)}</span> {labels.wantsTo}
                </p>
                <time className="flex-none whitespace-nowrap text-xs tabular-nums text-muted-foreground" dateTime={new Date(a.requestedAt).toISOString()}>
                  {ago(now - a.requestedAt)}
                </time>
              </div>
              <h3 className="mt-0.5 text-[15px] font-semibold leading-snug [overflow-wrap:anywhere]">{a.title}</h3>
            </div>
          </div>
          {renderDetail
            ? renderDetail(a)
            : a.detail &&
              (detailAs === "text" ? (
                <p className="mx-4 mb-3 whitespace-pre-line text-[13px] leading-5 text-muted-foreground [overflow-wrap:anywhere]">{a.detail}</p>
              ) : (
                <CodeBlock code={a.detail} label={false} copy={false} wrapToggle={false} defaultWrap maxHeight={192} aria-label={`${a.title}, details`} className="mx-4 mb-3 rounded-lg [&_pre]:py-2.5! [&_pre]:text-[12px]! [&_[data-line]]:px-3!" />
              ))}
          <div className="flex flex-wrap justify-end gap-2 border-t bg-muted/30 px-4 py-2.5">
            <Button variant="secondary" data-pressed={pressed === "denied" || undefined} className={cn(TOUCH, "min-w-[4.5rem] transition-transform duration-(--kn-dur-fast) ease-(--kn-ease-out) active:scale-[.97] data-[pressed=true]:scale-[.97]")} onClick={() => decide(a, "denied")}>
              {labels.deny}
            </Button>
            {onEdit && (
              <Button variant="ghost" className={cn(TOUCH, "transition-transform duration-(--kn-dur-fast) ease-(--kn-ease-out) active:scale-[.97]")} onClick={() => onEdit(a)}>
                {labels.edit}
              </Button>
            )}
            <Button data-pressed={pressed === "approved" || undefined} className={cn(TOUCH, "min-w-[5.25rem] transition-transform duration-(--kn-dur-fast) ease-(--kn-ease-out) active:scale-[.97] data-[pressed=true]:scale-[.97]")} onClick={() => decide(a, "approved")}>
              {labels.approve}
            </Button>
          </div>
        </article>
        </RowShell>
      ))}

      {resolved.length > 0 && (
        <ul className="@container divide-y rounded-2xl border border-border bg-card text-[13px] text-card-foreground shadow-xs">
          {resolved.map((a) => (
            // Narrow (under 22rem): the title on its own line, the status and time under it. Wide: one row.
            <li key={a.id} data-kn-m={isFresh(a.id) ? "arrive" : undefined} className="flex items-start gap-2.5 px-4 py-2.5 @[22rem]:items-center">
              {avatar(a.actor, "size-6")}
              <div className="flex min-w-0 flex-1 flex-col gap-1 @[22rem]:flex-row @[22rem]:items-center @[22rem]:gap-2.5">
                <span className="min-w-0 leading-snug [overflow-wrap:anywhere] @[22rem]:flex-1">
                  <span className="font-medium">{nameOf(a.actor)}</span> <span className="text-muted-foreground">· {a.title}</span>
                </span>
                <span className="flex flex-none items-center gap-2 text-xs">
                  <span
                    data-kn-m={isFresh(a.id) && a.decision !== "approved" ? "shake" : undefined}
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11.5px] font-medium",
                      a.decision === "approved"
                        ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                        : "bg-red-500/10 text-red-700 dark:text-red-300",
                    )}
                  >
                    {a.decision === "approved" && (
                      <svg viewBox="0 0 16 16" aria-hidden="true" data-kn-m={isFresh(a.id) ? "confirm" : undefined} className="size-3">
                        <path d="M3.5 8.5l3 3 6-7" pathLength={1} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="kn-m-stroke" />
                      </svg>
                    )}
                    {a.decision === "approved" ? labels.approved : labels.denied}
                  </span>
                  <span className="whitespace-nowrap tabular-nums text-muted-foreground">{ago(now - (a.decidedAt ?? now))}</span>
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export default ApprovalPrompt;

