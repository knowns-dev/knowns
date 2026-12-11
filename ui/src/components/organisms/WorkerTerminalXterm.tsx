import { useEffect, useRef } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { buildWorkerPtyWsUrl } from "@/ui/api/client";

export type TerminalConnectionStatus =
	| "connecting"
	| "connected"
	| "exited"
	| "closed"
	| "error";

export interface WorkerTerminalXtermProps {
	workerId: string;
	rawState: "live" | "finished";
	readOnly?: boolean;
	onStatusChange?: (status: TerminalConnectionStatus) => void;
	onSendKeysReady?: (sendKeys: ((keys: string[]) => boolean) | null) => void;
}

const OBSIDIAN_THEME = {
	background: "#151517",
	foreground: "#EAE9E6",
	cursor: "#EAE9E6",
	cursorAccent: "#151517",
	selectionBackground: "rgba(234, 233, 230, 0.22)",
	black: "#151517",
	red: "#F87171",
	green: "#34D399",
	yellow: "#FBBF24",
	blue: "#60A5FA",
	magenta: "#C084FC",
	cyan: "#22D3EE",
	white: "#EAE9E6",
	brightBlack: "#78716C",
	brightRed: "#FCA5A5",
	brightGreen: "#6EE7B7",
	brightYellow: "#FDE68A",
	brightBlue: "#93C5FD",
	brightMagenta: "#D8B4FE",
	brightCyan: "#67E8F9",
	brightWhite: "#FFFFFF",
} as const;

function buildTerminalTheme(readOnly: boolean) {
	return {
		...OBSIDIAN_THEME,
		cursor: readOnly ? "#151517" : "#EAE9E6",
	};
}

interface ServerPtyMessage {
	type?: string;
	data?: string;
	code?: number | null;
	message?: string;
}

