import { useCallback, useEffect, useMemo, useState } from "react";
import {
	AlertTriangle,
	CheckCircle2,
	Clipboard,
	Copy,
	Database,
	FileClock,
	History,
	RefreshCw,
	RotateCcw,
	ShieldQuestion,
} from "lucide-react";
import {
	getDocHistoryMetadata,
	getDocRevision,
	getDocRevisionDiff,
	restoreDocRevision,
	type DocChange,
	type DocChangeScope,
	type DocHistoryGap,
	type DocRevisionDiff,
	type DocVersion,
	type DocVersionHistory,
	type DocHistoryMetadataPage,
} from "../../api/client";
import { Button } from "../../components/ui/button";
import { DiffViewer } from "../../components/ui/DiffViewer";
import { Combobox } from "@/ui/components/ui/knowns/combobox";
import { writeClipboard } from "@/ui/lib/knowns/utils";
import { ReadOnlyProseDiff } from "@/ui/components/organisms/history/ReadOnlyProseDiff";
import { snapshotChanges, textDiffMode } from "@/ui/components/organisms/history/historyDiff";
import { ScrollArea } from "../../components/ui/ScrollArea";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetTitle,
} from "../../components/ui/sheet";
import { toast } from "../../components/ui/sonner";
import { cn, toDisplayPath } from "../../lib/utils";

interface DocHistorySheetProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	docPath: string;
	docTitle: string;
	readOnly?: boolean;
	onRestored: () => void;
}

const FIELD_LABELS: Record<string, string> = {
	path: "Path",
	title: "Title",
	description: "Description",
	content: "Content",
	tags: "Tags",
};

/** Fields a document snapshot holds, in the order a comparison lists them. */
const SNAPSHOT_FIELDS = ["path", "title", "description", "content", "tags"];

/** Written as sentences, so shown as a word diff when small enough. */
const PROSE_FIELDS = new Set(["description", "content"]);

const PREVIOUS = "previous";

function valueToString(value: unknown): string {
	if (value === null || value === undefined) return "";
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return value.join(", ");
	if (typeof value === "object") return JSON.stringify(value, null, 2);
	return String(value);
}

function formatDate(value: string): string {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return value;
	return date.toLocaleString(undefined, {
		month: "short",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	});
}

function formatActor(version: DocVersion): string {
	const actor = version.actor || version.author || "Unknown";
	if (version.source && version.source !== actor) return `${actor} via ${version.source}`;
	return actor;
}

function formatScope(scope: DocChangeScope): string {
	if (scope.type === "section" && scope.section) return `Section: ${scope.section}`;
	if (scope.type === "whole_doc") return "Whole document";
	if (scope.field) return FIELD_LABELS[scope.field] || scope.field;
	return scope.summary || scope.type;
}

function changeSummary(version: DocVersion): string {
	const scope = version.changedScopes?.[0];
	if (scope) return formatScope(scope);
	if (version.changes.length === 1) return FIELD_LABELS[version.changes[0].field] || version.changes[0].field;
	if (version.changes.length === 0) {
		if (version.operation) return version.operation.replaceAll("_", " ");
		if (version.checkpoint) return "Checkpoint";
		return "Open to load change details";
	}
	return `${version.changes.length} fields`;
}

function changeSize(version: DocVersion): string {
	const scopes = version.changedScopes || [];
	const delta = scopes.reduce((sum, scope) => sum + (scope.deltaBytes || 0), 0);
	if (delta !== 0) return `${delta > 0 ? "+" : ""}${delta} B`;
	const bytes = scopes.reduce((sum, scope) => sum + (scope.newBytes || 0), 0);
	if (bytes > 0) return `${bytes} B`;
	if (version.changes.length === 0) return "-";
	return "0 B";
}

function retentionGapText(gap: DocHistoryGap): string {
	const after = gap.afterVersion ? ` before ${gap.afterVersion}` : "";
	return `${gap.count} revision${gap.count === 1 ? "" : "s"} hidden by ${gap.reason.replaceAll("_", " ")}${after}`;
}

function latestVersion(history: DocVersionHistory | null): DocVersion | null {
	if (!history?.versions.length) return null;
	return [...history.versions].sort((a, b) => b.version - a.version)[0] || null;
}

