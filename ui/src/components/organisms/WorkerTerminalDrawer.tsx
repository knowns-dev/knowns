import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import {
	ArrowLeft,
	Check,
	ChevronDown,
	Copy,
	Loader2,
	MessageSquare,
	Terminal,
} from "lucide-react";
import { workersApi, type WorkerRecord } from "@/ui/api/client";
import { WorkerAgentIcon } from "@/ui/components/atoms/WorkerAgentIcon";
import { cn } from "@/ui/lib/utils";
import type { TerminalConnectionStatus } from "./WorkerTerminalXterm";
import { copyTextSafe } from "./workerHelpers";

const LazyWorkerTerminalXterm = lazy(() => import("./WorkerTerminalXterm"));

export interface WorkerTerminalDrawerProps {
	worker: WorkerRecord;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onWorkerExited?: () => void;
	height?: number;
	embedded?: boolean;
	readOnly?: boolean;
	onToggleSteer?: () => void;
	className?: string;
}

const QUICK_KEYS: Array<{ label: string; keys: string[]; title: string }> = [
	{ label: "Enter", keys: ["enter"], title: "Send Enter key" },
	{ label: "Esc", keys: ["esc"], title: "Send Escape key" },
	{ label: "Ctrl+C", keys: ["ctrl+c"], title: "Send interrupt (Ctrl+C)" },
];

