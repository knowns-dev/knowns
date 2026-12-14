import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, ArrowUpRight, CheckCircle2, Download, Loader2, ShieldCheck, Sparkles } from "lucide-react";
import { Button } from "@/ui/components/ui/button";
import {
	cancelAppUpdate,
	checkForUpdates,
	closeUpdaterWindow,
	getLatestUpdate,
	installAppUpdate,
	listenOpenUpdateDialog,
	listenUpdateCheckResult,
	listenUpdateProgress,
	openExternalUrl,
	updateDesktopSettings,
	type UpdateCheckResult,
	type UpdateProgressEvent,
} from "@/ui/lib/desktop";
import { cn } from "@/ui/lib/utils";

type UiStage = "loading" | "up_to_date" | "prompt" | "downloading" | "verifying" | "installing" | "failed";

function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
	const mb = bytes / (1024 * 1024);
	return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
}

function parseReleaseNotes(markdown: string): Array<{ kind: "heading" | "bullet" | "text"; content: string }> {
	const blocks: Array<{ kind: "heading" | "bullet" | "text"; content: string }> = [];
	for (const rawLine of markdown.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		if (/^#{1,4}\s+/.test(line)) {
			blocks.push({ kind: "heading", content: line.replace(/^#{1,4}\s+/, "") });
		} else if (/^[-*]\s+/.test(line)) {
			blocks.push({ kind: "bullet", content: line.replace(/^[-*]\s+/, "") });
		} else {
			blocks.push({ kind: "text", content: line });
		}
	}
	return blocks.slice(0, 40);
}

function renderInlineCodeAndBold(text: string) {
	const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
	return parts.map((part, idx) => {
		if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
			return (
				<code key={idx} className="rounded bg-muted px-1 py-0.5 font-mono text-[11.5px] text-foreground">
					{part.slice(1, -1)}
				</code>
			);
		}
		if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
			return (
				<strong key={idx} className="font-semibold text-foreground">
					{part.slice(2, -2)}
				</strong>
			);
		}
		return <span key={idx}>{part}</span>;
	});
}

function applySavedTheme(): void {
	try {
		const stored = localStorage.getItem("theme");
		const dark =
			stored === "dark" ||
			(stored !== "light" && typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches);
		document.documentElement.classList.toggle("dark", Boolean(dark));
	} catch {
		// ignore
	}
}

/**
 * Standalone compact updater window (`/updater`), spawned directly by the Tauri shell
 * when an update is found in the background or requested from the menu bar tray —
 * without opening or disturbing the hidden main Knowns window.
 */
export default function UpdaterPage() {
	const [update, setUpdate] = useState<UpdateCheckResult | null>(null);
	const [stage, setStage] = useState<UiStage>("loading");
	const [received, setReceived] = useState(0);
	const [total, setTotal] = useState(0);
	const [errorMsg, setErrorMsg] = useState<string | null>(null);

	useEffect(() => {
		applySavedTheme();
		let active = true;
		const adopt = (res: UpdateCheckResult | null) => {
			if (!active || !res) return;
			setUpdate(res);
			setStage((prev) => {
				if (prev === "downloading" || prev === "verifying" || prev === "installing") return prev;
				return res.hasUpdate ? "prompt" : "up_to_date";
			});
		};

		void (async () => {
			const cached = await getLatestUpdate();
			if (cached) {
				adopt(cached);
				return;
			}
			const fresh = await checkForUpdates();
			adopt(fresh);
		})();

		let unlistenOpen: (() => void) | null = null;
		let unlistenCheck: (() => void) | null = null;
		let unlistenProgress: (() => void) | null = null;

		void listenOpenUpdateDialog((payload) => {
			if (payload) adopt(payload);
		}).then((fn) => {
			if (active) unlistenOpen = fn;
			else fn();
		});

		void listenUpdateCheckResult((payload) => {
			if (payload) adopt(payload);
		}).then((fn) => {
			if (active) unlistenCheck = fn;
			else fn();
		});

		void listenUpdateProgress((event: UpdateProgressEvent) => {
			if (!active) return;
			setReceived(event.received);
			setTotal(event.total);
			if (event.stage === "downloading") setStage("downloading");
			else if (event.stage === "verifying") setStage("verifying");
			else if (event.stage === "installing") setStage("installing");
			else if (event.stage === "cancelled") {
				setStage("prompt");
				setReceived(0);
				setTotal(0);
			} else if (event.stage === "failed") {
				setStage("failed");
				setErrorMsg(event.message || "Update installation failed.");
			}
		}).then((fn) => {
			if (active) unlistenProgress = fn;
			else fn();
		});

		return () => {
			active = false;
			unlistenOpen?.();
			unlistenCheck?.();
			unlistenProgress?.();
		};
	}, []);

	const notesBlocks = useMemo(
		() => (update?.releaseNotes ? parseReleaseNotes(update.releaseNotes) : []),
		[update?.releaseNotes],
	);

	const targetVersion = (update?.latestVersion ?? "").replace(/^v/, "");
	const currentVersion = (update?.currentVersion ?? "").replace(/^v/, "");
	const canAutoInstall = Boolean(update?.canAutoInstall && update?.assetName && update?.assetUrl);
	const isBusy = stage === "downloading" || stage === "verifying" || stage === "installing";
	const percent = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0;

	const stepState = (step: "downloading" | "verifying" | "installing"): "done" | "active" | "pending" => {
		const order: Record<"downloading" | "verifying" | "installing", number> = {
			downloading: 0,
			verifying: 1,
			installing: 2,
		};
		const currentOrder =
			stage === "downloading" ? 0 : stage === "verifying" ? 1 : stage === "installing" ? 2 : -1;
		if (currentOrder > order[step]) return "done";
		if (currentOrder === order[step]) return "active";
		return "pending";
	};

	const handlePrimaryAction = async () => {
		if (!update) return;
		if (!canAutoInstall) {
			if (update.releaseUrl) await openExternalUrl(update.releaseUrl);
			return;
		}
		if (!update.assetName || !update.assetUrl || !targetVersion) return;
		setErrorMsg(null);
		setReceived(0);
		setTotal(0);
		setStage("downloading");
		try {
			await installAppUpdate({
				version: targetVersion,
				assetName: update.assetName,
				assetUrl: update.assetUrl,
				checksumUrl: update.checksumUrl,
			});
		} catch (err) {
			setStage("failed");
			setErrorMsg(err instanceof Error ? err.message : String(err));
		}
	};

	const handleCancel = async () => {
		if (stage === "downloading" || stage === "verifying") {
			await cancelAppUpdate();
			return;
		}
		await closeUpdaterWindow();
	};

	const handleSkip = async () => {
		if (targetVersion) {
			await updateDesktopSettings({ skippedVersion: targetVersion }).catch(() => {});
		}
		await closeUpdaterWindow();
	};

	return (
		<div className="flex h-dvh w-full flex-col overflow-hidden bg-background text-foreground select-none">
			{/* Native macOS overlay drag region */}
			<div data-tauri-drag-region className="h-8 w-full shrink-0" />

			<div className="flex min-h-0 flex-1 flex-col gap-4 px-6 pb-5">
				{/* Header */}
				<div data-tauri-drag-region className="flex shrink-0 items-center gap-3">
					<div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border/70 bg-muted/60 text-foreground">
						{stage === "up_to_date" ? (
							<CheckCircle2 className="h-5 w-5 text-emerald-500" />
						) : stage === "loading" ? (
							<Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
						) : (
							<Sparkles className="h-5 w-5" />
						)}
					</div>
					<div className="min-w-0 flex-1">
						<h1 className="truncate text-[16px] font-semibold tracking-tight text-foreground">
							{stage === "loading"
								? "Checking for updates…"
								: stage === "up_to_date"
									? "Knowns is up to date"
									: isBusy
										? `Updating to Knowns v${targetVersion}`
										: `Knowns v${targetVersion} is available`}
						</h1>
						<p className="mt-0.5 text-[12.5px] text-muted-foreground tabular-nums">
							{stage === "loading"
								? "Looking up the latest release…"
								: stage === "up_to_date"
									? `You are running Knowns v${currentVersion || "0.1.0"}.`
									: `You currently have v${currentVersion || "0.1.0"}.`}
						</p>
					</div>
				</div>

				{/* Body */}
				<div className="flex min-h-0 flex-1 flex-col">
					{stage === "prompt" && update && (
						<div className="flex min-h-0 flex-1 flex-col gap-3">
							{!canAutoInstall && update.manualInstallReason && (
								<div className="shrink-0 rounded-lg border border-border/70 bg-muted/40 px-3 py-2 text-[12.5px] text-muted-foreground">
									{update.manualInstallReason}
								</div>
							)}
							{notesBlocks.length > 0 ? (
								<div className="min-h-0 flex-1 space-y-2 overflow-y-auto overflow-x-hidden break-words rounded-xl border border-border/60 bg-muted/25 p-3.5 text-[13px] leading-relaxed select-text">
									{notesBlocks.map((block, index) => {
										if (block.kind === "heading") {
											return (
												<div
													key={index}
													className="pt-1 text-[11px] font-semibold uppercase tracking-[0.06em] text-muted-foreground first:pt-0"
												>
													{block.content}
												</div>
											);
										}
										if (block.kind === "bullet") {
											return (
												<div key={index} className="flex items-start gap-2 text-muted-foreground">
													<span aria-hidden className="mt-[2px] text-muted-foreground/70">
														•
													</span>
													<span className="min-w-0 flex-1">{renderInlineCodeAndBold(block.content)}</span>
												</div>
											);
										}
										return (
											<p key={index} className="text-muted-foreground">
												{renderInlineCodeAndBold(block.content)}
											</p>
										);
									})}
								</div>
							) : (
								<p className="text-[13px] text-muted-foreground">
									A newer release of Knowns Desktop is ready with bug fixes and improvements.
								</p>
							)}
						</div>
					)}

					{isBusy && update && (
						<div className="space-y-3 rounded-xl border border-border/60 bg-muted/25 p-4">
							<div className="space-y-2">
								<div className="flex items-center justify-between gap-3 text-[13px]">
									<span className="flex min-w-0 flex-1 items-center gap-2 font-medium text-foreground">
										{stepState("downloading") === "done" ? (
											<CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" />
										) : (
											<Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
										)}
										<span className="truncate" title={`Downloading ${update.assetName ?? ""}`}>
											Downloading {update.assetName}
										</span>
									</span>
									<span className="shrink-0 whitespace-nowrap text-[12px] text-muted-foreground tabular-nums">
										{total > 0 ? `${percent}% · ${formatBytes(received)} / ${formatBytes(total)}` : formatBytes(received)}
									</span>
								</div>
								<div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
									<div
										className={cn(
											"h-full rounded-full bg-primary transition-[width] duration-(--kn-dur-fast) ease-(--kn-ease-out)",
											total === 0 && stage === "downloading" && "w-1/3 animate-pulse",
										)}
										style={total > 0 ? { width: `${stage === "downloading" ? percent : 100}%` } : undefined}
									/>
								</div>
							</div>

							<div className="flex items-center gap-2 text-[13px]">
								{stepState("verifying") === "done" ? (
									<CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" />
								) : stepState("verifying") === "active" ? (
									<Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
								) : (
									<ShieldCheck className="h-4 w-4 shrink-0 text-muted-foreground/50" />
								)}
								<span
									className={cn(
										"min-w-0 truncate",
										stepState("verifying") === "pending" ? "text-muted-foreground/70" : "text-foreground",
									)}
								>
									Verifying SHA-256 checksum
								</span>
							</div>

							<div className="flex items-center gap-2 text-[13px]">
								{stepState("installing") === "active" ? (
									<Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
								) : (
									<Download className="h-4 w-4 shrink-0 text-muted-foreground/50" />
								)}
								<span
									className={cn(
										"min-w-0 truncate",
										stepState("installing") === "pending" ? "text-muted-foreground/70" : "text-foreground",
									)}
								>
									Installing and restarting Knowns…
								</span>
							</div>
						</div>
					)}

					{stage === "failed" && (
						<div className="space-y-2 rounded-xl border border-destructive/40 bg-destructive/10 p-3.5 text-[13px]">
							<div className="flex items-center gap-2 font-medium text-destructive">
								<AlertTriangle className="h-4 w-4 shrink-0" />
								Automatic update could not complete
							</div>
							<p className="break-words text-muted-foreground select-text">{errorMsg}</p>
						</div>
					)}

					{stage === "up_to_date" && (
						<div className="flex flex-1 items-center justify-center rounded-xl border border-border/60 bg-muted/20 p-6 text-center text-[13px] text-muted-foreground">
							You already have the latest version of Knowns Desktop installed.
						</div>
					)}
				</div>

				{/* Footer */}
				<div className="flex shrink-0 items-center justify-between gap-2 pt-1">
					{stage === "prompt" && (
						<>
							<button
								type="button"
								onClick={() => void handleSkip()}
								className="cursor-pointer text-[12.5px] text-muted-foreground transition-colors hover:text-foreground hover:underline"
							>
								Skip this version
							</button>
							<div className="flex items-center gap-2">
								<Button type="button" variant="outline" size="sm" onClick={() => void closeUpdaterWindow()}>
									Later
								</Button>
								<Button type="button" size="sm" onClick={() => void handlePrimaryAction()} className="gap-1.5">
									{canAutoInstall ? (
										<>
											<Download className="h-3.5 w-3.5" />
											Install update
										</>
									) : (
										<>
											Download release
											<ArrowUpRight className="h-3.5 w-3.5" />
										</>
									)}
								</Button>
							</div>
						</>
					)}

					{isBusy && (
						<div className="flex w-full justify-end">
							<Button
								type="button"
								variant="outline"
								size="sm"
								disabled={stage === "installing"}
								onClick={() => void handleCancel()}
							>
								Cancel
							</Button>
						</div>
					)}

					{stage === "failed" && (
						<>
							<div>
								{update?.releaseUrl && (
									<Button
										type="button"
										variant="outline"
										size="sm"
										onClick={() => void openExternalUrl(update.releaseUrl!)}
										className="gap-1.5"
									>
										Download manually
										<ArrowUpRight className="h-3.5 w-3.5" />
									</Button>
								)}
							</div>
							<div className="flex items-center gap-2">
								<Button type="button" variant="ghost" size="sm" onClick={() => void closeUpdaterWindow()}>
									Close
								</Button>
								{canAutoInstall && (
									<Button type="button" size="sm" onClick={() => void handlePrimaryAction()}>
										Retry
									</Button>
								)}
							</div>
						</>
					)}

					{(stage === "up_to_date" || stage === "loading") && (
						<div className="flex w-full justify-end">
							<Button type="button" variant="outline" size="sm" onClick={() => void closeUpdaterWindow()}>
								Close
							</Button>
						</div>
					)}
				</div>
			</div>
		</div>
	);
}
