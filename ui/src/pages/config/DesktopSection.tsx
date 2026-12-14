import { useCallback, useEffect, useState } from "react";
import { Download, FolderOpen, Loader2, RefreshCw, RotateCw } from "lucide-react";
import { Button } from "@/ui/components/ui/button";
import { Badge } from "@/ui/components/ui/knowns/badge";
import { SettingsRow, SettingsSection } from "@/ui/components/ui/knowns/blocks/settings/settings-layout";
import { Switch } from "@/ui/components/ui/knowns/switch";
import { toast } from "@/ui/components/ui/sonner";
import { DesktopUpdateDialog } from "@/ui/components/organisms/DesktopUpdateDialog";
import {
	checkForUpdates,
	getDesktopInfo,
	getDesktopSettings,
	listenDesktopSettingsChanged,
	openLogsFolder,
	openUpdaterWindow,
	restartMcpSessions,
	updateDesktopSettings,
	type DesktopInfo,
	type DesktopSettings,
	type DesktopSettingsPatch,
	type UpdateCheckResult,
} from "@/ui/lib/desktop";

function describeCliSyncStatus(status?: string): { label: string; tone: "success" | "info" | "warning" | "neutral" } {
	if (!status || status === "synced") return { label: "Synced", tone: "success" };
	if (status === "up_to_date") return { label: "Up to date", tone: "success" };
	if (status.startsWith("newer_installed:")) {
		const ver = status.slice("newer_installed:".length);
		return { label: `Newer CLI v${ver} kept`, tone: "info" };
	}
	if (status === "locked") return { label: "In use (pending restart)", tone: "warning" };
	return { label: status, tone: "neutral" };
}

