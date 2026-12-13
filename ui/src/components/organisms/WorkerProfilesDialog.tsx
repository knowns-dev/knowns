import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
	ArrowLeft,
	Cpu,
	FolderGit2,
	GitBranch,
	Loader2,
	Pencil,
	Plus,
	ShieldCheck,
	Sparkles,
	StopCircle,
	Trash2,
	Zap,
} from "lucide-react";
import type {
	WorkerAgentId,
	WorkerAgentInfo,
	WorkerExecutionMode,
	WorkerProfile,
} from "@/ui/api/client";
import { WorkerAgentIcon } from "@/ui/components/atoms/WorkerAgentIcon";
import { Button } from "@/ui/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/ui/components/ui/dialog";
import { Input } from "@/ui/components/ui/input";
import { Label } from "@/ui/components/ui/label";
import { Switch } from "@/ui/components/ui/switch";
import { Textarea } from "@/ui/components/ui/textarea";
import { useWorkers } from "@/ui/contexts/WorkersContext";
import { cn } from "@/ui/lib/utils";
import {
	buildWorkerProfileId,
	formatExecutionModeLabel,
	getAgentDisplayName,
	isProfileAutoStartEnabled,
	normalizeProfileAssignee,
	resolveDefaultWorkerAgent,
} from "./workerHelpers";

const CUSTOM_MODEL_SENTINEL = "__custom_model__";

const FALLBACK_AGENTS: WorkerAgentInfo[] = [
	{
		id: "claude",
		name: "Claude Code",
		command: "claude",
		installed: false,
		description: "Anthropic Claude Code CLI",
		defaultArgs: [],
		supportsAutoApprove: true,
	},
	{
		id: "codex",
		name: "Codex",
		command: "codex",
		installed: false,
		description: "OpenAI Codex CLI",
		defaultArgs: [],
		supportsAutoApprove: true,
	},
	{
		id: "agy",
		name: "Antigravity",
		command: "agy",
		installed: false,
		description: "Antigravity CLI",
		defaultArgs: [],
		supportsAutoApprove: true,
	},
	{
		id: "opencode",
		name: "OpenCode",
		command: "opencode",
		installed: false,
		description: "OpenCode terminal coding agent",
		defaultArgs: [],
		supportsAutoApprove: false,
	},
	{
		id: "pi",
		name: "Pi",
		command: "pi",
		installed: false,
		description: "Pi lightweight coding agent CLI",
		defaultArgs: [],
		supportsAutoApprove: false,
	},
	{
		id: "kiro",
		name: "Kiro",
		command: "kiro-cli",
		installed: false,
		description: "AWS Kiro spec-driven CLI",
		defaultArgs: ["chat"],
		supportsAutoApprove: false,
	},
	{
		id: "grok",
		name: "Grok Bot",
		command: "grok",
		installed: false,
		description: "xAI Grok CLI coding agent",
		defaultArgs: [],
		supportsAutoApprove: false,
	},
	{
		id: "devin",
		name: "Devin",
		command: "devin",
		installed: false,
		description: "Cognition Devin CLI",
		defaultArgs: [],
		supportsAutoApprove: false,
	},
	{
		id: "custom",
		name: "Custom CLI",
		command: "custom",
		installed: true,
		description: "Run any local CLI command",
		defaultArgs: [],
		supportsAutoApprove: false,
	},
];

export interface WorkerProfilesDialogProps {
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
}

interface ProfileDraft {
	id: string | null; // null when creating a new profile
	name: string;
	assignee: string;
	assigneeTouched: boolean;
	agent: WorkerAgentId;
	selectedModel: string;
	customModel: string;
	mode: WorkerExecutionMode;
	autoApprove: boolean;
	autoStartOnInProgress: boolean;
	instructions: string;
	customCommand: string;
}