function metadataHistory(page: DocHistoryMetadataPage): DocVersionHistory {
	return {
		docId: page.entityId,
		docPath: page.docPath || "",
		currentPath: page.currentPath,
		currentVersion: page.currentVersion,
		retentionGaps: page.retentionGaps,
		versions: (page.items || []).map((item) => ({
			id: item.id,
			docId: item.docId,
			docPath: item.docPath || page.docPath || "",
			currentPath: item.currentPath,
			version: item.version,
			timestamp: item.timestamp,
			author: item.author,
			actor: item.actor,
			source: item.source,
			baseHash: item.baseHash,
			newHash: item.newHash,
			checkpoint: item.checkpoint,
			operation: item.operation,
			tombstone: item.tombstone,
			changes: [],
		})),
	};
}

function sectionScope(diff: DocRevisionDiff | null): DocChangeScope | undefined {
	return diff?.changedScopes?.find((scope) => scope.type === "section" && !!scope.section);
}

function copyPayload(diff: DocRevisionDiff | null): string {
	if (!diff) return "";
	const contentChange = diff.changes.find((change) => change.field === "content");
	if (contentChange) return valueToString(contentChange.newValue);
	return diff.changes
		.map((change) => {
			const label = FIELD_LABELS[change.field] || change.field;
			return `${label}\n${valueToString(change.newValue)}`;
		})
		.join("\n\n");
}