export default function WorkerTerminalXterm({
	workerId,
	rawState,
	readOnly = false,
	onStatusChange,
	onSendKeysReady,
}: WorkerTerminalXtermProps) {
	const containerRef = useRef<HTMLDivElement | null>(null);
	const termRef = useRef<Terminal | null>(null);
	const performFitRef = useRef<((notifyServer: boolean) => void) | null>(null);
	const readOnlyRef = useRef(readOnly);
	const statusCbRef = useRef(onStatusChange);
	const keysReadyCbRef = useRef(onSendKeysReady);

	readOnlyRef.current = readOnly;
	statusCbRef.current = onStatusChange;
	keysReadyCbRef.current = onSendKeysReady;

	useEffect(() => {
		const container = containerRef.current;
		if (!container) return;

		let disposed = false;
		let hasExited = false;
		let ws: WebSocket | null = null;
		let resizeRaf: number | null = null;
		let lastCols = 0;
		let lastRows = 0;

		const initialReadOnly = Boolean(readOnlyRef.current);

		const term = new Terminal({
			convertEol: true,
			disableStdin: initialReadOnly,
			cursorBlink: rawState === "live" && !initialReadOnly,
			cursorInactiveStyle: initialReadOnly ? "none" : "outline",
			cursorStyle: "bar",
			fontFamily: '"Geist Mono Variable", "Geist Mono", "Roboto Mono", Menlo, monospace',
			fontSize: 12.5,
			lineHeight: 1.45,
			scrollback: 5000,
			theme: buildTerminalTheme(initialReadOnly),
			allowProposedApi: false,
		});

		termRef.current = term;

		const fitAddon = new FitAddon();
		term.loadAddon(fitAddon);
		term.open(container);

		const performFit = (notifyServer: boolean, force = false) => {
			if (disposed) return;
			try {
				fitAddon.fit();
			} catch {
				return;
			}
			const cols = term.cols;
			const rows = term.rows;
			if (cols <= 0 || rows <= 0) return;
			if (!force && cols === lastCols && rows === lastRows) return;
			lastCols = cols;
			lastRows = rows;
			if (notifyServer && ws && ws.readyState === WebSocket.OPEN) {
				try {
					ws.send(JSON.stringify({ type: "resize", cols, rows }));
				} catch {
					// ignore send race while closing
				}
			}
		};

		performFitRef.current = performFit;

		performFit(false);
		statusCbRef.current?.("connecting");

		const wsUrl = buildWorkerPtyWsUrl(workerId, {
			cols: term.cols || 100,
			rows: term.rows || 24,
			history: 400,
		});

		ws = new WebSocket(wsUrl);

		const sendKeys = (keys: string[]): boolean => {
			if (!ws || ws.readyState !== WebSocket.OPEN || keys.length === 0) return false;
			try {
				ws.send(JSON.stringify({ type: "keys", keys }));
				if (!readOnlyRef.current) {
					term.focus();
				}
				return true;
			} catch {
				return false;
			}
		};

		ws.onopen = () => {
			if (disposed) return;
			statusCbRef.current?.("connected");
			keysReadyCbRef.current?.(sendKeys);
			lastCols = 0;
			lastRows = 0;
			performFit(true, true);
			if (resizeRaf !== null) cancelAnimationFrame(resizeRaf);
			resizeRaf = requestAnimationFrame(() => {
				resizeRaf = null;
				performFit(true);
			});
			if (rawState === "live" && !readOnlyRef.current) {
				term.focus();
			}
		};

		ws.onmessage = (event) => {
			if (disposed) return;
			if (typeof event.data !== "string") return;
			try {
				const parsed = JSON.parse(event.data) as ServerPtyMessage;
				if (parsed.type === "output" && typeof parsed.data === "string") {
					term.write(parsed.data);
					return;
				}
				if (parsed.type === "exit") {
					hasExited = true;
					const codeSuffix =
						typeof parsed.code === "number" ? ` (code ${parsed.code})` : "";
					term.write(`\r\n\x1b[90m[worker exited${codeSuffix}]\x1b[0m\r\n`);
					statusCbRef.current?.("exited");
					return;
				}
				if (parsed.type === "error") {
					const msg = parsed.message || "terminal stream error";
					term.write(`\r\n\x1b[31m[${msg}]\x1b[0m\r\n`);
					statusCbRef.current?.("error");
					return;
				}
			} catch {
				// Fallback if raw text ever arrives
				term.write(event.data);
			}
		};

		ws.onerror = () => {
			if (disposed) return;
			statusCbRef.current?.("error");
		};

		ws.onclose = () => {
			if (disposed) return;
			keysReadyCbRef.current?.(null);
			statusCbRef.current?.(rawState === "finished" || hasExited ? "exited" : "closed");
		};

		const dataDisposable = term.onData((data) => {
			if (readOnlyRef.current) return;
			if (disposed || !ws || ws.readyState !== WebSocket.OPEN) return;
			try {
				ws.send(JSON.stringify({ type: "input", data }));
			} catch {
				// socket closing
			}
		});

		// Isolate terminal keyboard events from global app hotkeys (e.g. Cmd+K / Ctrl+K)
		// only while actively interactive; let global shortcuts pass through in read-only mode.
		const stopKeyPropagation = (event: KeyboardEvent) => {
			if (!readOnlyRef.current) {
				event.stopPropagation();
			}
		};
		container.addEventListener("keydown", stopKeyPropagation);

		const resizeObserver =
			typeof ResizeObserver !== "undefined"
				? new ResizeObserver(() => {
						if (resizeRaf !== null) cancelAnimationFrame(resizeRaf);
						resizeRaf = requestAnimationFrame(() => {
							resizeRaf = null;
							performFit(true);
						});
					})
				: null;
		resizeObserver?.observe(container);

		return () => {
			disposed = true;
			termRef.current = null;
			performFitRef.current = null;
			keysReadyCbRef.current?.(null);
			if (resizeRaf !== null) cancelAnimationFrame(resizeRaf);
			resizeObserver?.disconnect();
			container.removeEventListener("keydown", stopKeyPropagation);
			dataDisposable.dispose();
			if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
				try {
					ws.close(1000, "drawer closed");
				} catch {
					// ignore close errors
				}
			}
			term.dispose();
		};
	}, [workerId, rawState]);

	// In-place toggle between read-only viewing and interactive steering without reconnecting WS.
	useEffect(() => {
		const isReadOnly = Boolean(readOnly);
		readOnlyRef.current = isReadOnly;

		const term = termRef.current;
		if (term) {
			term.options.disableStdin = isReadOnly;
			term.options.cursorBlink = rawState === "live" && !isReadOnly;
			term.options.cursorInactiveStyle = isReadOnly ? "none" : "outline";
			term.options.theme = buildTerminalTheme(isReadOnly);

			if (!isReadOnly && rawState === "live") {
				term.focus();
			} else if (isReadOnly) {
				const textarea = containerRef.current?.querySelector("textarea");
				if (textarea instanceof HTMLElement && document.activeElement === textarea) {
					textarea.blur();
				}
			}
		}

		// Container height may change when a sibling steering bar opens or closes; refit cleanly.
		const raf = requestAnimationFrame(() => {
			performFitRef.current?.(true);
		});
		return () => cancelAnimationFrame(raf);
	}, [readOnly, rawState]);

	return (
		<div
			ref={containerRef}
			data-worker-terminal="true"
			data-read-only={readOnly ? "true" : "false"}
			onClick={(event) => {
				if (readOnly) return;
				const textarea = event.currentTarget.querySelector("textarea");
				if (textarea instanceof HTMLElement) {
					textarea.focus({ preventScroll: true });
				}
			}}
			className="h-full w-full overflow-hidden bg-[#151517] px-3.5 py-2.5"
		/>
	);
}
