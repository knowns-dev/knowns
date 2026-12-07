import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
	AlertTriangle,
	FileText,
	FolderGit2,
	GitBranch,
	ListTodo,
	Loader2,
	Play,
	SlidersHorizontal,
	Terminal,
	X,
} from "lucide-react";
import type {
	WorkerAgentId,
	WorkerExecutionMode,
	WorkerRecord,
} from "@/ui/api/client";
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
		startWorker,
		openOnboardingDialog,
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
	const [customCommand, setCustomCommand] = useState("");
	const [prompt, setPrompt] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (!isOpen) return;
		setError(null);
		setSubmitting(false);

		const defaultProject =
			request?.projectId ||
			hub?.activeProjectId ||
			availableProjects[0]?.id ||
			"";
		setProjectId(defaultProject);
		setTaskId(request?.taskId);
		setTaskTitle(request?.taskTitle);
		setSpecPath(request?.specPath);
		setSpecTitle(request?.specTitle);
		setPrompt(request?.prompt ?? "");
		setCustomCommand("");
		setMode(status?.preferences.defaultExecutionMode ?? "worktree");
		setAgent(resolveDefaultWorkerAgent(agents, status?.preferences.defaultAgent));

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
		agents,
		agentsLoading,
		refreshAgents,
	]);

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
			const worker = await startWorker({
				projectId: projectId.trim(),
				taskId: taskId?.trim() || undefined,
				specPath: specPath?.trim() || undefined,
				agent,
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
						<div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/35 px-3 py-2 text-xs">
							{taskId && (
								<span className="inline-flex max-w-full items-center gap-1.5 rounded-md bg-background px-2 py-1 text-foreground ring-1 ring-border">
									<ListTodo className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
									<span className="font-mono text-[11px]">{taskId}</span>
									{taskTitle && (
										<span className="truncate text-muted-foreground">
											{taskTitle}
										</span>
									)}
									<button
										type="button"
										onClick={() => {
											setTaskId(undefined);
											setTaskTitle(undefined);
										}}
										aria-label="Detach task context"
										className="ml-0.5 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
									>
										<X className="h-3 w-3" />
									</button>
								</span>
							)}

							{specPath && (
								<span className="inline-flex max-w-full items-center gap-1.5 rounded-md bg-background px-2 py-1 text-foreground ring-1 ring-border">
									<FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
									<span className="truncate font-mono text-[11px]">
										{specTitle || specPath}
									</span>
									<button
										type="button"
										onClick={() => {
											setSpecPath(undefined);
											setSpecTitle(undefined);
										}}
										aria-label="Detach spec context"
										className="ml-0.5 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
									>
										<X className="h-3 w-3" />
									</button>
								</span>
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
								className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground shadow-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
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
							<button
								type="button"
								onClick={() => openOnboardingDialog()}
								className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
							>
								<SlidersHorizontal className="h-3 w-3" />
								Edit defaults
							</button>
						</div>

						<div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Execution mode">
							<button
								type="button"
								role="radio"
								aria-checked={mode === "worktree"}
								onClick={() => setMode("worktree")}
								className={cn(
									"flex items-center gap-2 rounded-lg border px-3 py-2 text-left text-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
									mode === "worktree"
										? "border-foreground/70 bg-muted/50 text-foreground"
										: "border-border bg-background text-muted-foreground hover:border-foreground/30 hover:text-foreground",
								)}
							>
								<GitBranch className="h-3.5 w-3.5 shrink-0" />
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
									"flex items-center gap-2 rounded-lg border px-3 py-2 text-left text-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
									mode === "direct"
										? "border-foreground/70 bg-muted/50 text-foreground"
										: "border-border bg-background text-muted-foreground hover:border-foreground/30 hover:text-foreground",
								)}
							>
								<FolderGit2 className="h-3.5 w-3.5 shrink-0" />
								<div className="min-w-0">
									<div className="font-medium text-foreground">Direct</div>
									<div className="truncate text-[11px] text-muted-foreground">
										Current directory
									</div>
								</div>
							</button>
						</div>
					</div>

					{/* CLI Agent picker */}
					<div className="space-y-1.5">
						<span className="text-xs font-medium text-foreground">CLI Agent</span>
						{agentsLoading && agents.length === 0 ? (
							<div className="flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-xs text-muted-foreground">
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
											onClick={() => setAgent(entry.id)}
											className={cn(
												"flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
												selected
													? "border-foreground/70 bg-muted/50 text-foreground"
													: "border-border bg-background text-muted-foreground hover:border-foreground/30 hover:text-foreground",
											)}
										>
											<div className="flex min-w-0 items-center gap-2">
												<Terminal className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
												<span className="truncate font-medium text-foreground">
													{entry.name}
												</span>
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
