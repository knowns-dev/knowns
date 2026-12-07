import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Check, ChevronDown, Copy, Loader2, Terminal } from "lucide-react";
import { workersApi, type WorkerRecord } from "@/ui/api/client";
import { cn } from "@/ui/lib/utils";
import type { TerminalConnectionStatus } from "./WorkerTerminalXterm";
import { copyTextSafe } from "./workerHelpers";

const LazyWorkerTerminalXterm = lazy(() => import("./WorkerTerminalXterm"));

export interface WorkerTerminalDrawerProps {
	worker: WorkerRecord;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	height?: number;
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
	height = 280,
	className,
}: WorkerTerminalDrawerProps) {
	const [connectionStatus, setConnectionStatus] =
		useState<TerminalConnectionStatus>("connecting");
	const [copied, setCopied] = useState(false);
	const [sendingKey, setSendingKey] = useState<string | null>(null);
	const sendKeysRef = useRef<((keys: string[]) => boolean) | null>(null);
	const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(() => {
		return () => {
			if (copiedTimerRef.current !== null) {
				clearTimeout(copiedTimerRef.current);
			}
		};
	}, []);

	useEffect(() => {
		if (!open) {
			sendKeysRef.current = null;
			setConnectionStatus("connecting");
		}
	}, [open, worker.id]);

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
	const shortId = worker.id.length > 14 ? worker.id.slice(0, 14) : worker.id;

	const statusDotClass =
		connectionStatus === "error"
			? "bg-red-400"
			: connectionStatus === "exited" || !isLive
				? "bg-stone-500"
				: connectionStatus === "connected"
					? "bg-emerald-400"
					: "bg-amber-400";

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
						{isLive && connectionStatus === "connected" && (
							<span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-50" />
						)}
						<span className={cn("relative inline-flex h-2 w-2 rounded-full", statusDotClass)} />
					</span>

					<span className="inline-flex items-center gap-1.5 text-xs font-medium text-stone-100">
						<Terminal className="h-3.5 w-3.5 text-stone-400" />
						<span>Live Terminal</span>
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
					{isLive && (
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
						onStatusChange={setConnectionStatus}
						onSendKeysReady={handleSendKeysReady}
					/>
				</Suspense>
			</div>
		</section>
	);
}