export function WorkerTerminalDrawer({
	worker,
	open,
	onOpenChange,
	onWorkerExited,
	height = 280,
	embedded = false,
	readOnly = false,
	onToggleSteer,
	className,
}: WorkerTerminalDrawerProps) {
	const [connectionStatus, setConnectionStatus] =
		useState<TerminalConnectionStatus>("connecting");
	const [copied, setCopied] = useState(false);
	const [sendingKey, setSendingKey] = useState<string | null>(null);
	const sendKeysRef = useRef<((keys: string[]) => boolean) | null>(null);
	const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const onWorkerExitedRef = useRef(onWorkerExited);
	const prevConnectionStatusRef = useRef<TerminalConnectionStatus>("connecting");
	const exitNotifiedWorkerRef = useRef<string | null>(null);

	onWorkerExitedRef.current = onWorkerExited;

	useEffect(() => {
		return () => {
			if (copiedTimerRef.current !== null) {
				clearTimeout(copiedTimerRef.current);
			}
		};
	}, []);

	useEffect(() => {
		exitNotifiedWorkerRef.current = null;
		prevConnectionStatusRef.current = "connecting";
		if (!open) {
			sendKeysRef.current = null;
			setConnectionStatus("connecting");
		}
	}, [open, worker.id]);

	useEffect(() => {
		const prev = prevConnectionStatusRef.current;
		prevConnectionStatusRef.current = connectionStatus;
		if (
			open &&
			connectionStatus === "exited" &&
			prev !== "exited" &&
			exitNotifiedWorkerRef.current !== worker.id
		) {
			exitNotifiedWorkerRef.current = worker.id;
			onWorkerExitedRef.current?.();
		}
	}, [open, connectionStatus, worker.id]);

	const handleSendKeysReady = useCallback(
		(fn: ((keys: string[]) => boolean) | null) => {
			sendKeysRef.current = fn;
		},
		[],
	);

	const handleQuickKey = async (label: string, keys: string[]) => {
		if (worker.rawState !== "live") return;
		const sentOverWs = sendKeysRef.current?.(keys) ?? false;
		if (sentOverWs) return;

		setSendingKey(label);
		try {
			await workersApi.keys(worker.id, keys);
		} catch {
			// Best-effort fallback if WS is reconnecting
		} finally {
			setSendingKey((current) => (current === label ? null : current));
		}
	};

	const handleCopyAttach = async () => {
		const ok = await copyTextSafe(worker.attachCommand);
		if (!ok) return;
		setCopied(true);
		if (copiedTimerRef.current !== null) {
			clearTimeout(copiedTimerRef.current);
		}
		copiedTimerRef.current = setTimeout(() => {
			copiedTimerRef.current = null;
			setCopied(false);
		}, 1800);
	};

	if (!open) {
		return null;
	}

	const isLive = worker.rawState === "live";
	const isFinished = connectionStatus === "exited" || !isLive;
	const shortId = worker.id.length > 14 ? worker.id.slice(0, 14) : worker.id;

	const statusDotClass =
		connectionStatus === "error"
			? "bg-red-400"
			: isFinished
				? "bg-stone-500"
				: connectionStatus === "connected"
					? "bg-emerald-400"
					: "bg-amber-400";

	if (embedded) {
		return (
			<section
				aria-label={
					readOnly
						? isFinished
							? "Finished worker output"
							: "Live worker output"
						: "Interactive worker terminal"
				}
				className={cn(
					"flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[#151517] text-zinc-200",
					className,
				)}
			>
				{/* Minimal Embedded Header Bar */}
				<div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-zinc-900/90 px-3.5 py-2">
					<div className="flex min-w-0 items-center gap-2">
						<span className="relative flex size-2 shrink-0">
							{!isFinished && connectionStatus === "connected" && (
								<span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-50" />
							)}
							<span className={cn("relative inline-flex size-2 rounded-full", statusDotClass)} />
						</span>

						{readOnly ? (
							<>
								<WorkerAgentIcon agent={worker.agent} className="size-3.5 shrink-0" />
								<span className="truncate text-xs font-medium text-zinc-200">
									{isFinished ? "Finished output" : "Live output"}
								</span>
								<span className="rounded-md border border-white/10 bg-white/5 px-1.5 py-0.5 text-[10px] font-medium tracking-wide text-zinc-400">
									Read-only
								</span>
							</>
						) : (
							<span className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-100">
								<Terminal className="size-3.5 text-blue-400" />
								<span className="rounded-md border border-blue-400/25 bg-blue-400/12 px-1.5 py-0.5 text-[11px] font-medium text-blue-200">
									Steering · Interactive PTY
								</span>
							</span>
						)}
					</div>

					<div className="flex flex-wrap items-center gap-1.5">
						{readOnly ? (
							!isFinished &&
							onToggleSteer && (
								<button
									type="button"
									onClick={onToggleSteer}
									className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-white/10 bg-white/5 px-2 py-0.5 text-[11px] font-medium text-zinc-200 transition-colors hover:border-white/20 hover:bg-white/10 hover:text-white"
								>
									<MessageSquare className="size-3" />
									<span>Steer</span>
								</button>
							)
						) : (
							<>
								{!isFinished && (
									<div
										role="group"
										aria-label="Quick terminal keys"
										className="flex items-center gap-1"
									>
										{QUICK_KEYS.map((item) => (
											<button
												key={item.label}
												type="button"
												title={item.title}
												disabled={sendingKey === item.label}
												onClick={() => void handleQuickKey(item.label, item.keys)}
												className="cursor-pointer rounded-md border border-white/10 bg-white/5 px-2 py-0.5 font-mono text-[11px] text-zinc-200 transition-colors hover:border-white/20 hover:bg-white/10 hover:text-white disabled:opacity-50"
											>
												{item.label}
											</button>
										))}
									</div>
								)}

								<button
									type="button"
									onClick={() => (onToggleSteer ? onToggleSteer() : onOpenChange(false))}
									className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-white/10 bg-white/8 px-2 py-0.5 text-[11px] font-medium text-zinc-200 transition-colors hover:bg-white/15 hover:text-white"
								>
									<ArrowLeft className="size-3" />
									<span>Back to Read-only</span>
								</button>
							</>
						)}
					</div>
				</div>

				{/* Full-height Lazy-loaded xterm.js body */}
				<div className="relative min-h-0 flex-1 w-full bg-[#151517]">
					<Suspense
						fallback={
							<div className="flex h-full w-full items-center justify-center gap-2 bg-[#151517] text-xs text-zinc-400">
								<Loader2 className="h-3.5 w-3.5 animate-spin" />
								<span>
									{readOnly ? "Connecting to live output..." : "Loading interactive terminal..."}
								</span>
							</div>
						}
					>
						<LazyWorkerTerminalXterm
							workerId={worker.id}
							rawState={worker.rawState}
							readOnly={readOnly}
							onStatusChange={setConnectionStatus}
							onSendKeysReady={handleSendKeysReady}
						/>
					</Suspense>
				</div>
			</section>
		);
	}

	return (
		<section
			aria-label="Live worker terminal"
			className={cn(
				"flex flex-col overflow-hidden rounded-xl border border-stone-800/90 bg-[#151517] text-stone-200 shadow-sm",
				className,
			)}
		>
			{/* Header Bar */}
			<div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-800/90 bg-[#1A1A1D] px-3 py-2">
				{/* Left: status + title + context chips */}
				<div className="flex min-w-0 flex-wrap items-center gap-2">
					<span className="relative flex h-2 w-2 shrink-0">
						{!isFinished && connectionStatus === "connected" && (
							<span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-50" />
						)}
						<span className={cn("relative inline-flex h-2 w-2 rounded-full", statusDotClass)} />
					</span>

					<span className="inline-flex items-center gap-1.5 text-xs font-medium text-stone-100">
						<Terminal className="h-3.5 w-3.5 text-stone-400" />
						<span>{isFinished ? "Finished output" : "Live Terminal"}</span>
						<span className="text-stone-500">·</span>
						<span className="font-mono text-[11px] font-normal text-stone-300">
							herdr-core {shortId}
						</span>
					</span>

					{(worker.projectName || worker.projectId) && (
						<span className="rounded bg-stone-800/90 px-1.5 py-0.5 text-[11px] text-stone-300">
							{worker.projectName || worker.projectId}
						</span>
					)}

					{worker.taskId && (
						<span className="rounded bg-stone-800/90 px-1.5 py-0.5 font-mono text-[11px] text-stone-300">
							{worker.taskId}
						</span>
					)}
				</div>

				{/* Right: quick key pills + copyable attach command + Hide */}
				<div className="flex flex-wrap items-center gap-1.5">
					{!isFinished && (
						<div
							role="group"
							aria-label="Quick terminal keys"
							className="flex items-center gap-1"
						>
							{QUICK_KEYS.map((item) => (
								<button
									key={item.label}
									type="button"
									title={item.title}
									disabled={sendingKey === item.label}
									onClick={() => void handleQuickKey(item.label, item.keys)}
									className="rounded-md border border-stone-700/80 bg-stone-800/70 px-2 py-0.5 font-mono text-[11px] text-stone-200 transition-colors hover:border-stone-600 hover:bg-stone-700/80 hover:text-white disabled:opacity-50"
								>
									{item.label}
								</button>
							))}
						</div>
					)}

					{worker.attachCommand && (
						<button
							type="button"
							onClick={() => void handleCopyAttach()}
							title="Copy external terminal attach command"
							className="inline-flex max-w-[240px] items-center gap-1.5 rounded-md border border-stone-700/80 bg-stone-900/90 px-2 py-0.5 font-mono text-[11px] text-stone-300 transition-colors hover:border-stone-600 hover:text-stone-100"
						>
							<span className="truncate">
								{copied ? "Copied" : `$ ${worker.attachCommand}`}
							</span>
							{copied ? (
								<Check className="h-3 w-3 shrink-0 text-emerald-400" />
							) : (
								<Copy className="h-3 w-3 shrink-0 text-stone-400" />
							)}
						</button>
					)}

					<button
						type="button"
						onClick={() => onOpenChange(false)}
						className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium text-stone-400 transition-colors hover:bg-stone-800 hover:text-stone-100"
					>
						<ChevronDown className="h-3.5 w-3.5" />
						<span>Hide</span>
					</button>
				</div>
			</div>

			{/* Lazy-loaded xterm.js body */}
			<div style={{ height }} className="relative w-full bg-[#151517]">
				<Suspense
					fallback={
						<div className="flex h-full w-full items-center justify-center gap-2 bg-[#151517] text-xs text-stone-400">
							<Loader2 className="h-3.5 w-3.5 animate-spin" />
							<span>Loading interactive terminal...</span>
						</div>
					}
				>
					<LazyWorkerTerminalXterm
						workerId={worker.id}
						rawState={worker.rawState}
						readOnly={readOnly}
						onStatusChange={setConnectionStatus}
						onSendKeysReady={handleSendKeysReady}
					/>
				</Suspense>
			</div>
		</section>
	);
}