export function DocHistorySheet({
	open,
	onOpenChange,
	docPath,
	docTitle,
	readOnly = false,
	onRestored,
}: DocHistorySheetProps) {
	const [history, setHistory] = useState<DocVersionHistory | null>(null);
	const [selectedRevision, setSelectedRevision] = useState<string | null>(null);
	const [diff, setDiff] = useState<DocRevisionDiff | null>(null);
	const [loadingHistory, setLoadingHistory] = useState(false);
	const [loadingMore, setLoadingMore] = useState(false);
	const [hasMore, setHasMore] = useState(false);
	const [nextOffset, setNextOffset] = useState<number | undefined>();
	const [tailTruncated, setTailTruncated] = useState(false);
	const [loadingDiff, setLoadingDiff] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [restoring, setRestoring] = useState<"document" | "section" | null>(null);
	const [copied, setCopied] = useState(false);
	// "previous" shows what the version changed; another version id compares the two.
	const [compareWith, setCompareWith] = useState<string>(PREVIOUS);
	const [compareChanges, setCompareChanges] = useState<DocChange[] | null>(null);
	const [loadingCompare, setLoadingCompare] = useState(false);

	const versions = useMemo(
		() => [...(history?.versions || [])].sort((a, b) => b.version - a.version),
		[history?.versions],
	);
	const selectedVersion = useMemo(
		() => versions.find((version) => version.id === selectedRevision) || null,
		[versions, selectedRevision],
	);
	const selectedSectionScope = sectionScope(diff);
	const changedContent = copyPayload(diff);

	const loadHistory = useCallback(async () => {
		if (!docPath) return;
		setLoadingHistory(true);
		setError(null);
		try {
			const page = await getDocHistoryMetadata(toDisplayPath(docPath).replace(/\.md$/, ""));
			const nextHistory = metadataHistory(page);
			setHistory(nextHistory);
			setHasMore(page.hasMore);
			setNextOffset(page.nextOffset);
			setTailTruncated(Boolean(page.tailTruncated));
			const nextLatest = latestVersion(nextHistory);
			setSelectedRevision((current) => {
				if (current && nextHistory.versions.some((version) => version.id === current)) return current;
				return nextLatest?.id || null;
			});
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to load document history");
			setHistory(null);
			setSelectedRevision(null);
			setHasMore(false);
			setNextOffset(undefined);
			setTailTruncated(false);
		} finally {
			setLoadingHistory(false);
		}
	}, [docPath]);

	const loadMoreHistory = useCallback(async () => {
		if (!docPath || !hasMore || nextOffset === undefined || loadingMore) return;
		setLoadingMore(true);
		try {
			const page = await getDocHistoryMetadata(toDisplayPath(docPath).replace(/\.md$/, ""), nextOffset);
			const additional = metadataHistory(page);
			setHistory((current) => {
				if (!current) return additional;
				const known = new Set(current.versions.map((version) => version.id));
				return {
					...current,
					versions: [...current.versions, ...additional.versions.filter((version) => !known.has(version.id))],
					retentionGaps: additional.retentionGaps || current.retentionGaps,
				};
			});
			setHasMore(page.hasMore);
			setNextOffset(page.nextOffset);
			setTailTruncated(Boolean(page.tailTruncated));
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to load more document history");
		} finally {
			setLoadingMore(false);
		}
	}, [docPath, hasMore, loadingMore, nextOffset]);

	useEffect(() => {
		if (!open) return;
		void loadHistory();
	}, [open, loadHistory]);

	useEffect(() => {
		if (!open || !docPath || !selectedRevision) {
			setDiff(null);
			return;
		}
		let cancelled = false;
		setLoadingDiff(true);
		setError(null);
		getDocRevisionDiff(toDisplayPath(docPath).replace(/\.md$/, ""), selectedRevision)
			.then((nextDiff) => {
				if (!cancelled) {
					setDiff(nextDiff);
					setHistory((current) => current ? {
						...current,
						versions: current.versions.map((version) => version.id === nextDiff.version.id ? nextDiff.version : version),
					} : current);
				}
			})
			.catch((err) => {
				if (!cancelled) {
					setDiff(null);
					setError(err instanceof Error ? err.message : "Failed to load revision diff");
				}
			})
			.finally(() => {
				if (!cancelled) setLoadingDiff(false);
			});
		return () => {
			cancelled = true;
		};
	}, [docPath, open, selectedRevision]);

	useEffect(() => {
		setCompareWith(PREVIOUS);
	}, [selectedRevision, docPath]);

	useEffect(() => {
		if (!open || !docPath || !selectedRevision || compareWith === PREVIOUS) {
			setCompareChanges(null);
			return;
		}
		let cancelled = false;
		setLoadingCompare(true);
		setError(null);
		const path = toDisplayPath(docPath).replace(/\.md$/, "");
		Promise.all([getDocRevision(path, compareWith), getDocRevision(path, selectedRevision)])
			.then(([a, b]) => {
				if (cancelled) return;
				const [older, newer] = a.version <= b.version ? [a, b] : [b, a];
				setCompareChanges(snapshotChanges(older.snapshot, newer.snapshot, SNAPSHOT_FIELDS));
			})
			.catch((err) => {
				if (cancelled) return;
				setCompareChanges(null);
				setError(err instanceof Error ? err.message : "Failed to compare revisions");
			})
			.finally(() => {
				if (!cancelled) setLoadingCompare(false);
			});
		return () => {
			cancelled = true;
		};
	}, [compareWith, docPath, open, selectedRevision]);

	const comparing = compareWith !== PREVIOUS;
	const shownChanges = comparing ? compareChanges : diff?.changes;
	const showLoading = comparing ? loadingCompare : loadingDiff;

	const handleCopy = async () => {
		if (!changedContent) return;
		try {
			await writeClipboard(changedContent);
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1500);
			toast.success("Copied change");
		} catch {
			toast.error("Failed to copy change");
		}
	};

	const handleRestore = async (mode: "document" | "section") => {
		if (!selectedRevision || readOnly) return;
		setRestoring(mode);
		try {
			const result = await restoreDocRevision(toDisplayPath(docPath).replace(/\.md$/, ""), {
				revisionId: selectedRevision,
				mode,
				section: mode === "section" ? selectedSectionScope?.section : undefined,
			});
			setHistory(result.history);
			setHasMore(false);
			setNextOffset(undefined);
			setTailTruncated(Boolean(result.history.tailTruncated));
			const nextLatest = latestVersion(result.history);
			setSelectedRevision(nextLatest?.id || selectedRevision);
			onRestored();
			toast.success(mode === "section" ? "Section restored" : "Document restored");
		} catch (err) {
			toast.error(err instanceof Error ? err.message : "Failed to restore revision");
		} finally {
			setRestoring(null);
		}
	};

	return (
		<Sheet open={open} onOpenChange={onOpenChange}>
			<SheetContent side="right" className="flex w-[96vw] max-w-none flex-col gap-0 p-0 sm:max-w-5xl">
				<div className="border-b border-border/60 px-5 py-4">
					<div className="flex items-start justify-between gap-4 pr-8">
						<div className="min-w-0">
							<SheetTitle className="flex items-center gap-2 text-base">
								<History className="h-4 w-4" />
								Document history
							</SheetTitle>
							<SheetDescription className="mt-1 truncate font-mono text-xs">
								@doc/{toDisplayPath(docPath).replace(/\.md$/, "")}
							</SheetDescription>
						</div>
						<Button
							variant="ghost"
							size="sm"
							onClick={() => void loadHistory()}
							disabled={loadingHistory}
							className="h-8 px-2"
							title="Refresh history"
						>
							<RefreshCw className={cn("h-3.5 w-3.5", loadingHistory && "animate-spin")} />
						</Button>
					</div>
				</div>

				<div className="min-h-0 flex-1 overflow-hidden">
					{tailTruncated && (
						<div className="border-b border-amber-300 bg-amber-50 px-5 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-100">
							The final history append is incomplete and was ignored. Run reconciliation before restoring that revision.
						</div>
					)}
					<div className="grid h-full grid-cols-1 lg:grid-cols-[320px_minmax(0,1fr)]">
						<aside className="min-h-0 border-b border-border/60 bg-muted/15 lg:border-b-0 lg:border-r">
							<div className="flex items-center justify-between px-4 py-3">
								<div>
									<div className="text-sm font-medium">Timeline</div>
									<div className="text-xs text-muted-foreground">{versions.length} revisions</div>
								</div>
								<FileClock className="h-4 w-4 text-muted-foreground" />
							</div>
							<ScrollArea className="h-[34vh] lg:h-[calc(100vh-116px)]">
								<div className="space-y-2 px-3 pb-4">
									{loadingHistory ? (
										<div className="rounded-lg border border-dashed border-border px-3 py-8 text-center text-sm text-muted-foreground">
											Loading history...
										</div>
									) : versions.length === 0 ? (
										<div className="rounded-lg border border-dashed border-border px-3 py-8 text-center text-sm text-muted-foreground">
											No history recorded
										</div>
									) : (
										versions.map((version) => (
											<button
												key={version.id}
												type="button"
												onClick={() => setSelectedRevision(version.id)}
												aria-pressed={selectedRevision === version.id}
												className={cn(
													"w-full rounded-lg border p-3 text-left transition-colors",
													selectedRevision === version.id
														? "border-primary bg-background shadow-sm"
														: "border-border bg-background/70 hover:bg-background",
												)}
											>
												<div className="flex items-center justify-between gap-2">
													<span className="font-mono text-xs font-semibold">{version.id}</span>
													<div className="flex items-center gap-1">
														{version.checkpoint && (
															<span className="rounded bg-blue-100 px-1.5 py-0.5 text-[10px] font-medium text-blue-800 dark:bg-blue-950/70 dark:text-blue-200">
																checkpoint
															</span>
														)}
														<span className="text-[10px] text-muted-foreground">{changeSize(version)}</span>
													</div>
												</div>
												<div className="mt-2 text-sm font-medium leading-snug">{changeSummary(version)}</div>
												<div className="mt-1 flex flex-wrap gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
													<span>{formatDate(version.timestamp)}</span>
													<span>{formatActor(version)}</span>
												</div>
											</button>
										))
									)}
									{hasMore && !loadingHistory && (
										<Button className="w-full" variant="ghost" size="sm" onClick={() => void loadMoreHistory()} disabled={loadingMore}>
											{loadingMore ? "Loading..." : "Load more history"}
										</Button>
									)}
								</div>
							</ScrollArea>
						</aside>

						<section className="min-h-0 bg-background">
							<ScrollArea className="h-full">
								<div className="space-y-4 p-4 sm:p-5">
									{error && (
										<div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
											<AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
											<span>{error}</span>
										</div>
									)}

									{history?.retentionGaps?.length ? (
										<div className="space-y-2">
											{history.retentionGaps.map((gap, index) => (
												<div
													key={`${gap.afterVersion || "gap"}-${index}`}
													className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-100"
												>
													<Database className="mt-0.5 h-4 w-4 shrink-0" />
													<span>{retentionGapText(gap)}</span>
												</div>
											))}
										</div>
									) : null}

									{selectedVersion ? (
										<>
											<div className="rounded-lg border border-border bg-card">
												<div className="border-b border-border px-4 py-3">
													<div className="flex flex-wrap items-center justify-between gap-3">
														<div className="min-w-0">
															<div className="flex flex-wrap items-center gap-2">
																<span className="font-mono text-sm font-semibold">{selectedVersion.id}</span>
																{selectedVersion.checkpoint && (
																	<span className="rounded bg-blue-100 px-2 py-0.5 text-[11px] font-medium text-blue-800 dark:bg-blue-950/70 dark:text-blue-200">
																		checkpoint
																	</span>
																)}
															</div>
															<div className="mt-1 text-sm text-muted-foreground">
																{formatDate(selectedVersion.timestamp)} - {formatActor(selectedVersion)}
															</div>
														</div>
														<div className="flex items-center gap-2">
															<Button
																variant="outline"
																size="sm"
																onClick={handleCopy}
																disabled={!changedContent}
																className="h-8 px-2.5"
															>
																{copied ? <CheckCircle2 className="mr-1 h-3.5 w-3.5" /> : <Copy className="mr-1 h-3.5 w-3.5" />}
																Copy
															</Button>
															<Button
																variant="outline"
																size="sm"
																onClick={() => void handleRestore("section")}
																disabled={readOnly || !selectedSectionScope?.section || restoring !== null}
																className="h-8 min-w-36 px-2.5"
															>
																<RotateCcw className="mr-1 h-3.5 w-3.5" />
																{restoring === "section" ? "Restoring..." : "Restore section"}
															</Button>
															<Button
																variant="secondary"
																size="sm"
																onClick={() => void handleRestore("document")}
																disabled={readOnly || restoring !== null}
																className="h-8 min-w-32 px-2.5"
															>
																<RotateCcw className="mr-1 h-3.5 w-3.5" />
																{restoring === "document" ? "Restoring..." : "Restore doc"}
															</Button>
														</div>
													</div>
												</div>
												<div className="grid gap-3 px-4 py-3 text-xs text-muted-foreground sm:grid-cols-2">
													<div className="flex items-center gap-2">
														<Clipboard className="h-3.5 w-3.5" />
														<span>{changeSummary(selectedVersion)}</span>
													</div>
													<div className="flex items-center gap-2">
														<ShieldQuestion className="h-3.5 w-3.5" />
														<span>{selectedVersion.auditEventId ? `Audit ${selectedVersion.auditEventId}` : "Audit link unavailable"}</span>
													</div>
												</div>
											</div>

											<div className="space-y-3">
												<div className="flex items-center justify-between">
													<h3 className="text-sm font-semibold">Diff</h3>
													<div className="flex items-center gap-2">
														<span className="text-xs text-muted-foreground">Compare with</span>
														<Combobox
															size="sm"
															aria-label="Compare with version"
															value={compareWith}
															onValueChange={setCompareWith}
															options={[
																{ value: PREVIOUS, label: "Previous version" },
																...versions
																	.filter((v) => v.id !== selectedRevision)
																	.map((v) => ({ value: v.id, label: `v${v.version}` })),
															]}
															className="w-40"
														/>
													</div>
													{!comparing && diff?.previousRevisionId && (
														<span className="font-mono text-xs text-muted-foreground">
															{diff.previousRevisionId}{" -> "}{diff.revisionId}
														</span>
													)}
												</div>
												{showLoading ? (
													<div className="rounded-lg border border-dashed border-border px-3 py-8 text-center text-sm text-muted-foreground">
														Loading diff...
													</div>
												) : shownChanges?.length ? (
													<div className="space-y-3">
														{shownChanges.map((change, index) => (
															<DocChangeDiff
																key={`${change.field}-${index}`}
																change={change}
																scope={comparing ? undefined : diff?.changedScopes?.find((scope) => scope.field === change.field)}
															/>
														))}
													</div>
												) : (
													<div className="rounded-lg border border-dashed border-border px-3 py-8 text-center text-sm text-muted-foreground">
														No diff available
													</div>
												)}
											</div>
										</>
									) : (
										<div className="rounded-lg border border-dashed border-border px-3 py-12 text-center">
											<div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-muted">
												<History className="h-5 w-5 text-muted-foreground" />
											</div>
											<div className="text-sm font-medium">{docTitle || "No document selected"}</div>
											<div className="mt-1 text-sm text-muted-foreground">No revision is selected.</div>
										</div>
									)}
								</div>
							</ScrollArea>
						</section>
					</div>
				</div>
			</SheetContent>
		</Sheet>
	);
}

