/**
 * The Activity Tray: every running, queued or failed operation of this server and its daemon, as the
 * Knowns UI Pro Activity Stack. It lives in the header bar next to the notifications bell (spec FR-1,
 * revised 2026-11-17): an indicator that is there only while something is in the stack, and the stack
 * itself as a popover under it, so nothing ever floats over page content. The rules for what each row
 * shows and which buttons it has live in toActivityItem.tsx; the state is OperationsContext.
 */

import { Check, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { cn } from "../../../lib/utils";
import { useOperations } from "../../../contexts/OperationsContext";
import { inProject } from "../../../lib/operationsStore";
import { isTerminalOperation } from "../../../models/operation";
import { useSSEEvent } from "../../../contexts/SSEContext";
import { useUiMode } from "../../../contexts/UiModeContext";
import { isOptionalRuntimeService } from "../../../lib/onboardingFlow";
import type { Operation } from "../../../models/operation";
import { ActivityStack } from "../../ui/knowns/blocks/agents/activity-stack";
import { Spinner } from "../../ui/knowns/spinner";
import { toast } from "../../ui/sonner";
import { toActivityItem, type PendingAction } from "./toActivityItem";

/** How long the popover stays open on its own when something starts or fails. */
export const AUTO_OPEN_MS = 4000;

const SCOPE_KEY = "knowns:tray-all-projects";

function readScope(): boolean {
	try {
		return localStorage.getItem(SCOPE_KEY) === "1";
	} catch {
		return false;
	}
}

function isOptionalBackgroundOp(op: Operation): boolean {
	const haystack = `${op.kind ?? ""} ${op.title ?? ""} ${op.message ?? ""}`;
	if (isOptionalRuntimeService(haystack)) return true;
	return /search\s*index|reindex|semantic|embed|qdrant|ollama|lsp|runtime/i.test(haystack);
}

export function ActivityTray() {
	const { isSimpleMode } = useUiMode();
	const { operations: everything, cancel, retry, dismiss, dismissFinished, hideHere, currentProjectRoot } = useOperations();
	const visibleEverything = useMemo(
		() => (isSimpleMode ? everything.filter((op) => !isOptionalBackgroundOp(op)) : everything),
		[everything, isSimpleMode],
	);
	// The project being viewed by default; "All projects" lists the rest and names each row's project.
	const [allProjects, setAllProjects] = useState(readScope);
	const toggleScope = useCallback(() => {
		setAllProjects((on) => {
			try {
				localStorage.setItem(SCOPE_KEY, on ? "0" : "1");
			} catch {
				// remembering the choice is a convenience
			}
			return !on;
		});
	}, []);
	const operations = useMemo(
		() => (allProjects ? visibleEverything : visibleEverything.filter((op) => inProject(op, currentProjectRoot))),
		[visibleEverything, allProjects, currentProjectRoot],
	);
	const others = visibleEverything.length - visibleEverything.filter((op) => inProject(op, currentProjectRoot)).length;
	const finishedCount = operations.filter(isTerminalOperation).length;
	const [pending, setPending] = useState<ReadonlyMap<string, PendingAction>>(() => new Map());
	const [open, setOpenState] = useState(false);
	// The same value in a ref: the auto-open timer and the events read it outside a render.
	const openRef = useRef(false);
	const setOpen = useCallback((next: boolean | ((was: boolean) => boolean)) => {
		const value = typeof next === "function" ? next(openRef.current) : next;
		openRef.current = value;
		setOpenState(value);
	}, []);
	const wrap = useRef<HTMLDivElement>(null);
	const panelId = useId();
	// One capsule open at a time. A failure opens its own card the first time it is seen, so the reason
	// and the buttons (Run again, Dismiss) are on screen without a click; the person can fold it, and
	// it stays folded. An id that left the list is not "open".
	const [expanded, setExpanded] = useState<string | null>(null);
	const seenFailed = useRef(new Set<string>());
	const trigger = useRef<HTMLButtonElement>(null);
	const autoTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const autoOpened = useRef(false);
	const hover = useRef(false);
	const focus = useRef(false);
	const failedSeen = useRef(new Set<string>());

	// One request at a time per row: the button is disabled while it is in flight.
	const run = useCallback((id: string, action: PendingAction, fn: () => Promise<void>) => {
		setPending((p) => new Map(p).set(id, action));
		fn()
			.catch((error) => toast.error(error instanceof Error ? error.message : "That did not work"))
			.finally(() =>
				setPending((p) => {
					const next = new Map(p);
					next.delete(id);
					return next;
				}),
			);
	}, []);

	const items = useMemo(
		() =>
			operations.map((op) =>
				toActivityItem(op, {
					pending,
					cancel: (id) => run(id, "cancel", () => cancel(id)),
					retry: (id) => run(id, "retry", () => retry(id)),
					dismissOnServer: (id) => run(id, "dismiss", () => dismiss(id)),
					hideHere,
					labelProject: allProjects,
				}),
			),
		[operations, pending, run, cancel, retry, dismiss, hideHere, allProjects],
	);

	useEffect(() => {
		// `operations` is newest first: the newest failure not seen before takes the open card.
		const fresh = operations.filter((o) => o.state === "failed" && !seenFailed.current.has(o.id));
		if (fresh.length === 0) return;
		for (const o of fresh) seenFailed.current.add(o.id);
		setExpanded(fresh[0]?.id ?? null);
	}, [operations]);
	const expandedId = expanded !== null && operations.some((o) => o.id === expanded) ? expanded : null;
	// Only a real failure is "failed" (red). A cancelled row with work left is the person's own doing: neutral.
	const failed = operations.filter((o) => o.state === "failed").length;
	const running = operations.filter((o) => o.state === "running" || o.state === "queued" || o.state === "cancelling").length;
	const count = operations.length;
	const onlyDone = count > 0 && operations.every((o) => o.state === "done");
	const label = `${count} background operation${count === 1 ? "" : "s"}${failed ? `, ${failed} failed` : ""}`;

	const clearAuto = useCallback(() => {
		clearTimeout(autoTimer.current);
		autoTimer.current = undefined;
	}, []);

	// The person took over (a click, an expanded row): the auto-open no longer closes by itself.
	const interact = useCallback(() => {
		autoOpened.current = false;
		clearAuto();
	}, [clearAuto]);

	const armAutoClose = useCallback(() => {
		clearAuto();
		autoTimer.current = setTimeout(() => {
			if (autoOpened.current && !hover.current && !focus.current) {
				autoOpened.current = false;
				setOpen(false);
			}
		}, AUTO_OPEN_MS);
	}, [clearAuto, setOpen]);

	// Hover or keyboard focus only HOLDS an auto-open; once the person leaves, the wait starts over.
	const hold = useCallback(
		(kind: "hover" | "focus", on: boolean) => {
			(kind === "hover" ? hover : focus).current = on;
			if (!autoOpened.current) return;
			if (hover.current || focus.current) clearAuto();
			else armAutoClose();
		},
		[armAutoClose, clearAuto],
	);

	const close = useCallback(
		(returnFocus: boolean) => {
			interact();
			setOpen(false);
			if (returnFocus) trigger.current?.focus();
		},
		[interact, setOpen],
	);

	// A NEW operation, or one that fails, opens the popover for a few seconds. Only live events do:
	// a reload or a reconnect brings a snapshot, which is not an event and never opens anything.
	const peek = useCallback(() => {
		// Already open (the person has it open, or an earlier peek): leave it alone.
		if (openRef.current) return;
		autoOpened.current = true;
		setOpen(true);
		if (hover.current || focus.current) clearAuto();
		else armAutoClose();
	}, [armAutoClose, clearAuto, setOpen]);

	useSSEEvent(
		"operation:started",
		(e: { operation?: Operation }) => {
			if (isSimpleMode && e?.operation && isOptionalBackgroundOp(e.operation)) return;
			peek();
		},
		[isSimpleMode, peek],
	);
	const onChanged = useCallback(
		(e: { operation: Operation }) => {
			if (isSimpleMode && isOptionalBackgroundOp(e.operation)) return;
			if (e.operation.state !== "failed") return;
			if (failedSeen.current.has(e.operation.id)) return;
			failedSeen.current.add(e.operation.id);
			peek();
		},
		[isSimpleMode, peek],
	);
	useSSEEvent("operation:updated", onChanged, [onChanged]);
	useSSEEvent("operation:finished", onChanged, [onChanged]);
	useEffect(() => () => clearTimeout(autoTimer.current), []);

	// The stack empties: the indicator goes, and so does the popover. Focus that was inside moves to
	// the page's main region instead of falling to the document.
	const hadFocus = useRef(false);
	useEffect(() => {
		const el = wrap.current;
		if (count > 0) {
			hadFocus.current = !!el && el.contains(document.activeElement);
			return;
		}
		setOpen(false);
		interact();
		if (hadFocus.current) {
			hadFocus.current = false;
			const main = document.querySelector<HTMLElement>("main");
			if (main) {
				if (!main.hasAttribute("tabindex")) main.setAttribute("tabindex", "-1");
				main.focus({ preventScroll: true });
			}
		}
	}, [count, interact, setOpen]);

	useEffect(() => {
		const el = wrap.current;
		if (!el) return;
		const sync = () => {
			hadFocus.current = el.contains(document.activeElement);
		};
		el.addEventListener("focusin", sync);
		el.addEventListener("focusout", sync);
		return () => {
			el.removeEventListener("focusin", sync);
			el.removeEventListener("focusout", sync);
		};
	}, []);

	// Escape closes it and gives focus back to the indicator; a press outside closes it.
	useEffect(() => {
		if (!open) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape") return;
			// Focus is in the tray: this Escape is for it (and focus goes back to the indicator). Anywhere
			// else it belongs to whatever has focus (a dialog, a menu): close quietly and do not swallow it.
			if (wrap.current?.contains(document.activeElement)) {
				e.stopPropagation();
				close(true);
			} else close(false);
		};
		const onDown = (e: PointerEvent) => {
			if (wrap.current && !wrap.current.contains(e.target as Node)) close(false);
		};
		document.addEventListener("keydown", onKey);
		document.addEventListener("pointerdown", onDown);
		return () => {
			document.removeEventListener("keydown", onKey);
			document.removeEventListener("pointerdown", onDown);
		};
	}, [open, close]);

	const tone = failed > 0 ? "text-destructive" : onlyDone && running === 0 ? "text-emerald-600 dark:text-emerald-400" : "text-foreground";

	return (
		// The stack stays mounted while the popover is closed (and while the stack is empty, hidden):
		// its live region must exist to announce, and a stack that mounts with its first row already
		// in it plays no entrance, so the first arrival is the one a person sees.
		<div
			ref={wrap}
			className="relative"
			data-testid="activity-tray-root"
			onPointerEnter={(e) => e.pointerType !== "touch" && hold("hover", true)}
			onPointerLeave={() => hold("hover", false)}
			onFocus={() => hold("focus", true)}
			onBlur={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && hold("focus", false)}
			onClick={interact}
		>
			<button
				ref={trigger}
				type="button"
				aria-label={label}
				aria-expanded={open}
				aria-controls={panelId}
				hidden={count === 0}
				data-testid="activity-indicator"
				onClick={() => {
					interact();
					setOpen((o) => !o);
				}}
				className={cn(
					"inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-border/60 px-2.5 text-[12.5px] font-medium tabular-nums transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:bg-muted active:scale-[0.97]",
					failed > 0 && "border-destructive/40",
					tone,
				)}
			>
				{running > 0 ? (
					<Spinner label="" className="size-3.5" />
				) : failed > 0 ? (
					<TriangleAlert aria-hidden className="size-3.5" />
				) : onlyDone ? (
					<Check aria-hidden className="size-3.5" />
				) : null}
				<span aria-hidden>{count}</span>
			</button>
			<div
				id={panelId}
				data-testid="activity-tray"
				data-open={open}
				className={cn(
					"absolute top-full right-0 z-50 mt-2 w-80 max-h-[min(70vh,32rem)] overflow-y-auto rounded-2xl border border-border/70 bg-popover/95 p-2.5 shadow-xl backdrop-blur-md transition-[opacity,transform] duration-(--kn-dur) ease-(--kn-ease-out)",
					open
						? "translate-y-0 opacity-100"
						: // Closed: not visible and not reachable, but the stack's live region (a sibling of the
							// list) stays in the accessibility tree, so a state change is still announced.
							"pointer-events-none -translate-y-1 opacity-0 [&_button]:invisible [&_ul]:invisible",
				)}
			>
				{(others > 0 || allProjects || finishedCount > 1) && (
					<div className="mb-1 flex items-center justify-between gap-2 px-1 text-[12px]" data-testid="activity-tray-controls">
						{others > 0 || allProjects ? (
							<button
								type="button"
								role="switch"
								aria-checked={allProjects}
								data-testid="activity-all-projects"
								onClick={toggleScope}
								className="cursor-pointer rounded px-1 text-muted-foreground underline-offset-2 transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:text-foreground hover:underline"
							>
								{allProjects ? "All projects" : others > 0 ? `This project · ${others} more in other projects` : "This project"}
							</button>
						) : (
							<span />
						)}
						{finishedCount > 0 && (
							<button
								type="button"
								data-testid="activity-dismiss-all"
								onClick={() =>
									run("*", "dismiss", () => dismissFinished(allProjects ? null : currentProjectRoot))
								}
								className="cursor-pointer rounded px-1 text-muted-foreground underline-offset-2 transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:text-foreground hover:underline"
							>
								Dismiss all
							</button>
						)}
					</div>
				)}
				<ActivityStack
					items={items}
					label="Background operations"
					pauseOnInteract
					announce
					expandedId={expandedId}
					onExpandedChange={(id) => {
						setExpanded(id);
						if (id) interact();
					}}
				/>
			</div>
		</div>
	);
}