function resolveModelSelectState(
	agentId: WorkerAgentId,
	model: string | undefined,
	agentList: readonly WorkerAgentInfo[],
): { selectedModel: string; customModel: string } {
	const trimmed = model?.trim() ?? "";
	if (!trimmed) return { selectedModel: "", customModel: "" };
	const info = agentList.find((entry) => entry.id === agentId);
	const models = info?.models ?? [];
	if (models.some((m) => m.id === trimmed)) {
		return { selectedModel: trimmed, customModel: "" };
	}
	return { selectedModel: CUSTOM_MODEL_SENTINEL, customModel: trimmed };
}

export function WorkerProfilesDialog({
	open: controlledOpen,
	onOpenChange,
}: WorkerProfilesDialogProps) {
	const {
		status,
		agents,
		agentsLoading,
		profilesDialogOpen,
		refreshAgents,
		updatePreferences,
		closeProfilesDialog,
	} = useWorkers();

	const isOpen = controlledOpen ?? profilesDialogOpen;
	const profiles = useMemo(() => status?.preferences.profiles ?? [], [status?.preferences.profiles]);
	const globalAutoStart = status?.preferences.autoStartOnInProgress !== false;
	const globalAutoStop = status?.preferences.autoStopOnDone !== false;
	const agentList = agents.length > 0 ? agents : FALLBACK_AGENTS;

	const [view, setView] = useState<"list" | "form">("list");
	const [draft, setDraft] = useState<ProfileDraft | null>(null);
	const [saving, setSaving] = useState(false);
	const [busyProfileId, setBusyProfileId] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (!isOpen) return;
		setError(null);
		setView("list");
		setDraft(null);
		if (agents.length === 0 && !agentsLoading) {
			void refreshAgents();
		}
	}, [isOpen, agents.length, agentsLoading, refreshAgents]);

	const handleOpenChange = (nextOpen: boolean) => {
		if (saving) return;
		if (onOpenChange) {
			onOpenChange(nextOpen);
		} else if (!nextOpen) {
			closeProfilesDialog();
		}
	};

	const handleToggleGlobalAutoStart = async (checked: boolean) => {
		setSaving(true);
		setError(null);
		try {
			await updatePreferences({ autoStartOnInProgress: checked });
		} catch (err) {
			setError(err instanceof Error ? err.message : "Could not update auto-start setting");
		} finally {
			setSaving(false);
		}
	};

	const handleToggleGlobalAutoStop = async (checked: boolean) => {
		setSaving(true);
		setError(null);
		try {
			await updatePreferences({ autoStopOnDone: checked });
		} catch (err) {
			setError(err instanceof Error ? err.message : "Could not update auto-stop setting");
		} finally {
			setSaving(false);
		}
	};

	const handleToggleProfileAutoRun = async (profile: WorkerProfile) => {
		setBusyProfileId(profile.id);
		setError(null);
		try {
			const nextProfiles = profiles.map((item) =>
				item.id === profile.id
					? { ...item, autoStartOnInProgress: item.autoStartOnInProgress === false }
					: item,
			);
			await updatePreferences({
				profiles: nextProfiles,
				autoStartOnInProgress: globalAutoStart,
			});
		} catch (err) {
			setError(err instanceof Error ? err.message : "Could not update profile");
		} finally {
			setBusyProfileId(null);
		}
	};

	const handleDeleteProfile = async (profile: WorkerProfile) => {
		setBusyProfileId(profile.id);
		setError(null);
		try {
			const nextProfiles = profiles.filter((item) => item.id !== profile.id);
			await updatePreferences({
				profiles: nextProfiles,
				autoStartOnInProgress: globalAutoStart,
			});
		} catch (err) {
			setError(err instanceof Error ? err.message : "Could not delete profile");
		} finally {
			setBusyProfileId(null);
		}
	};

	const openCreateForm = () => {
		const defaultAgent = resolveDefaultWorkerAgent(agentList, status?.preferences.defaultAgent);
		const savedModel = status?.preferences.defaultModels?.[defaultAgent];
		const modelState = resolveModelSelectState(defaultAgent, savedModel, agentList);
		setError(null);
		setDraft({
			id: null,
			name: "",
			assignee: "",
			assigneeTouched: false,
			agent: defaultAgent,
			selectedModel: modelState.selectedModel,
			customModel: modelState.customModel,
			mode: status?.preferences.defaultExecutionMode ?? "worktree",
			autoApprove: status?.preferences.autoApprove ?? false,
			autoStartOnInProgress: true,
			instructions: "",
			customCommand: "",
		});
		setView("form");
	};

	const openEditForm = (profile: WorkerProfile) => {
		const modelState = resolveModelSelectState(profile.agent, profile.model, agentList);
		setError(null);
		setDraft({
			id: profile.id,
			name: profile.name,
			assignee: profile.assignee,
			assigneeTouched: true,
			agent: profile.agent,
			selectedModel: modelState.selectedModel,
			customModel: modelState.customModel,
			mode: profile.mode ?? status?.preferences.defaultExecutionMode ?? "worktree",
			autoApprove: profile.autoApprove ?? false,
			autoStartOnInProgress: profile.autoStartOnInProgress !== false,
			instructions: profile.instructions ?? "",
			customCommand: profile.customCommand ?? "",
		});
		setView("form");
	};

	const handleDraftAgentChange = (nextAgent: WorkerAgentId) => {
		setDraft((prev) => {
			if (!prev) return prev;
			const savedModel = status?.preferences.defaultModels?.[nextAgent];
			const modelState = resolveModelSelectState(nextAgent, savedModel, agentList);
			return {
				...prev,
				agent: nextAgent,
				selectedModel: modelState.selectedModel,
				customModel: modelState.customModel,
			};
		});
	};

	const handleSaveDraft = async (event: FormEvent) => {
		event.preventDefault();
		if (!draft) return;

		const trimmedName = draft.name.trim();
		const normalizedAssignee = normalizeProfileAssignee(draft.assignee);
		if (!trimmedName) {
			setError("Enter a profile name.");
			return;
		}
		if (!normalizedAssignee) {
			setError("Enter an assignee handle (e.g. @antigravity-ui).");
			return;
		}
		if (draft.agent === "custom" && !draft.customCommand.trim()) {
			setError("Enter a custom command for Custom CLI profiles.");
			return;
		}

		const duplicateAssignee = profiles.find(
			(item) =>
				item.id !== draft.id &&
				normalizeProfileAssignee(item.assignee).toLowerCase() === normalizedAssignee.toLowerCase(),
		);
		if (duplicateAssignee) {
			setError(`Assignee ${normalizedAssignee} is already used by "${duplicateAssignee.name}".`);
			return;
		}

		const effectiveModel =
			draft.agent === "custom"
				? undefined
				: draft.selectedModel === CUSTOM_MODEL_SENTINEL
					? draft.customModel.trim() || undefined
					: draft.selectedModel.trim() || undefined;

		const profileId =
			draft.id ??
			buildWorkerProfileId(
				trimmedName,
				profiles.map((p) => p.id),
			);

		const nextProfile: WorkerProfile = {
			id: profileId,
			name: trimmedName,
			assignee: normalizedAssignee,
			agent: draft.agent,
			...(effectiveModel ? { model: effectiveModel } : {}),
			mode: draft.mode,
			autoApprove: draft.autoApprove,
			autoStartOnInProgress: draft.autoStartOnInProgress,
			...(draft.instructions.trim() ? { instructions: draft.instructions.trim() } : {}),
			...(draft.agent === "custom" && draft.customCommand.trim()
				? { customCommand: draft.customCommand.trim() }
				: {}),
		};

		const nextProfiles = draft.id
			? profiles.map((item) => (item.id === draft.id ? nextProfile : item))
			: [...profiles, nextProfile];

		setSaving(true);
		setError(null);
		try {
			await updatePreferences({
				profiles: nextProfiles,
				autoStartOnInProgress: globalAutoStart,
			});
			setView("list");
			setDraft(null);
		} catch (err) {
			setError(err instanceof Error ? err.message : "Could not save worker profile");
		} finally {
			setSaving(false);
		}
	};

	const draftAgentInfo = draft ? agentList.find((entry) => entry.id === draft.agent) : undefined;
	const draftAgentModels = draftAgentInfo?.models ?? [];

	return (
		<Dialog open={isOpen} onOpenChange={handleOpenChange}>
			<DialogContent className="max-w-xl gap-4 p-6">
				{view === "list" ? (
					<>
						<DialogHeader className="space-y-1 text-left">
							<DialogTitle className="text-base font-semibold tracking-tight">
								Worker Profiles
							</DialogTitle>
							<DialogDescription className="text-xs leading-relaxed text-muted-foreground">
								Map assignee handles like <code className="font-mono">@antigravity</code> or{" "}
								<code className="font-mono">@claude-code</code> to a CLI agent, model, and instructions.
							</DialogDescription>
						</DialogHeader>

						{/* Global Automation Toggles */}
						<div className="divide-y divide-border/70 rounded-xl border border-border/80 bg-muted/30">
							<div className="flex items-center justify-between gap-3 px-3.5 py-3">
								<div className="min-w-0 space-y-0.5">
									<div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
										<Zap className="size-3.5 text-amber-500" />
										<span>Auto-start assigned worker when a task moves to In Progress</span>
									</div>
									<p className="text-[11px] leading-relaxed text-muted-foreground">
										Moving a task assigned to an enabled profile into In Progress starts a worker automatically.
									</p>
								</div>
								<Switch
									checked={globalAutoStart}
									disabled={saving}
									onCheckedChange={(checked) => void handleToggleGlobalAutoStart(checked)}
									aria-label="Auto-start assigned worker when a task moves to In Progress"
								/>
							</div>

							<div className="flex items-center justify-between gap-3 px-3.5 py-3">
								<div className="min-w-0 space-y-0.5">
									<div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
										<StopCircle className="size-3.5 text-muted-foreground" />
										<span>Auto-stop running worker when its task is marked Done</span>
									</div>
									<p className="text-[11px] leading-relaxed text-muted-foreground">
										Marking a task as Done stops any worker still running on it automatically.
									</p>
								</div>
								<Switch
									checked={globalAutoStop}
									disabled={saving}
									onCheckedChange={(checked) => void handleToggleGlobalAutoStop(checked)}
									aria-label="Auto-stop running worker when its task is marked Done"
								/>
							</div>
						</div>

						{/* Profile List */}
						<div className="space-y-2.5">
							<div className="flex items-center justify-between">
								<span className="text-xs font-medium text-foreground">
									Configured Profiles ({profiles.length})
								</span>
								<Button
									type="button"
									size="sm"
									variant="outline"
									onClick={openCreateForm}
									disabled={saving}
									className="h-7 gap-1 px-2.5 text-xs"
								>
									<Plus className="size-3.5" />
									New Profile
								</Button>
							</div>

							{profiles.length === 0 ? (
								<div className="rounded-xl border border-dashed border-border/80 bg-muted/20 px-4 py-7 text-center">
									<div className="mx-auto flex size-9 items-center justify-center rounded-lg border border-border/70 bg-background text-muted-foreground">
										<Sparkles className="size-4" />
									</div>
									<p className="mt-2.5 text-xs font-medium text-foreground">
										No worker profiles yet
									</p>
									<p className="mt-1 text-[11.5px] text-muted-foreground">
										Create a profile to assign tasks directly to an AI agent and auto-start work on In Progress.
									</p>
									<Button
										type="button"
										size="sm"
										onClick={openCreateForm}
										className="mt-3.5 h-8 gap-1.5 text-xs"
									>
										<Plus className="size-3.5" />
										Create first profile
									</Button>
								</div>
							) : (
								<div className="max-h-[320px] space-y-2 overflow-y-auto pr-0.5">
									{profiles.map((profile) => {
										const profileAuto = profile.autoStartOnInProgress !== false;
										const effectiveAuto = isProfileAutoStartEnabled(profile, globalAutoStart);
										const isBusy = busyProfileId === profile.id;
										const modeLabel = formatExecutionModeLabel(profile.mode ?? "worktree");
										return (
											<div
												key={profile.id}
												className="flex items-start justify-between gap-3 rounded-xl border border-border/80 bg-background px-3.5 py-2.5 transition-colors hover:border-foreground/25"
											>
												<div className="flex min-w-0 flex-1 items-start gap-2.5">
													<span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/40">
														<WorkerAgentIcon agent={profile.agent} className="size-4" />
													</span>
													<div className="min-w-0 flex-1 space-y-1">
														<div className="flex flex-wrap items-center gap-1.5">
															<span className="truncate text-[13px] font-medium text-foreground">
																{profile.name}
															</span>
															<span className="rounded-md border border-border/70 bg-muted/60 px-1.5 py-0.5 font-mono text-[10.5px] text-foreground/90">
																{profile.assignee}
															</span>
														</div>
														<div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
															<span>{getAgentDisplayName(profile.agent, agentList)}</span>
															{profile.model && (
																<>
																	<span aria-hidden>·</span>
																	<code className="max-w-[180px] truncate rounded bg-muted/60 px-1 py-0.5 font-mono text-[10.5px] text-foreground/80">
																		{profile.model}
																	</code>
																</>
															)}
															<span aria-hidden>·</span>
															<span className="inline-flex items-center gap-1">
																{profile.mode === "direct" ? (
																	<FolderGit2 className="size-3" />
																) : (
																	<GitBranch className="size-3" />
																)}
																{modeLabel}
															</span>
														</div>
													</div>
												</div>

												<div className="flex shrink-0 items-center gap-1.5">
													<button
														type="button"
														disabled={isBusy || saving}
														onClick={() => void handleToggleProfileAutoRun(profile)}
														title={
															effectiveAuto
																? "Auto-run enabled (click to disable)"
																: profileAuto && !globalAutoStart
																	? "Profile auto-run is on, paused by global toggle"
																	: "Auto-run disabled (click to enable)"
														}
														className={cn(
															"inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border px-2 text-[10.5px] font-medium transition-colors disabled:opacity-50",
															effectiveAuto
																? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/15 dark:border-emerald-400/30 dark:bg-emerald-400/10 dark:text-emerald-300"
																: profileAuto
																	? "border-amber-500/30 bg-amber-500/10 text-amber-800 hover:bg-amber-500/15 dark:border-amber-400/30 dark:bg-amber-400/10 dark:text-amber-300"
																	: "border-border bg-muted/40 text-muted-foreground hover:bg-muted",
														)}
													>
														{isBusy ? (
															<Loader2 className="size-2.5 animate-spin" />
														) : (
															<Zap className="size-2.5" />
														)}
														<span>Auto-run</span>
													</button>

													<button
														type="button"
														disabled={isBusy || saving}
														onClick={() => openEditForm(profile)}
														aria-label={`Edit ${profile.name}`}
														title="Edit profile"
														className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
													>
														<Pencil className="size-3.5" />
													</button>
													<button
														type="button"
														disabled={isBusy || saving}
														onClick={() => void handleDeleteProfile(profile)}
														aria-label={`Delete ${profile.name}`}
														title="Delete profile"
														className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
													>
														<Trash2 className="size-3.5" />
													</button>
												</div>
											</div>
										);
									})}
								</div>
							)}
						</div>

						{error && (
							<div
								role="alert"
								className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
							>
								{error}
							</div>
						)}

						<DialogFooter className="pt-1 sm:space-x-0">
							<Button
								type="button"
								variant="outline"
								size="sm"
								onClick={() => handleOpenChange(false)}
							>
								Done
							</Button>
						</DialogFooter>
					</>
				) : (
					draft && (
						<>
							<DialogHeader className="space-y-1 text-left">
								<div className="flex items-center gap-2">
									<button
										type="button"
										disabled={saving}
										onClick={() => {
											setError(null);
											setView("list");
											setDraft(null);
										}}
										className="inline-flex size-7 cursor-pointer items-center justify-center rounded-lg border border-border/70 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
										aria-label="Back to profiles list"
									>
										<ArrowLeft className="size-3.5" />
									</button>
									<DialogTitle className="text-base font-semibold tracking-tight">
										{draft.id ? "Edit Worker Profile" : "New Worker Profile"}
									</DialogTitle>
								</div>
								<DialogDescription className="text-xs leading-relaxed text-muted-foreground">
									Configure the assignee handle, CLI agent, model, and role instructions for this worker.
								</DialogDescription>
							</DialogHeader>

							<form onSubmit={(e) => void handleSaveDraft(e)} className="space-y-3.5">
								{/* Name & Assignee */}
								<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
									<div className="space-y-1.5">
										<Label htmlFor="worker-profile-name" className="text-xs font-medium">
											Profile Name
										</Label>
										<Input
											id="worker-profile-name"
											value={draft.name}
											onChange={(e) => {
												const nextName = e.target.value;
												setDraft((prev) => {
													if (!prev) return prev;
													const autoHandle = !prev.assigneeTouched
														? normalizeProfileAssignee(
																nextName
																	.toLowerCase()
																	.replace(/[^a-z0-9]+/g, "-")
																	.replace(/^-+|-+$/g, ""),
															)
														: prev.assignee;
													return { ...prev, name: nextName, assignee: autoHandle };
												});
											}}
											placeholder="Antigravity (UI Polish)"
											className="h-9 text-xs"
											autoFocus
											required
										/>
									</div>

									<div className="space-y-1.5">
										<Label htmlFor="worker-profile-assignee" className="text-xs font-medium">
											Assignee Handle
										</Label>
										<Input
											id="worker-profile-assignee"
											value={draft.assignee}
											onChange={(e) => {
												const raw = e.target.value;
												setDraft((prev) =>
													prev
														? {
																...prev,
																assigneeTouched: true,
																assignee: raw ? (raw.startsWith("@") ? raw : `@${raw}`) : "",
															}
														: prev,
												);
											}}
											onBlur={() => {
												setDraft((prev) =>
													prev
														? {
																...prev,
																assignee: normalizeProfileAssignee(prev.assignee),
															}
														: prev,
												);
											}}
											placeholder="@antigravity-ui"
											className="h-9 font-mono text-xs"
											required
										/>
									</div>
								</div>

								{/* CLI Agent */}
								<div className="space-y-1.5">
									<span className="text-xs font-medium text-foreground">CLI Agent</span>
									<div
										role="radiogroup"
										aria-label="CLI Agent"
										className="grid grid-cols-2 gap-2"
									>
										{agentList.map((entry) => {
											const selected = draft.agent === entry.id;
											const isCustom = entry.id === "custom";
											return (
												<button
													key={entry.id}
													type="button"
													role="radio"
													aria-checked={selected}
													onClick={() => handleDraftAgentChange(entry.id)}
													className={cn(
														"flex cursor-pointer items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-xs transition-colors",
														selected
															? "border-foreground/70 bg-muted/55 text-foreground shadow-xs"
															: "border-border/80 bg-background text-muted-foreground hover:border-foreground/30 hover:bg-muted/25 hover:text-foreground",
													)}
												>
													<div className="flex min-w-0 items-center gap-2">
														<span className="flex size-6 shrink-0 items-center justify-center rounded-md border border-border/70 bg-background">
															<WorkerAgentIcon agent={entry.id} className="size-3.5" />
														</span>
														<div className="min-w-0">
															<div className="truncate font-medium text-foreground">
																{entry.name}
															</div>
															<div className="truncate font-mono text-[10px] text-muted-foreground">
																{isCustom ? "custom argv" : entry.command}
															</div>
														</div>
													</div>
													{!isCustom && (
														<span
															className={cn(
																"size-1.5 shrink-0 rounded-full",
																entry.installed
																	? "bg-emerald-500"
																	: "bg-stone-300 dark:bg-stone-600",
															)}
															title={entry.installed ? "Installed" : "Not detected on PATH"}
														/>
													)}
												</button>
											);
										})}
									</div>
								</div>

								{/* Model or Custom Command */}
								{draft.agent !== "custom" ? (
									<div className="space-y-1.5">
										<Label
											htmlFor="worker-profile-model"
											className="flex items-center gap-1.5 text-xs font-medium"
										>
											<Cpu className="size-3.5 text-muted-foreground" />
											<span>Model</span>
										</Label>
										<select
											id="worker-profile-model"
											value={draft.selectedModel}
											onChange={(e) =>
												setDraft((prev) =>
													prev ? { ...prev, selectedModel: e.target.value } : prev,
												)
											}
											className="flex h-9 w-full rounded-lg border border-input bg-background px-3 py-1.5 text-xs text-foreground shadow-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
										>
											<option value="">CLI default</option>
											{draftAgentModels.map((m) => (
												<option key={m.id} value={m.id}>
													{m.label} ({m.id})
												</option>
											))}
											<option value={CUSTOM_MODEL_SENTINEL}>Custom model ID...</option>
										</select>

										{draft.selectedModel === CUSTOM_MODEL_SENTINEL && (
											<Input
												value={draft.customModel}
												onChange={(e) =>
													setDraft((prev) =>
														prev ? { ...prev, customModel: e.target.value } : prev,
													)
												}
												placeholder="e.g. gemini-4-neon-high or claude-sonnet-4-6"
												className="h-8 font-mono text-xs"
											/>
										)}
									</div>
								) : (
									<div className="space-y-1.5">
										<Label htmlFor="worker-profile-custom-cmd" className="text-xs font-medium">
											Custom Command
										</Label>
										<Input
											id="worker-profile-custom-cmd"
											value={draft.customCommand}
											onChange={(e) =>
												setDraft((prev) =>
													prev ? { ...prev, customCommand: e.target.value } : prev,
												)
											}
											placeholder="e.g. my-agent --interactive"
											className="h-9 font-mono text-xs"
											required
										/>
									</div>
								)}

								{/* Execution Mode */}
								<div className="space-y-1.5">
									<span className="text-xs font-medium text-foreground">Execution Mode</span>
									<div
										role="radiogroup"
										aria-label="Execution mode"
										className="grid grid-cols-2 gap-2"
									>
										<button
											type="button"
											role="radio"
											aria-checked={draft.mode === "worktree"}
											onClick={() =>
												setDraft((prev) => (prev ? { ...prev, mode: "worktree" } : prev))
											}
											className={cn(
												"flex cursor-pointer items-center gap-2 rounded-xl border px-3 py-2 text-left text-xs transition-colors",
												draft.mode === "worktree"
													? "border-foreground/70 bg-muted/55 text-foreground shadow-xs"
													: "border-border/80 bg-background text-muted-foreground hover:border-foreground/30 hover:bg-muted/25 hover:text-foreground",
											)}
										>
											<GitBranch className="size-3.5 shrink-0" />
											<div className="min-w-0">
												<div className="font-medium text-foreground">Worktree</div>
												<div className="truncate text-[10.5px] text-muted-foreground">
													Isolated branch
												</div>
											</div>
										</button>

										<button
											type="button"
											role="radio"
											aria-checked={draft.mode === "direct"}
											onClick={() =>
												setDraft((prev) => (prev ? { ...prev, mode: "direct" } : prev))
											}
											className={cn(
												"flex cursor-pointer items-center gap-2 rounded-xl border px-3 py-2 text-left text-xs transition-colors",
												draft.mode === "direct"
													? "border-foreground/70 bg-muted/55 text-foreground shadow-xs"
													: "border-border/80 bg-background text-muted-foreground hover:border-foreground/30 hover:bg-muted/25 hover:text-foreground",
											)}
										>
											<FolderGit2 className="size-3.5 shrink-0" />
											<div className="min-w-0">
												<div className="font-medium text-foreground">Direct</div>
												<div className="truncate text-[10.5px] text-muted-foreground">
													Current directory
												</div>
											</div>
										</button>
									</div>
								</div>

								{/* Checkboxes */}
								<div className="space-y-2">
									<label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-border/70 bg-muted/20 px-3 py-2 text-xs transition-colors hover:bg-muted/35 select-none">
										<input
											type="checkbox"
											checked={draft.autoApprove}
											onChange={(e) =>
												setDraft((prev) =>
													prev ? { ...prev, autoApprove: e.target.checked } : prev,
												)
											}
											className="mt-0.5 size-3.5 shrink-0 rounded border-border accent-foreground"
										/>
										<div className="min-w-0 flex-1">
											<div className="flex items-center gap-1.5 font-medium text-foreground">
												<ShieldCheck className="size-3.5 text-muted-foreground" />
												<span>Auto-approve tool permissions</span>
											</div>
											<p className="text-[11px] text-muted-foreground">
												Skip interactive approval prompts when this profile runs.
											</p>
										</div>
									</label>

									<label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-border/70 bg-muted/20 px-3 py-2 text-xs transition-colors hover:bg-muted/35 select-none">
										<input
											type="checkbox"
											checked={draft.autoStartOnInProgress}
											onChange={(e) =>
												setDraft((prev) =>
													prev
														? { ...prev, autoStartOnInProgress: e.target.checked }
														: prev,
												)
											}
											className="mt-0.5 size-3.5 shrink-0 rounded border-border accent-foreground"
										/>
										<div className="min-w-0 flex-1">
											<div className="flex items-center gap-1.5 font-medium text-foreground">
												<Zap className="size-3.5 text-amber-500" />
												<span>Auto-start when moved to In Progress</span>
											</div>
											<p className="text-[11px] text-muted-foreground">
												Automatically start this worker when a task assigned to{" "}
												<code className="font-mono">{draft.assignee || "@handle"}</code> moves to In Progress.
											</p>
										</div>
									</label>
								</div>

								{/* Role Instructions */}
								<div className="space-y-1.5">
									<Label htmlFor="worker-profile-instructions" className="text-xs font-medium">
										Role Instructions{" "}
										<span className="font-normal text-muted-foreground">(optional)</span>
									</Label>
									<Textarea
										id="worker-profile-instructions"
										value={draft.instructions}
										onChange={(e) =>
											setDraft((prev) =>
												prev ? { ...prev, instructions: e.target.value } : prev,
											)
										}
										rows={3}
										placeholder="Focus on frontend polish and run bun run build"
										className="resize-none text-xs leading-relaxed"
									/>
								</div>

								{error && (
									<div
										role="alert"
										className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
									>
										{error}
									</div>
								)}

								<DialogFooter className="gap-2 pt-1 sm:space-x-0">
									<Button
										type="button"
										variant="outline"
										size="sm"
										disabled={saving}
										onClick={() => {
											setError(null);
											setView("list");
											setDraft(null);
										}}
									>
										Cancel
									</Button>
									<Button type="submit" size="sm" disabled={saving} className="min-w-[116px]">
										{saving ? (
											<>
												<Loader2 className="size-3.5 animate-spin" />
												Saving...
											</>
										) : draft.id ? (
											"Save Profile"
										) : (
											"Create Profile"
										)}
									</Button>
								</DialogFooter>
							</form>
						</>
					)
				)}
			</DialogContent>
		</Dialog>
	);
}