export function DesktopSection() {
	const [info, setInfo] = useState<DesktopInfo | null>(null);
	const [settings, setSettings] = useState<DesktopSettings>({
		closeToTray: true,
		startMinimized: false,
		autoCheckUpdates: true,
		skippedVersion: null,
		openAtLogin: false,
	});
	const [loading, setLoading] = useState(true);
	const [savingKey, setSavingKey] = useState<string | null>(null);
	const [checkingUpdate, setCheckingUpdate] = useState(false);
	const [restartingMcp, setRestartingMcp] = useState(false);
	const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null);
	const [updateDialogOpen, setUpdateDialogOpen] = useState(false);

	useEffect(() => {
		let active = true;
		void Promise.all([getDesktopInfo(), getDesktopSettings()]).then(([desktopInfo, desktopSettings]) => {
			if (!active) return;
			setInfo(desktopInfo);
			setSettings(desktopSettings);
			setLoading(false);
		});

		let unlisten: (() => void) | null = null;
		void listenDesktopSettingsChanged((next) => {
			if (active) setSettings(next);
		}).then((fn) => {
			if (active) unlisten = fn;
			else fn();
		});

		return () => {
			active = false;
			unlisten?.();
		};
	}, []);

	const applyPatch = useCallback(async (key: string, patch: DesktopSettingsPatch) => {
		setSavingKey(key);
		try {
			const updated = await updateDesktopSettings(patch);
			setSettings(updated);
		} catch (err) {
			toast.error("Failed to save desktop setting", {
				description: err instanceof Error ? err.message : String(err),
			});
		} finally {
			setSavingKey(null);
		}
	}, []);

	const handleOpenUpdateWindow = async () => {
		const opened = await openUpdaterWindow();
		if (!opened) {
			setUpdateDialogOpen(true);
		}
	};

	const handleCheckUpdates = async () => {
		setCheckingUpdate(true);
		try {
			const result = await checkForUpdates();
			setUpdateResult(result);
			const opened = await openUpdaterWindow();
			if (!opened) {
				if (result.hasUpdate && result.latestVersion) {
					setUpdateDialogOpen(true);
				} else {
					toast.success("Knowns Desktop is up to date", {
						description: result.currentVersion ? `Running v${result.currentVersion}` : undefined,
					});
				}
			}
		} finally {
			setCheckingUpdate(false);
		}
	};

	const handleRestartMcp = async () => {
		setRestartingMcp(true);
		try {
			const res = await restartMcpSessions();
			if (res.stopped.length === 0 && res.stillRunning.length === 0) {
				toast.info("No active MCP sessions found");
			} else if (res.stillRunning.length > 0) {
				toast.warning(
					`Stopped ${res.stopped.length} MCP session(s); ${res.stillRunning.length} still running.`,
				);
			} else {
				toast.success(
					`Reloaded ${res.stopped.length} MCP session(s). AI tools will reconnect on the latest CLI automatically.`,
				);
			}
		} catch (err) {
			toast.error("Could not restart MCP sessions", {
				description: err instanceof Error ? err.message : String(err),
			});
		} finally {
			setRestartingMcp(false);
		}
	};

	const handleOpenLogs = async () => {
		try {
			await openLogsFolder();
		} catch (err) {
			toast.error("Could not open logs folder", {
				description: err instanceof Error ? err.message : String(err),
			});
		}
	};

	if (loading) {
		return (
			<div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
				<Loader2 className="h-4 w-4 animate-spin" />
				Loading desktop settings…
			</div>
		);
	}

	const syncBadge = describeCliSyncStatus(info?.cliSyncStatus);
	const isMac = info?.platform === "macos";

	return (
		<>
			<SettingsSection
				id="settings-desktop-startup"
				title={isMac ? "Startup & Menu Bar" : "Startup & System Tray"}
				description="Control how Knowns launches and stays available in the background."
			>
				<SettingsRow
					label="Launch Knowns at login"
					description="Automatically start Knowns when you sign in to your computer."
					htmlFor="desktop-open-at-login"
				>
					<Switch
						id="desktop-open-at-login"
						aria-label="Launch Knowns at login"
						checked={settings.openAtLogin}
						disabled={savingKey === "openAtLogin"}
						onCheckedChange={(checked) => void applyPatch("openAtLogin", { openAtLogin: checked })}
					/>
				</SettingsRow>

				<SettingsRow
					label={isMac ? "Keep running in menu bar when closed" : "Minimize to system tray when closed"}
					description="Closing the main window hides Knowns to the tray instead of quitting the local server."
					htmlFor="desktop-close-to-tray"
				>
					<Switch
						id="desktop-close-to-tray"
						aria-label="Keep running in tray when closed"
						checked={settings.closeToTray}
						disabled={savingKey === "closeToTray"}
						onCheckedChange={(checked) => void applyPatch("closeToTray", { closeToTray: checked })}
					/>
				</SettingsRow>

				<SettingsRow
					label={isMac ? "Start hidden in menu bar" : "Start minimized to tray"}
					description="Launch quietly in the background without popping open the main window."
					htmlFor="desktop-start-minimized"
				>
					<Switch
						id="desktop-start-minimized"
						aria-label="Start minimized to tray"
						checked={settings.startMinimized}
						disabled={savingKey === "startMinimized"}
						onCheckedChange={(checked) => void applyPatch("startMinimized", { startMinimized: checked })}
					/>
				</SettingsRow>
			</SettingsSection>

			<SettingsSection
				id="settings-desktop-updates"
				title="Updates"
				description="Check for new Knowns Desktop releases and install them directly in-app."
				actions={
					<Badge tone="neutral" size="sm" className="tabular-nums">
						v{(info?.appVersion || "0.1.0").replace(/^v/, "")}
					</Badge>
				}
			>
				<SettingsRow
					label="Automatically check for updates"
					description="Periodically check GitHub Releases for new Knowns Desktop versions."
					htmlFor="desktop-auto-updates"
				>
					<Switch
						id="desktop-auto-updates"
						aria-label="Automatically check for updates"
						checked={settings.autoCheckUpdates}
						disabled={savingKey === "autoCheckUpdates"}
						onCheckedChange={(checked) =>
							void applyPatch("autoCheckUpdates", { autoCheckUpdates: checked })
						}
					/>
				</SettingsRow>

				<SettingsRow
					label="App updates"
					description={
						updateResult?.hasUpdate && updateResult.latestVersion
							? `Version v${updateResult.latestVersion.replace(/^v/, "")} is available.`
							: "Download and verify signed/SHA-256 releases from GitHub."
					}
				>
					<div className="flex items-center gap-2">
						{updateResult?.hasUpdate && updateResult.latestVersion && (
							<Button size="sm" onClick={() => void handleOpenUpdateWindow()} className="gap-1.5">
								<Download className="h-3.5 w-3.5" />
								View v{updateResult.latestVersion.replace(/^v/, "")}
							</Button>
						)}
						<Button
							variant="outline"
							size="sm"
							disabled={checkingUpdate}
							onClick={() => void handleCheckUpdates()}
							className="gap-1.5"
						>
							{checkingUpdate ? (
								<Loader2 className="h-3.5 w-3.5 animate-spin" />
							) : (
								<RefreshCw className="h-3.5 w-3.5" />
							)}
							Check for updates
						</Button>
					</div>
				</SettingsRow>

				{settings.skippedVersion && (
					<SettingsRow
						label="Skipped release"
						description={`Update prompts for v${settings.skippedVersion} are currently muted.`}
					>
						<Button
							variant="outline"
							size="sm"
							disabled={savingKey === "skippedVersion"}
							onClick={() => void applyPatch("skippedVersion", { skippedVersion: null })}
						>
							Clear skip
						</Button>
					</SettingsRow>
				)}
			</SettingsSection>

			<SettingsSection
				id="settings-desktop-cli-diagnostics"
				title="CLI, MCP & Diagnostics"
				description="Manage the synced CLI binary used by AI tools and inspect local runtime logs."
			>
				<SettingsRow
					label="Synced CLI binary"
					description={
						<span className="font-mono text-[12px] break-all">
							{info?.syncedBinaryPath || "~/.knowns/bin/knowns"}
						</span>
					}
				>
					<Badge tone={syncBadge.tone} size="sm">
						{syncBadge.label}
					</Badge>
				</SettingsRow>

				<SettingsRow
					label="Reload active MCP sessions"
					description="Gracefully stop running knowns MCP processes so Claude, Cursor, Codex, and Antigravity reconnect on the latest CLI binary."
				>
					<Button
						variant="outline"
						size="sm"
						disabled={restartingMcp}
						onClick={() => void handleRestartMcp()}
						className="gap-1.5"
					>
						{restartingMcp ? (
							<Loader2 className="h-3.5 w-3.5 animate-spin" />
						) : (
							<RotateCw className="h-3.5 w-3.5" />
						)}
						Restart MCP
					</Button>
				</SettingsRow>

				<SettingsRow
					label="Logs folder"
					description={
						<span className="font-mono text-[12px] break-all">
							{info?.logsDir || "~/.knowns/logs"}
						</span>
					}
				>
					<Button variant="outline" size="sm" onClick={() => void handleOpenLogs()} className="gap-1.5">
						<FolderOpen className="h-3.5 w-3.5" />
						Open logs
					</Button>
				</SettingsRow>
			</SettingsSection>

			<DesktopUpdateDialog
				open={updateDialogOpen}
				onOpenChange={setUpdateDialogOpen}
				update={updateResult}
				onSkipVersion={(ver) => void applyPatch("skippedVersion", { skippedVersion: ver })}
			/>
		</>
	);
}
