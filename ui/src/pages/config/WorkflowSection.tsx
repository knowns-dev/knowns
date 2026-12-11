import { TaskStatusIcon } from "@/ui/components/atoms/TaskStatusIcon";
import { Input } from "@/ui/components/ui/knowns/input";
import { Switch } from "@/ui/components/ui/knowns/switch";
import { SettingsRow, SettingsSection } from "@/ui/components/ui/knowns/blocks/settings/settings-layout";
import { getStatusLabel } from "@/ui/utils/colors";
import { DEFAULT_STATUSES, type ConfigDraft } from "./useConfigDraft";

export function WorkflowSection({ draft }: { draft: ConfigDraft }) {
	const { config, update } = draft;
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
						description="Backend duration, for example 0d, 30d, or 720h. Zero archives right after every eligibility check passes."
					>
						<Input
							className="sm:w-40"
							aria-label="Archive completed Tasks after"
							value={lifecycle.archiveAfter}
							onChange={(event) => updateLifecycle({ archiveAfter: event.target.value })}
							disabled={!lifecycle.autoArchive}
							placeholder="30d"
						/>
					</SettingsRow>
				</div>
			</SettingsSection>
		</>
	);
}
