import { useState } from "react";
import { Archive, Loader2 } from "lucide-react";
import { api } from "@/ui/api/client";
import { TaskStatusIcon } from "@/ui/components/atoms/TaskStatusIcon";
import { Button } from "@/ui/components/ui/button";
import { Input } from "@/ui/components/ui/knowns/input";
import { Switch } from "@/ui/components/ui/knowns/switch";
import { SettingsRow, SettingsSection } from "@/ui/components/ui/knowns/blocks/settings/settings-layout";
import { toast } from "@/ui/components/ui/sonner";
import { cn } from "@/ui/lib/utils";
import { getStatusLabel } from "@/ui/utils/colors";
import { DEFAULT_STATUSES, type ConfigDraft } from "./useConfigDraft";

const ARCHIVE_AFTER_PRESETS = [
	{ value: "0d", label: "Immediately" },
	{ value: "7d", label: "7d" },
	{ value: "14d", label: "14d" },
	{ value: "30d", label: "30d" },
] as const;

export function WorkflowSection({ draft }: { draft: ConfigDraft }) {
	const { config, update } = draft;
	const [runningSweep, setRunningSweep] = useState(false);
	// Built-in statuses are fixed; preserve any legacy custom statuses already stored in config as toggle-only rows.
	const extraStatuses = (config.statuses || []).filter((s) => !DEFAULT_STATUSES.includes(s));
	const statuses = [...DEFAULT_STATUSES, ...extraStatuses];
	const visibleColumns = config.visibleColumns ?? statuses;

	const setOnBoard = (status: string, visible: boolean) => {
		const next = visible
			? Array.from(new Set([...visibleColumns, status]))
			: visibleColumns.filter((c) => c !== status);
		// Keep at least one column visible so the board is never empty.
		if (next.length === 0) return;
		update({ visibleColumns: next });
	};

	const lifecycle = config.taskLifecycle || {
		excludeDoneFromDefaultRetrieval: true,
		autoArchive: true,
		archiveAfter: "30d",
		purgeAfter: null,
	};
	const updateLifecycle = (patch: Partial<NonNullable<typeof config.taskLifecycle>>) => update({ taskLifecycle: patch });

	return (
		<>
			<SettingsSection
				id="settings-statuses"
				title="Statuses"
				description="Built-in workflow statuses. Choose which columns are shown or hidden on the Board."
			>
				<ul className="flex flex-col divide-y divide-border/60" aria-label="Task statuses">
					{statuses.map((status) => {
						const onBoard = visibleColumns.includes(status);
						const isLastVisible = onBoard && visibleColumns.length <= 1;
						return (
							<li key={status} className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
								<div className="flex min-w-0 items-center gap-2.5">
									<TaskStatusIcon status={status} className="size-4" />
									<span className="truncate text-[13.5px] font-medium text-foreground">
										{getStatusLabel(status)}
									</span>
									<span className="hidden font-mono text-[11.5px] text-muted-foreground sm:inline">
										{status}
									</span>
								</div>
								<Switch
									aria-label={`Show ${getStatusLabel(status)} on Board`}
									label={onBoard ? "Shown" : "Hidden"}
									checked={onBoard}
									disabled={isLastVisible}
									onCheckedChange={(checked) => setOnBoard(status, checked)}
								/>
							</li>
						);
					})}
				</ul>
			</SettingsSection>

			<SettingsSection
				id="settings-lifecycle"
				title="Task lifecycle"
				description="Keep completed and archived work out of default AI context while preserving it for explicit historical access"
				className="scroll-mt-6"
			>
				<div data-testid="task-lifecycle-settings">
					<SettingsRow label="Exclude done from AI retrieval" description="Human task views still show done Tasks by default">
						<Switch
							aria-label="Exclude done Tasks from default AI retrieval"
							checked={lifecycle.excludeDoneFromDefaultRetrieval}
							onCheckedChange={(checked) => updateLifecycle({ excludeDoneFromDefaultRetrieval: checked })}
						/>
					</SettingsRow>
					<SettingsRow label="Auto-archive" description="When disabled, completed Tasks remain in the done lifecycle state">
						<Switch
							aria-label="Enable automatic Task archival"
							checked={lifecycle.autoArchive}
							onCheckedChange={(checked) => updateLifecycle({ autoArchive: checked })}
						/>
					</SettingsRow>
					<SettingsRow
						label="Archive after"
						description="Choose a preset or enter a duration (e.g. 0d, 7d, 30d, 720h). 0d archives automatically right after a task moves to Done."
					>
						<div className="flex flex-col items-end gap-2 sm:flex-row sm:items-center">
							<div className="flex flex-wrap items-center gap-1" role="group" aria-label="Archive after presets">
								{ARCHIVE_AFTER_PRESETS.map((preset) => {
									const active = lifecycle.archiveAfter.trim() === preset.value;
									return (
										<button
											key={preset.value}
											type="button"
											disabled={!lifecycle.autoArchive}
											onClick={() => updateLifecycle({ archiveAfter: preset.value })}
											className={cn(
												"h-7 rounded-md border px-2 text-[12px] font-medium transition-colors disabled:pointer-events-none disabled:opacity-45",
												active
													? "border-foreground/30 bg-foreground/10 text-foreground"
													: "border-border/70 bg-transparent text-muted-foreground hover:border-border hover:text-foreground",
											)}
										>
											{preset.label}
										</button>
									);
								})}
							</div>
							<Input
								className="w-24 sm:w-28"
								aria-label="Archive completed Tasks after"
								value={lifecycle.archiveAfter}
								onChange={(event) => updateLifecycle({ archiveAfter: event.target.value })}
								disabled={!lifecycle.autoArchive}
								placeholder="30d"
							/>
						</div>
					</SettingsRow>
					<SettingsRow
						label="Run sweep now"
						description="Immediately archive completed tasks that already meet the current retention rule."
					>
						<Button
							type="button"
							variant="outline"
							size="sm"
							disabled={!lifecycle.autoArchive || runningSweep}
							onClick={async () => {
								setRunningSweep(true);
								try {
									const res = await api.runAutoArchive();
									if (res.archived > 0) {
										toast.success(`Archived ${res.archived} completed ${res.archived === 1 ? "task" : "tasks"}`);
									} else {
										toast.info("No completed tasks eligible for auto-archive right now");
									}
								} catch (err) {
									toast.error("Auto-archive failed", {
										description: err instanceof Error ? err.message : String(err),
									});
								} finally {
									setRunningSweep(false);
								}
							}}
							className="h-8 gap-1.5 px-2.5 text-[12.5px]"
						>
							{runningSweep ? <Loader2 className="size-3.5 animate-spin" /> : <Archive className="size-3.5" />}
							<span>{runningSweep ? "Archiving..." : "Run now"}</span>
						</Button>
					</SettingsRow>
				</div>
			</SettingsSection>
		</>
	);
}
