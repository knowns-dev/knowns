import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, Check, Copy, Info, Plug, RefreshCw, Sparkles, Unplug } from "lucide-react";
import {
	integrationsApi,
	type IntegrationId,
	type IntegrationInfo,
	type IntegrationStatus,
} from "@/ui/api/client";
import { Badge, type BadgeTone } from "@/ui/components/ui/knowns/badge";
import { PageHeader } from "@/ui/components/ui/knowns/blocks/page-header";
import { Button } from "@/ui/components/ui/knowns/button";
import { Card } from "@/ui/components/ui/knowns/card";
import { toast } from "@/ui/components/ui/sonner";
import { writeClipboard } from "@/ui/lib/knowns/utils";
import { formatFriendlyIntegrationError, sortIntegrations } from "@/ui/lib/onboardingFlow";

interface ToolNotice {
	kind: "restart" | "warning" | "error";
	message: string;
}

const STATUS_BADGE: Record<IntegrationStatus, { label: string; tone: BadgeTone; dot: boolean }> = {
	connected: { label: "Connected", tone: "success", dot: true },
	ready: { label: "Ready to connect", tone: "info", dot: true },
	not_installed: { label: "Not installed", tone: "neutral", dot: false },
};

export default function IntegrationsPage() {
	const [integrations, setIntegrations] = useState<IntegrationInfo[]>([]);
	const [syncedBinaryPath, setSyncedBinaryPath] = useState("");
	const [loading, setLoading] = useState(true);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [busyId, setBusyId] = useState<IntegrationId | null>(null);
	const [notices, setNotices] = useState<Partial<Record<IntegrationId, ToolNotice>>>({});
	const [copiedKey, setCopiedKey] = useState<string | null>(null);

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
	const detectedCount = useMemo(() => sorted.filter((i) => i.installed).length, [sorted]);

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

	const handleToggle = async (tool: IntegrationInfo) => {
		setBusyId(tool.id);
		setNotices((prev) => {
			const next = { ...prev };
			delete next[tool.id];
			return next;
		});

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
							message: res.restartHint || res.integration.restartHint || `Restart ${tool.name} to activate Knowns.`,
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
			<div className="mx-auto w-full max-w-4xl px-4 py-5 sm:px-6">
				<PageHeader
					title="AI Connect"
					status={{
						label: loading
							? "Checking tools"
							: connectedCount > 0
								? `${connectedCount} connected`
								: `${detectedCount} ready`,
						tone: connectedCount > 0 ? "success" : "info",
						dot: true,
					}}
					description="Connect your AI coding tools to Knowns with one click. Existing tool settings and other MCP servers are always preserved."
					actions={[
						{
							id: "refresh",
							label: "Refresh",
							icon: <RefreshCw className="h-4 w-4" />,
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
						{/* Summary bar */}
						<Card className="px-5 py-4">
							<div className="flex flex-wrap items-baseline justify-between gap-4">
								<div className="flex flex-wrap items-baseline gap-6">
									<div className="flex items-baseline gap-2">
										<span className="text-2xl font-semibold tracking-tight tabular-nums">
											{loading ? "-" : connectedCount}
										</span>
										<span className="text-xs text-muted-foreground">Connected</span>
									</div>
									<div className="flex items-baseline gap-2">
										<span className="text-2xl font-semibold tracking-tight tabular-nums">
											{loading ? "-" : detectedCount}
										</span>
										<span className="text-xs text-muted-foreground">Detected on this computer</span>
									</div>
									<div className="flex items-baseline gap-2">
										<span className="text-2xl font-semibold tracking-tight tabular-nums">
											{loading ? "-" : sorted.length}
										</span>
										<span className="text-xs text-muted-foreground">Supported tools</span>
									</div>
								</div>

								{syncedBinaryPath && (
									<div className="flex items-center gap-2 text-xs text-muted-foreground">
										<span className="hidden sm:inline">MCP executable:</span>
										<code className="max-w-[240px] truncate rounded bg-muted px-2 py-0.5 font-mono text-[11px] text-foreground" title={syncedBinaryPath}>
											{syncedBinaryPath}
										</code>
										<Button
											size="xs"
											variant="ghost"
											aria-label="Copy MCP executable path"
											icon={copiedKey === "binary" ? <Check className="text-emerald-600 dark:text-emerald-400" /> : <Copy />}
											onClick={() => void handleCopy("binary", syncedBinaryPath, "MCP path")}
										/>
									</div>
								)}
							</div>
						</Card>

						{loadError && (
							<div
								role="alert"
								className="flex items-start gap-3 rounded-xl border border-amber-500/35 bg-amber-500/10 px-4 py-3 text-sm text-amber-900 dark:text-amber-200"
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

						{/* Tool cards */}
						{loading && sorted.length === 0 ? (
							<div className="grid gap-3">
								{[0, 1, 2, 3].map((idx) => (
									<Card key={idx} className="px-5 py-4">
										<div className="flex items-center justify-between gap-4">
											<div className="space-y-2 flex-1">
												<div className="h-4 w-32 rounded bg-muted animate-pulse" />
												<div className="h-3 w-64 rounded bg-muted/70 animate-pulse" />
											</div>
											<div className="h-8 w-[116px] rounded-lg bg-muted animate-pulse" />
										</div>
									</Card>
								))}
							</div>
						) : (
							<ul className="space-y-3" aria-label="AI coding tools">
								{sorted.map((tool) => {
									const statusMeta = STATUS_BADGE[tool.status];
									const isBusy = busyId === tool.id;
									const notice = notices[tool.id];
									const showSteadyRestart =
										!notice && tool.connected && tool.needsRestart && tool.restartHint;

									return (
										<li key={tool.id}>
											<Card className="px-5 py-4 transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out)">
												<div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
													<div className="min-w-0 flex-1">
														<div className="flex flex-wrap items-center gap-2">
															<h2 className="text-[15px] font-semibold tracking-tight text-foreground">
																{tool.name}
															</h2>
															<Badge tone={statusMeta.tone} dot={statusMeta.dot} size="sm">
																{statusMeta.label}
															</Badge>
															{tool.connected && tool.skillsSynced && (
																<Badge tone="accent" size="sm" icon={<Sparkles />}>
																	Skills synced
																</Badge>
															)}
														</div>
														<p className="mt-1 text-[13px] text-muted-foreground">
															{tool.description}
														</p>
														{tool.configPath && (
															<div className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
																<span className="shrink-0">Config:</span>
																<code className="truncate font-mono text-[11px]" title={tool.configPath}>
																	{tool.configPath}
																</code>
																<button
																	type="button"
																	onClick={() => void handleCopy(`cfg:${tool.id}`, tool.configPath, `${tool.name} config path`)}
																	aria-label={`Copy ${tool.name} config path`}
																	className="inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors duration-(--kn-dur-fast) ease-(--kn-ease-out) hover:bg-muted hover:text-foreground"
																>
																	{copiedKey === `cfg:${tool.id}` ? (
																		<Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
																	) : (
																		<Copy className="h-3 w-3" />
																	)}
																</button>
															</div>
														)}
													</div>

													<div className="flex shrink-0 items-center sm:pl-4">
														<Button
															size="sm"
															variant={tool.connected ? "secondary" : tool.installed ? "primary" : "secondary"}
															loading={isBusy}
															disabled={busyId !== null && !isBusy}
															icon={tool.connected ? <Unplug /> : <Plug />}
															onClick={() => void handleToggle(tool)}
															className="min-w-[120px]"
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
												</div>

												{notice && (
													<div
														role={notice.kind === "error" ? "alert" : "status"}
														className={
															notice.kind === "error"
																? "mt-4 flex items-start gap-2.5 border-t border-border/60 pt-4 text-xs text-amber-800 dark:text-amber-300"
																: notice.kind === "warning"
																	? "mt-4 flex items-start gap-2.5 border-t border-border/60 pt-4 text-xs text-amber-800 dark:text-amber-300"
																	: "mt-4 flex items-start gap-2.5 border-t border-border/60 pt-4 text-xs text-sky-700 dark:text-sky-300"
														}
													>
														{notice.kind === "restart" ? (
															<Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
														) : (
															<AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
														)}
														<span className="leading-relaxed">{notice.message}</span>
													</div>
												)}

												{showSteadyRestart && (
													<div className="mt-4 flex items-start gap-2 border-t border-border/60 pt-4 text-xs text-muted-foreground">
														<Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
														<span>{tool.restartHint}</span>
													</div>
												)}
											</Card>
										</li>
									);
								})}
							</ul>
						)}
					</div>
				</PageHeader>
			</div>
		</div>
	);
}
