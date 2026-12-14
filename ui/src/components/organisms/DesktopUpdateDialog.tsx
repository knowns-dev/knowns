import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, ArrowUpRight, CheckCircle2, Download, Loader2, ShieldCheck, Sparkles } from "lucide-react";
import { Button } from "@/ui/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/ui/components/ui/dialog";
import {
	cancelAppUpdate,
	installAppUpdate,
	listenUpdateProgress,
	openExternalUrl,
	type UpdateCheckResult,
	type UpdateProgressEvent,
} from "@/ui/lib/desktop";
import { cn } from "@/ui/lib/utils";

interface DesktopUpdateDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	update: UpdateCheckResult | null;
	onSkipVersion?: (version: string) => void;
}

type UiStage = "prompt" | "downloading" | "verifying" | "installing" | "failed";

function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
	const mb = bytes / (1024 * 1024);
	return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
}

/** Lightweight safe release-notes renderer (headings, bullet points, paragraphs). */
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
	// Split on inline `code` and **bold** spans safely without dangerouslySetInnerHTML.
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

export function DesktopUpdateDialog({
	open,
	onOpenChange,
	update,
	onSkipVersion,
}: DesktopUpdateDialogProps) {
	const [stage, setStage] = useState<UiStage>("prompt");
	const [received, setReceived] = useState(0);
	const [total, setTotal] = useState(0);
	const [errorMsg, setErrorMsg] = useState<string | null>(null);

	useEffect(() => {
		if (!open) {
			setStage("prompt");
			setReceived(0);
			setTotal(0);
			setErrorMsg(null);
		}
	}, [open]);

	useEffect(() => {
		if (!open) return;
		let active = true;
		let unlisten: (() => void) | null = null;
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
			if (active) unlisten = fn;
			else fn();
		});
		return () => {
			active = false;
			unlisten?.();
		};
	}, [open]);

	const notesBlocks = useMemo(
		() => (update?.releaseNotes ? parseReleaseNotes(update.releaseNotes) : []),
		[update?.releaseNotes],
	);

	if (!update || !update.latestVersion) return null;

	const targetVersion = update.latestVersion.replace(/^v/, "");
	const currentVersion = update.currentVersion.replace(/^v/, "");
	const canAutoInstall = Boolean(update.canAutoInstall && update.assetName && update.assetUrl);
	const isBusy = stage === "downloading" || stage === "verifying" || stage === "installing";
	const percent = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0;

	const handlePrimaryAction = async () => {
		if (!canAutoInstall) {
			if (update.releaseUrl) await openExternalUrl(update.releaseUrl);
			onOpenChange(false);
			return;
		}
		setStage("downloading");
		setErrorMsg(null);
		try {
			await installAppUpdate({
				version: targetVersion,
				assetName: update.assetName as string,
				assetUrl: update.assetUrl as string,
				checksumUrl: update.checksumUrl,
			});
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (msg.toLowerCase().includes("cancel")) {
				setStage("prompt");
			} else {
				setStage("failed");
				setErrorMsg(msg);
			}
		}
	};

	const stepState = (step: "downloading" | "verifying" | "installing") => {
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

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (isBusy) return;
				onOpenChange(next);
			}}
		>
			<DialogContent className="overflow-hidden sm:max-w-[500px]" data-testid="desktop-update-dialog">
				<DialogHeader>
					<div className="flex items-center gap-3">
						<div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border/70 bg-muted/60 text-foreground">
							<Sparkles className="h-5 w-5" />
						</div>
						<div className="min-w-0">
							<DialogTitle className="text-[16px]">
								{isBusy
									? `Updating to Knowns v${targetVersion}`
									: `Knowns v${targetVersion} is available`}
							</DialogTitle>
							<DialogDescription className="mt-0.5 text-[12.5px] tabular-nums">
								You currently have v{currentVersion || "0.1.0"}.
							</DialogDescription>
						</div>
					</div>
				</DialogHeader>

				{stage === "prompt" && (
					<div className="space-y-3">
						{!canAutoInstall && update.manualInstallReason && (
							<div className="rounded-lg border border-border/70 bg-muted/40 px-3 py-2 text-[12.5px] text-muted-foreground">
								{update.manualInstallReason}
							</div>
						)}

						{notesBlocks.length > 0 ? (
							<div className="max-h-64 space-y-2 overflow-y-auto overflow-x-hidden break-words rounded-xl border border-border/60 bg-muted/25 p-3.5 text-[13px] leading-relaxed">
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

				{isBusy && (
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
									stepState("verifying") === "pending"
										? "text-muted-foreground/70"
										: "text-foreground",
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
									stepState("installing") === "pending"
										? "text-muted-foreground/70"
										: "text-foreground",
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
						<p className="break-words text-muted-foreground">{errorMsg}</p>
					</div>
				)}

				<DialogFooter className="flex-row items-center justify-between gap-2 sm:justify-between">
					{stage === "prompt" && (
						<>
							<div>
								{onSkipVersion && (
									<button
										type="button"
										onClick={() => {
											onSkipVersion(targetVersion);
											onOpenChange(false);
										}}
										className="cursor-pointer text-[12.5px] text-muted-foreground transition-colors hover:text-foreground hover:underline"
									>
										Skip this version
									</button>
								)}
							</div>
							<div className="flex items-center gap-2">
								<Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
									Later
								</Button>
								<Button size="sm" onClick={() => void handlePrimaryAction()} className="gap-1.5">
									{canAutoInstall ? (
										<>
											<Download className="h-3.5 w-3.5" />
											Install & Restart
										</>
									) : (
										<>
											Download on GitHub
											<ArrowUpRight className="h-3.5 w-3.5" />
										</>
									)}
								</Button>
							</div>
						</>
					)}

					{stage === "downloading" && (
						<div className="ml-auto">
							<Button variant="outline" size="sm" onClick={() => void cancelAppUpdate()}>
								Cancel
							</Button>
						</div>
					)}

					{(stage === "verifying" || stage === "installing") && (
						<div className="ml-auto text-[12px] text-muted-foreground">
							Please wait while Knowns finishes updating…
						</div>
					)}

					{stage === "failed" && (
						<div className="ml-auto flex items-center gap-2">
							{update.releaseUrl && (
								<Button
									variant="outline"
									size="sm"
									onClick={() => void openExternalUrl(update.releaseUrl as string)}
									className="gap-1.5"
								>
									Download Manually
									<ArrowUpRight className="h-3.5 w-3.5" />
								</Button>
							)}
							<Button size="sm" onClick={() => onOpenChange(false)}>
								Close
							</Button>
						</div>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
