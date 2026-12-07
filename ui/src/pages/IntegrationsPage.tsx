import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, Check, ChevronRight, Copy, RefreshCw, X } from "lucide-react";
import {
	integrationsApi,
	type IntegrationId,
	type IntegrationInfo,
	type IntegrationStatus,
} from "@/ui/api/client";
import { IntegrationIcon } from "@/ui/components/atoms/IntegrationIcon";
import { PageHeader } from "@/ui/components/ui/knowns/blocks/page-header";
import { Button } from "@/ui/components/ui/knowns/button";
import { toast } from "@/ui/components/ui/sonner";
import { writeClipboard } from "@/ui/lib/knowns/utils";
import { formatFriendlyIntegrationError, sortIntegrations } from "@/ui/lib/onboardingFlow";
import { cn } from "@/ui/lib/utils";

interface ToolNotice {
	kind: "restart" | "warning" | "error";
	message: string;
}

const STATUS_COPY: Record<IntegrationStatus, { label: string; className: string }> = {
	connected: {
		label: "Connected",
		className: "text-emerald-700 dark:text-emerald-400",
	},
	ready: {
		label: "Detected",
		className: "text-muted-foreground",
	},
	not_installed: {
		label: "Not installed",
		className: "text-muted-foreground/70",
	},
};

