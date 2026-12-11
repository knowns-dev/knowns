import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
	AlertTriangle,
	Cpu,
	FileText,
	FolderGit2,
	GitBranch,
	ListTodo,
	Loader2,
	Play,
	ShieldCheck,
	SlidersHorizontal,
	Users,
	X,
} from "lucide-react";
import type {
	WorkerAgentId,
	WorkerExecutionMode,
	WorkerRecord,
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
import { Textarea } from "@/ui/components/ui/textarea";
import { useHubOptional } from "@/ui/contexts/HubContext";
import {
	useWorkers,
	type WorkerLaunchRequest,
} from "@/ui/contexts/WorkersContext";
import { cn } from "@/ui/lib/utils";
import { resolveDefaultWorkerAgent } from "./workerHelpers";

const CUSTOM_MODEL_SENTINEL = "__custom_model__";

export interface WorkerLaunchDialogProps {
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	initialRequest?: WorkerLaunchRequest | null;
	onLaunched?: (worker: WorkerRecord) => void;
}

export function WorkerLaunchDialog({
	open: controlledOpen,
	onOpenChange,
	initialRequest,
	onLaunched,
}: WorkerLaunchDialogProps) {
	const {
		status,
		agents,
		agentsLoading,
		launchRequest,
		launchDialogOpen,
		refreshAgents,
		updatePreferences,
		startWorker,
		openOnboardingDialog,
		openProfilesDialog,
		closeDialogs,
	} = useWorkers();
	const hub = useHubOptional();

	const isOpen = controlledOpen ?? launchDialogOpen;
	const request = initialRequest !== undefined ? initialRequest : launchRequest;

	const availableProjects = useMemo(() => {
		const list = hub?.summary?.projects ?? [];
		return list.filter((project) => !project.hidden);
	}, [hub?.summary?.projects]);

	const [projectId, setProjectId] = useState("");
	const [taskId, setTaskId] = useState<string | undefined>(undefined);
	const [taskTitle, setTaskTitle] = useState<string | undefined>(undefined);
	const [specPath, setSpecPath] = useState<string | undefined>(undefined);
	const [specTitle, setSpecTitle] = useState<string | undefined>(undefined);
	const [mode, setMode] = useState<WorkerExecutionMode>(
		status?.preferences.defaultExecutionMode ?? "worktree",
	);
	const [agent, setAgent] = useState<WorkerAgentId>(() =>
		resolveDefaultWorkerAgent(agents, status?.preferences.defaultAgent),
	);
	const [selectedModel, setSelectedModel] = useState("");
	const [customModel, setCustomModel] = useState("");
	const [autoApprove, setAutoApprove] = useState<boolean>(
		status?.preferences.autoApprove ?? false,
	);
	const [customCommand, setCustomCommand] = useState("");
	const [prompt, setPrompt] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const resolveInitialModelForAgent = (agentId: WorkerAgentId): { select: string; custom: string } => {
		const saved = status?.preferences.defaultModels?.[agentId] ?? "";
		const info = agents.find((entry) => entry.id === agentId);
		const models = info?.models ?? [];
		if (saved) {
			if (models.some((m) => m.id === saved)) {
				return { select: saved, custom: "" };
			}
			return { select: CUSTOM_MODEL_SENTINEL, custom: saved };
		}
		if (agentId === "agy" && models.length > 0) {
			const preferred = models.find((m) => m.id === "gemini-4-neon-high") ?? models[0];
			return { select: preferred?.id ?? "", custom: "" };
		}
		return { select: "", custom: "" };
	};

	useEffect(() => {
		if (!isOpen) return;
		setError(null);
		setSubmitting(false);

		const defaultProject =
			request?.projectId ||
			hub?.activeProjectId ||
			availableProjects[0]?.id ||
			"";
		const initialAgent = resolveDefaultWorkerAgent(agents, status?.preferences.defaultAgent);
		const initialModel = resolveInitialModelForAgent(initialAgent);

		setProjectId(defaultProject);
		setTaskId(request?.taskId);
		setTaskTitle(request?.taskTitle);
		setSpecPath(request?.specPath);
		setSpecTitle(request?.specTitle);
		setPrompt(request?.prompt ?? "");
		setCustomCommand("");
		setMode(status?.preferences.defaultExecutionMode ?? "worktree");
		setAgent(initialAgent);
		setSelectedModel(initialModel.select);
		setCustomModel(initialModel.custom);
		setAutoApprove(status?.preferences.autoApprove ?? false);

		if (agents.length === 0 && !agentsLoading) {
			void refreshAgents();
		}
	}, [
		isOpen,
		request,
		hub?.activeProjectId,
		availableProjects,
		status?.preferences.defaultExecutionMode,
		status?.preferences.defaultAgent,
		status?.preferences.defaultModels,
		status?.preferences.autoApprove,
		agents,
		agentsLoading,
		refreshAgents,
	]);

	const handleSelectAgent = (nextAgent: WorkerAgentId) => {
		setAgent(nextAgent);
		const nextModel = resolveInitialModelForAgent(nextAgent);
		setSelectedModel(nextModel.select);
		setCustomModel(nextModel.custom);
	};

	const handleOpenChange = (nextOpen: boolean) => {
		if (submitting) return;
		if (onOpenChange) {
			onOpenChange(nextOpen);
		} else if (!nextOpen) {
			closeDialogs();
		}
	};

	const runnerUnavailable = status !== null && !status.available;
	const selectedAgentInfo = agents.find((entry) => entry.id === agent);
	const agentModels = selectedAgentInfo?.models ?? [];
	const effectiveModel =
		agent === "custom"
			? undefined
			: selectedModel === CUSTOM_MODEL_SENTINEL
				? customModel.trim() || undefined
				: selectedModel.trim() || undefined;
	const missingCustomCommand = agent === "custom" && customCommand.trim() === "";
	const canSubmit =
		!submitting &&
		!runnerUnavailable &&
		projectId.trim() !== "" &&
		!missingCustomCommand;

	const handleSubmit = async (event: FormEvent) => {
		event.preventDefault();
		if (!canSubmit) return;

		setSubmitting(true);
		setError(null);
		try {
			// Remember chosen model & auto-approve per agent so repeat launches are 1-click.
			if (agent !== "custom") {
				void updatePreferences({
					defaultAgent: agent,
					defaultModels: { [agent]: effectiveModel ?? null },
					autoApprove,
				}).catch(() => {});
			}

			const worker = await startWorker({
				projectId: projectId.trim(),
				taskId: taskId?.trim() || undefined,
				specPath: specPath?.trim() || undefined,
				agent,
				model: effectiveModel,
				autoApprove: selectedAgentInfo?.supportsAutoApprove ? autoApprove : undefined,
				mode,
				prompt: prompt.trim() || undefined,
				customCommand: agent === "custom" ? customCommand.trim() : undefined,
			});

			const requestCallback = request?.onLaunched;
			if (onOpenChange) {
				onOpenChange(false);
			} else {
				closeDialogs();
			}
			requestCallback?.(worker);
			onLaunched?.(worker);
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to start worker");
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<Dialog open={isOpen} onOpenChange={handleOpenChange}>
			<DialogContent className="max-w-lg gap-4 p-6">
				<DialogHeader className="space-y-1 text-left">
					<DialogTitle className="text-base font-semibold tracking-tight">
						Run with Worker
					</DialogTitle>
					<DialogDescription className="text-xs leading-relaxed text-muted-foreground">
						Launch a persistent local CLI agent in an isolated session. Closing this window will not stop the worker.
					</DialogDescription>
				</DialogHeader>

				<form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
					{runnerUnavailable && (
						<div
							role="status"
							className="flex items-start gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-800 dark:border-amber-400/30 dark:bg-amber-400/10 dark:text-amber-200"
						>
							<AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
							<div className="space-y-0.5">
								<p className="font-medium">Local worker engine unavailable</p>
								<p className="text-[11.5px] opacity-90">
									Install <code className="font-mono">herdr-core</code> (<code className="font-mono">hc</code>) on PATH or open Knowns Desktop to launch local workers.
								</p>
							</div>
						</div>
					)}

					{/* Context attachment pills */}
					{(taskId || specPath) && (
						<div className="flex flex-col gap-1.5 rounded-xl border border-border/70 bg-muted/30 p-2 text-xs">
							{taskId && (
								<div className="flex min-w-0 items-center justify-between gap-2 rounded-lg bg-background/90 px-2.5 py-1.5 text-foreground ring-1 ring-border/70">
									<div className="flex min-w-0 items-center gap-2">
										<ListTodo className="size-3.5 shrink-0 text-muted-foreground" />
										<span className="shrink-0 whitespace-nowrap rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] font-medium text-foreground">
											{taskId}
										</span>
										{taskTitle && (
											<span className="truncate text-xs text-muted-foreground">
												{taskTitle}
											</span>
										)}
									</div>
									<button
										type="button"
										onClick={() => {
											setTaskId(undefined);
											setTaskTitle(undefined);
										}}
										aria-label="Detach task context"
										className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
									>
										<X className="size-3" />
									</button>
								</div>
							)}

							{specPath && (
								<div className="flex min-w-0 items-center justify-between gap-2 rounded-lg bg-background/90 px-2.5 py-1.5 text-foreground ring-1 ring-border/70">
									<div className="flex min-w-0 items-center gap-2">
										<FileText className="size-3.5 shrink-0 text-muted-foreground" />
										<span className="truncate font-mono text-[11px] text-foreground">
											{specTitle || specPath}
										</span>
									</div>
									<button
										type="button"
										onClick={() => {
											setSpecPath(undefined);
											setSpecTitle(undefined);
										}}
										aria-label="Detach spec context"
										className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
									>
										<X className="size-3" />
									</button>
								</div>
							)}
						</div>
					)}

					{/* Project selector */}
					<div className="space-y-1.5">
						<Label htmlFor="worker-launch-project" className="text-xs font-medium">
							Repository
						</Label>
						{availableProjects.length > 0 ? (
							<select
								id="worker-launch-project"
								value={projectId}
								onChange={(e) => setProjectId(e.target.value)}
								className="flex h-9 w-full rounded-lg border border-input bg-background px-3 py-1.5 text-sm text-foreground shadow-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
							>
								{availableProjects.map((project) => (
									<option key={project.id} value={project.id}>
										{project.name} ({project.path})
									</option>
								))}
							</select>
						) : (
							<Input
								id="worker-launch-project"
								value={projectId}
								onChange={(e) => setProjectId(e.target.value)}
								placeholder="Project ID"
								className="font-mono text-xs"
							/>
						)}
					</div>

					{/* Execution mode override */}
					<div className="space-y-1.5">
						<div className="flex items-center justify-between">
							<span className="text-xs font-medium text-foreground">Execution Mode</span>
							<div className="flex items-center gap-3">
								<button
									type="button"
									onClick={() => openProfilesDialog()}
									className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
								>
									<Users className="h-3 w-3" />
									Profiles
								</button>
								<button
									type="button"
									onClick={() => openOnboardingDialog()}
									className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
								>
									<SlidersHorizontal className="h-3 w-3" />
									Edit defaults
								</button>
							</div>
						</div>

						<div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Execution mode">
							<button
								type="button"
								role="radio"
								aria-checked={mode === "worktree"}
								onClick={() => setMode("worktree")}
								className={cn(
									"flex cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left text-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
									mode === "worktree"
										? "border-foreground/70 bg-muted/55 text-foreground shadow-xs"
										: "border-border/80 bg-background text-muted-foreground hover:border-foreground/30 hover:bg-muted/25 hover:text-foreground",
								)}
							>
								<span className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-background">
									<GitBranch className="size-3.5 text-foreground/80" />
								</span>
								<div className="min-w-0">
									<div className="font-medium text-foreground">Worktree</div>
									<div className="truncate text-[11px] text-muted-foreground">
										Isolated branch
									</div>
								</div>
							</button>

							<button
								type="button"
								role="radio"
								aria-checked={mode === "direct"}
								onClick={() => setMode("direct")}
								className={cn(
									"flex cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left text-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
									mode === "direct"
										? "border-foreground/70 bg-muted/55 text-foreground shadow-xs"
										: "border-border/80 bg-background text-muted-foreground hover:border-foreground/30 hover:bg-muted/25 hover:text-foreground",
								)}
							>
								<span className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-background">
									<FolderGit2 className="size-3.5 text-foreground/80" />
								</span>
								<div className="min-w-0">
									<div className="font-medium text-foreground">Direct</div>
									<div className="truncate text-[11px] text-muted-foreground">
										Current directory
									</div>
								</div>
							</button>
						</div>
					</div>

					{/* CLI Agent picker with brand icons */}
					<div className="space-y-1.5">
						<span className="text-xs font-medium text-foreground">CLI Agent</span>
						{agentsLoading && agents.length === 0 ? (
							<div className="flex items-center gap-2 rounded-xl border border-border px-3 py-2.5 text-xs text-muted-foreground">
								<Loader2 className="h-3.5 w-3.5 animate-spin" />
								Loading detected agents...
							</div>
						) : (
							<div
								role="radiogroup"
								aria-label="CLI Agent"
								className="grid grid-cols-2 gap-2"
							>
								{agents.map((entry) => {
									const selected = agent === entry.id;
									const isCustom = entry.id === "custom";
									return (
										<button
											key={entry.id}
											type="button"
											role="radio"
											aria-checked={selected}
											onClick={() => handleSelectAgent(entry.id)}
											className={cn(
												"flex cursor-pointer items-center justify-between gap-2 rounded-xl border px-3 py-2.5 text-left text-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
												selected
													? "border-foreground/70 bg-muted/55 text-foreground shadow-xs"
													: "border-border/80 bg-background text-muted-foreground hover:border-foreground/30 hover:bg-muted/25 hover:text-foreground",
											)}
										>
											<div className="flex min-w-0 items-center gap-2.5">
												<span className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-background">
													<WorkerAgentIcon agent={entry.id} className="size-4" />
												</span>
												<div className="min-w-0">
													<div className="truncate font-medium text-foreground">
														{entry.name}
													</div>
													<div className="truncate font-mono text-[10.5px] text-muted-foreground">
														{isCustom ? "custom argv" : entry.command}
													</div>
												</div>
											</div>
											{!isCustom && (
												<span
													className={cn(
														"h-2 w-2 shrink-0 rounded-full",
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
						)}

						{selectedAgentInfo &&
							selectedAgentInfo.id !== "custom" &&
							!selectedAgentInfo.installed && (
								<p className="text-[11px] text-amber-700 dark:text-amber-300">
									<code className="font-mono">{selectedAgentInfo.command}</code> was not detected on PATH. Starting it may fail unless installed.
								</p>
							)}
					</div>

					{/* Model selector + Auto-approve for built-in CLI agents */}
					{agent !== "custom" && (
						<div className="space-y-2.5">
							<div className="space-y-1.5">
								<Label htmlFor="worker-launch-model" className="flex items-center gap-1.5 text-xs font-medium">
									<Cpu className="size-3.5 text-muted-foreground" />
									<span>Model</span>
								</Label>
								<select
									id="worker-launch-model"
									value={selectedModel}
									onChange={(e) => setSelectedModel(e.target.value)}
									className="flex h-9 w-full rounded-lg border border-input bg-background px-3 py-1.5 text-xs text-foreground shadow-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
								>
									<option value="">CLI default</option>
									{agentModels.map((m) => (
										<option key={m.id} value={m.id}>
											{m.label} ({m.id})
										</option>
									))}
									<option value={CUSTOM_MODEL_SENTINEL}>Custom model ID...</option>
								</select>

								{selectedModel === CUSTOM_MODEL_SENTINEL && (
									<Input
										value={customModel}
										onChange={(e) => setCustomModel(e.target.value)}
										placeholder="e.g. gemini-4-neon-high or claude-sonnet-4-6"
										className="h-8 font-mono text-xs"
									/>
								)}
							</div>

							{selectedAgentInfo?.supportsAutoApprove && (
								<label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-border/70 bg-muted/20 px-3 py-2 text-xs transition-colors hover:bg-muted/35 select-none">
									<input
										type="checkbox"
										checked={autoApprove}
										onChange={(e) => setAutoApprove(e.target.checked)}
										className="mt-0.5 size-3.5 shrink-0 rounded border-border accent-foreground"
									/>
									<div className="min-w-0 flex-1">
										<div className="flex items-center gap-1.5 font-medium text-foreground">
											<ShieldCheck className="size-3.5 text-muted-foreground" />
											<span>Auto-approve tool permissions</span>
										</div>
										<p className="text-[11px] text-muted-foreground">
											Skip interactive approval prompts inside this isolated worker session.
										</p>
									</div>
								</label>
							)}
						</div>
					)}

					{/* Custom CLI command */}
					{agent === "custom" && (
						<div className="space-y-1.5">
							<Label htmlFor="worker-custom-command" className="text-xs font-medium">
								Custom Command
							</Label>
							<Input
								id="worker-custom-command"
								value={customCommand}
								onChange={(e) => setCustomCommand(e.target.value)}
								placeholder="e.g. my-agent --interactive"
								className="font-mono text-xs"
								required
							/>
						</div>
					)}

					{/* Prompt / Instructions */}
					<div className="space-y-1.5">
						<Label htmlFor="worker-launch-prompt" className="text-xs font-medium">
							Instructions <span className="font-normal text-muted-foreground">(optional)</span>
						</Label>
						<Textarea
							id="worker-launch-prompt"
							value={prompt}
							onChange={(e) => setPrompt(e.target.value)}
							rows={3}
							placeholder={
								taskId || specPath
									? "Add extra guidance. Linked task and spec details are injected automatically."
									: "Describe what this worker should build, investigate, or fix..."
							}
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
							disabled={submitting}
							onClick={() => handleOpenChange(false)}
						>
							Cancel
						</Button>
						<Button
							type="submit"
							size="sm"
							disabled={!canSubmit}
							className="min-w-[120px]"
						>
							{submitting ? (
								<>
									<Loader2 className="h-3.5 w-3.5 animate-spin" />
									Starting...
								</>
							) : (
								<>
									<Play className="h-3.5 w-3.5" />
									Start Worker
								</>
							)}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