function DocChangeDiff({ change, scope }: { change: DocChange; scope?: DocChangeScope }) {
	const oldValue = valueToString(change.oldValue);
	const newValue = valueToString(change.newValue);
	const label = scope ? formatScope(scope) : FIELD_LABELS[change.field] || change.field;
	return (
		<div className="overflow-hidden rounded-lg border border-border bg-card">
			<div className="flex items-center justify-between gap-3 border-b border-border bg-muted/40 px-3 py-2">
				<div className="min-w-0">
					<div className="truncate text-sm font-medium">{label}</div>
					{scope && (
						<div className="text-[11px] text-muted-foreground">
							{scope.oldBytes || 0}{" -> "}{scope.newBytes || 0} B
							{typeof scope.deltaBytes === "number" && ` (${scope.deltaBytes > 0 ? "+" : ""}${scope.deltaBytes})`}
						</div>
					)}
				</div>
				<span className="shrink-0 rounded bg-background px-2 py-0.5 text-[10px] uppercase text-muted-foreground">
					{change.field}
				</span>
			</div>
			{PROSE_FIELDS.has(change.field) && textDiffMode(oldValue, newValue) === "prose" ? (
				<ReadOnlyProseDiff before={oldValue} after={newValue} />
			) : (
				<DiffViewer oldValue={oldValue} newValue={newValue} className="rounded-none border-0" />
			)}
		</div>
	);
}