export default function IntegrationsPage() {
	const [integrations, setIntegrations] = useState<IntegrationInfo[]>([]);
	const [syncedBinaryPath, setSyncedBinaryPath] = useState("");
	const [loading, setLoading] = useState(true);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [busyId, setBusyId] = useState<IntegrationId | null>(null);
	const [notices, setNotices] = useState<Partial<Record<IntegrationId, ToolNotice>>>({});
	const [copiedKey, setCopiedKey] = useState<string | null>(null);
	const [showDetails, setShowDetails] = useState(false);

	const loadIntegrations = useCallback(async () => {
		setLoading(true);
		setLoadError(null);
		try {
			const data = await integrationsApi.list();
			setIntegrations(sortIntegrations(data.integrations ?? []));
			setSyncedBinaryPath(data.syncedBinaryPath ?? "");
		} catch (err) {
			setLoadError(formatFriendlyIntegrationError(err, "AI tools"));
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void loadIntegrations();
	}, [loadIntegrations]);

	const sorted = useMemo(() => sortIntegrations(integrations), [integrations]);
	const connectedCount = useMemo(() => sorted.filter((i) => i.connected).length, [sorted]);

	const handleCopy = async (key: string, text: string, label: string) => {
		try {
			await writeClipboard(text);
			setCopiedKey(key);
			toast.success(`Copied ${label}`, { duration: 1500, position: "bottom-right" });
			setTimeout(() => {
				setCopiedKey((current) => (current === key ? null : current));
			}, 1600);
		} catch {
			toast.error("Could not copy to clipboard");
		}
	};

	const dismissNotice = (id: IntegrationId) => {
		setNotices((prev) => {
			const next = { ...prev };
			delete next[id];
			return next;
		});
	};

	const handleToggle = async (tool: IntegrationInfo) => {
		setBusyId(tool.id);
		dismissNotice(tool.id);

		try {
			if (tool.connected) {
				const res = await integrationsApi.disconnect(tool.id);
				setIntegrations((prev) =>
					sortIntegrations(prev.map((item) => (item.id === tool.id ? res.integration : item))),
				);
				toast.success(`Disconnected ${tool.name}`, { duration: 2000, position: "bottom-right" });
			} else {
				const res = await integrationsApi.connect(tool.id);
				setIntegrations((prev) =>
					sortIntegrations(prev.map((item) => (item.id === tool.id ? res.integration : item))),
				);
				if (res.warning) {
					setNotices((prev) => ({
						...prev,
						[tool.id]: { kind: "warning", message: res.warning as string },
					}));
				} else if (res.restartHint || res.integration.restartHint) {
					setNotices((prev) => ({
						...prev,
						[tool.id]: {
							kind: "restart",
							message:
								res.restartHint ||
								res.integration.restartHint ||
								`Restart ${tool.name} to activate Knowns.`,
						},
					}));
				}
				toast.success(`Connected ${tool.name}`, { duration: 2000, position: "bottom-right" });
			}
		} catch (err) {
			const friendly = formatFriendlyIntegrationError(err, tool.name);
			setNotices((prev) => ({
				...prev,
				[tool.id]: { kind: "error", message: friendly },
			}));
		} finally {
			setBusyId(null);
		}
	};

	return (
		<div className="h-full overflow-auto bg-[var(--analysis-canvas)] text-foreground">
			<div className="mx-auto w-full max-w-3xl px-4 py-5 sm:px-6">
				<PageHeader
					title="AI Connect"
					description="Connect your AI coding tools to Knowns in one click. Existing tool settings and other MCP servers stay untouched."
					actions={[
						{
							id: "refresh",
							label: "Refresh",
							icon: <RefreshCw className="h-3.5 w-3.5" />,
							disabled: loading,
							onSelect: () => {
								void loadIntegrations();
								return "Refreshing AI tools";
							},
						},
					]}
					condense={false}
					className="bg-transparent"
				>
					<div className="pt-5 space-y-4">
						{loadError && (
							<div
								role="alert"
								className="flex items-start gap-3 rounded-xl border border-amber-500/35 bg-amber-500/10 px-4 py-3 text-[13px] text-amber-900 dark:text-amber-200"
							>
								<AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
								<div className="min-w-0 flex-1">
									<p className="font-medium">Could not check installed AI tools</p>
									<p className="mt-1 text-xs opacity-90">{loadError}</p>
								</div>
								<Button size="xs" variant="secondary" onClick={() => void loadIntegrations()}>
									Retry
								</Button>
							</div>
						)}

						{/* Single quiet hairline-divided settings list */}
						<section aria-label="AI coding tools" className="rounded-2xl border border-border bg-card overflow-hidden">
							<div className="flex items-baseline justify-between border-b border-border/60 px-5 py-3">
								<h2 className="text-[13px] font-medium text-foreground">Supported tools</h2>
								<span className="text-xs text-muted-foreground tabular-nums">
									{loading ? "Checking..." : `${connectedCount} of ${sorted.length} connected`}
								</span>
							</div>

							{loading && sorted.length === 0 ? (
								<div className="divide-y divide-border/60">
									{[0, 1, 2, 3].map((idx) => (
										<div key={idx} className="flex items-center justify-between gap-4 px-5 py-3.5">
											<div className="flex items-center gap-3 flex-1 min-w-0">
												<div className="size-7 rounded-[7px] bg-muted animate-pulse shrink-0" />
												<div className="space-y-1.5 flex-1">
													<div className="h-3.5 w-28 rounded bg-muted animate-pulse" />
													<div className="h-3 w-56 rounded bg-muted/70 animate-pulse" />
												</div>
											</div>
											<div className="h-8 w-[100px] rounded-[8px] bg-muted animate-pulse" />
										</div>
									))}
								</div>
							) : (
								<ul className="divide-y divide-border/60">
									{sorted.map((tool) => {
										const statusMeta = STATUS_COPY[tool.status];
										const isBusy = busyId === tool.id;
										const notice = notices[tool.id];

										return (
											<li key={tool.id} className="px-5 py-3.5">
												<div className="flex items-center justify-between gap-4">
													<div className="flex min-w-0 flex-1 items-center gap-3">
														<span
															aria-hidden="true"
															className={cn(
																"inline-flex size-8 shrink-0 items-center justify-center rounded-[8px] border select-none",
																tool.connected
																	? "border-border bg-muted/60 text-foreground"
																	: "border-border/70 bg-muted/30 text-foreground/85",
															)}
														>
															<IntegrationIcon id={tool.id} className="size-4" />
														</span>
														<div className="min-w-0 flex-1">
															<div className="flex items-baseline gap-2">
																<span className="truncate text-[13.5px] font-medium text-foreground">
																	{tool.name}
																</span>
																<span className={cn("shrink-0 text-xs", statusMeta.className)}>
																	{statusMeta.label}
																</span>
															</div>
															<p className="mt-0.5 truncate text-xs text-muted-foreground">
																{tool.description}
															</p>
														</div>
													</div>

													<Button
														size="sm"
														variant={tool.connected ? "secondary" : tool.installed ? "primary" : "secondary"}
														loading={isBusy}
														disabled={busyId !== null && !isBusy}
														onClick={() => void handleToggle(tool)}
														className="min-w-[100px] shrink-0"
													>
														{isBusy
															? tool.connected
																? "Disconnecting"
																: "Connecting"
															: tool.connected
																? "Disconnect"
																: "Connect"}
													</Button>
												</div>

												{notice && (
													<div
														role={notice.kind === "error" ? "alert" : "status"}
														className={cn(
															"mt-2 flex items-start justify-between gap-2 pl-10 text-xs",
															notice.kind === "restart"
																? "text-muted-foreground"
																: "text-amber-800 dark:text-amber-300",
														)}
													>
														<span className="leading-relaxed">{notice.message}</span>
														<button
															type="button"
															onClick={() => dismissNotice(tool.id)}
															aria-label="Dismiss notice"
															className="inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
														>
															<X className="h-3 w-3" />
														</button>
													</div>
												)}
											</li>
										);
									})}
								</ul>
							)}
						</section>

						{/* Collapsed technical details disclosure for power users */}
						<div className="rounded-2xl border border-border/70 bg-card/60 overflow-hidden">
							<button
								type="button"
								onClick={() => setShowDetails((open) => !open)}
								aria-expanded={showDetails}
								className="flex w-full cursor-pointer items-center justify-between px-5 py-3 text-left text-xs font-medium text-muted-foreground transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:text-foreground"
							>
								<span>Technical details (MCP binary & config paths)</span>
								<ChevronRight
									className={cn(
										"h-3.5 w-3.5 transition-transform duration-(--kn-dur-fast) ease-(--kn-ease-inout)",
										showDetails && "rotate-90",
									)}
								/>
							</button>

							{showDetails && (
								<div className="border-t border-border/60 px-5 py-4 space-y-3 text-xs">
									{syncedBinaryPath && (
										<div className="flex items-center justify-between gap-3">
											<span className="shrink-0 text-muted-foreground">MCP binary</span>
											<div className="flex min-w-0 items-center gap-1.5">
												<code className="truncate font-mono text-[11px] text-foreground" title={syncedBinaryPath}>
													{syncedBinaryPath}
												</code>
												<button
													type="button"
													onClick={() => void handleCopy("binary", syncedBinaryPath, "MCP path")}
													aria-label="Copy MCP binary path"
													className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
												>
													{copiedKey === "binary" ? (
														<Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
													) : (
														<Copy className="h-3 w-3" />
													)}
												</button>
											</div>
										</div>
									)}

									<div className="border-t border-border/60 pt-3 space-y-2">
										{sorted.map((tool) => (
											<div key={tool.id} className="flex items-center justify-between gap-3">
												<span className="shrink-0 text-muted-foreground">{tool.name}</span>
												<div className="flex min-w-0 items-center gap-1.5">
													<code className="truncate font-mono text-[11px] text-muted-foreground" title={tool.configPath}>
														{tool.configPath}
													</code>
													<button
														type="button"
														onClick={() => void handleCopy(`cfg:${tool.id}`, tool.configPath, `${tool.name} config path`)}
														aria-label={`Copy ${tool.name} config path`}
														className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
													>
														{copiedKey === `cfg:${tool.id}` ? (
															<Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
														) : (
															<Copy className="h-3 w-3" />
														)}
													</button>
												</div>
											</div>
										))}
									</div>
								</div>
							)}
						</div>
					</div>
				</PageHeader>
			</div>
		</div>
	);
}
