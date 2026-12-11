import { useEffect, useState } from "react";
import { Check, FolderGit2, GitBranch, Loader2, RefreshCw, Users } from "lucide-react";
import type {
	WorkerAgentId,
	WorkerExecutionMode,
	WorkerPreferences,
} from "@/ui/api/client";
import { WorkerAgentIcon } from "@/ui/components/atoms/WorkerAgentIcon";
import { Badge } from "@/ui/components/ui/badge";
import { Button } from "@/ui/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/ui/components/ui/dialog";
import { useWorkers } from "@/ui/contexts/WorkersContext";
import { cn } from "@/ui/lib/utils";
import { resolveDefaultWorkerAgent } from "./workerHelpers";

export interface WorkerOnboardingDialogProps {
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	onCompleted?: (preferences: WorkerPreferences) => void;
}

const MODE_OPTIONS: Array<{
	id: WorkerExecutionMode;
	title: string;
	badge?: string;
	description: string;
	icon: typeof GitBranch;
}> = [
	{
		id: "worktree",
		title: "Isolated Git Worktree",
		badge: "Recommended",
		description:
			"Creates a clean branch and folder per worker so parallel agents never overwrite your uncommitted changes.",
		icon: GitBranch,
	},
	{
		id: "direct",
		title: "Direct in Repository",
		description:
			"Runs directly in your current working directory. Simpler for quick single-task edits.",
		icon: FolderGit2,
	},
];

export function WorkerOnboardingDialog({
	open: controlledOpen,
	onOpenChange,
	onCompleted,
}: WorkerOnboardingDialogProps) {
	const {
		status,
		agents,
		agentsLoading,
		onboardingOpen,
		refreshAgents,
		updatePreferences,
		openProfilesDialog,
		completeOnboarding,
		closeDialogs,
	} = useWorkers();

	const isOpen = controlledOpen ?? onboardingOpen;

	const [mode, setMode] = useState<WorkerExecutionMode>(
		status?.preferences.defaultExecutionMode ?? "worktree",
	);
	const [selectedAgent, setSelectedAgent] = useState<WorkerAgentId>(() =>
		resolveDefaultWorkerAgent(agents, status?.preferences.defaultAgent),
	);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (!isOpen) return;
		setError(null);
		setMode(status?.preferences.defaultExecutionMode ?? "worktree");
		if (agents.length === 0 && !agentsLoading) {
			void refreshAgents();
		}
	}, [isOpen, status?.preferences.defaultExecutionMode, agents.length, agentsLoading, refreshAgents]);

	useEffect(() => {
		if (!isOpen) return;
		setSelectedAgent((current) => {
			if (agents.length === 0) return current;
			const preferred = status?.preferences.defaultAgent;
			if (preferred) {
				return resolveDefaultWorkerAgent(agents, preferred);
			}
			const currentEntry = agents.find((agent) => agent.id === current);
			if (currentEntry && (currentEntry.installed || currentEntry.id === "custom")) {
				return currentEntry.id;
			}
			return resolveDefaultWorkerAgent(agents);
		});
	}, [isOpen, agents, status?.preferences.defaultAgent]);

	const handleOpenChange = (nextOpen: boolean) => {
		if (saving) return;
		if (onOpenChange) {
			onOpenChange(nextOpen);
		} else if (!nextOpen) {
			closeDialogs();
		}
	};

	const handleSave = async () => {
		setSaving(true);
		setError(null);
		try {
			const saved = await updatePreferences({
				onboardingCompleted: true,
				defaultExecutionMode: mode,
				defaultAgent: selectedAgent,
			});
			completeOnboarding();
			onCompleted?.(saved);
			if (onOpenChange) {
				onOpenChange(false);
			}
		} catch (err) {
			setError(err instanceof Error ? err.message : "Could not save worker preferences");
		} finally {
			setSaving(false);
		}
	};

	return (
		<Dialog open={isOpen} onOpenChange={handleOpenChange}>
			<DialogContent className="max-w-xl gap-5 p-6">
				<DialogHeader className="space-y-1.5 text-left">
					<DialogTitle className="text-base font-semibold tracking-tight">
						Set up Local Workers
					</DialogTitle>
					<DialogDescription className="text-xs leading-relaxed text-muted-foreground">
						Choose your default workspace isolation and local CLI agent. You can override either setting on any run.
					</DialogDescription>
				</DialogHeader>

				<div className="space-y-5">
					{/* Section 1: Execution Mode */}
					<div className="space-y-2.5">
						<div className="flex items-center justify-between">
							<span className="text-xs font-medium text-foreground">
								1. Execution Mode
							</span>
							<span className="text-[11px] text-muted-foreground">
								Non-git folders fall back to Direct
							</span>
						</div>

						<div
							role="radiogroup"
							aria-label="Default execution mode"
							className="grid grid-cols-1 gap-2.5 sm:grid-cols-2"
						>
							{MODE_OPTIONS.map((option) => {
								const Icon = option.icon;
								const selected = mode === option.id;
								return (
									<button
										key={option.id}
										type="button"
										role="radio"
										aria-checked={selected}
										onClick={() => setMode(option.id)}
										className={cn(
											"group flex flex-col items-start gap-2 rounded-xl border p-3.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
											selected
												? "border-foreground/70 bg-muted/50"
												: "border-border bg-background hover:border-foreground/30 hover:bg-muted/25",
										)}
									>
										<div className="flex w-full items-center justify-between gap-2">
											<div className="flex items-center gap-2">
												<Icon className="h-4 w-4 shrink-0 text-foreground/80" />
												<span className="text-sm font-medium text-foreground">
													{option.title}
												</span>
											</div>
											<span
												className={cn(
													"flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-colors",
													selected
														? "border-foreground bg-foreground text-background"
														: "border-border bg-transparent",
												)}
											>
												{selected && <Check className="h-2.5 w-2.5" />}
											</span>
										</div>

										{option.badge && (
											<Badge
												variant="secondary"
												className="border border-emerald-500/25 bg-emerald-500/10 text-[10.5px] font-medium text-emerald-700 dark:border-emerald-400/25 dark:bg-emerald-400/10 dark:text-emerald-300"
											>
												{option.badge}
											</Badge>
										)}

										<p className="text-xs leading-relaxed text-muted-foreground">
											{option.description}
										</p>
									</button>
								);
							})}
						</div>
					</div>

					{/* Section 2: Default CLI Agent */}
					<div className="space-y-2.5">
						<div className="flex items-center justify-between">
							<span className="text-xs font-medium text-foreground">
								2. Default CLI Agent
							</span>
							<button
								type="button"
								onClick={() => void refreshAgents()}
								disabled={agentsLoading}
								className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
							>
								<RefreshCw className={cn("h-3 w-3", agentsLoading && "animate-spin")} />
								Re-scan
							</button>
						</div>

						{agentsLoading && agents.length === 0 ? (
							<div className="flex items-center gap-2 rounded-xl border border-border bg-muted/20 px-3.5 py-4 text-xs text-muted-foreground">
								<Loader2 className="h-3.5 w-3.5 animate-spin" />
								Detecting local CLI agents on PATH...
							</div>
						) : (
							<div
								role="radiogroup"
								aria-label="Default CLI agent"
								className="grid grid-cols-1 gap-2"
							>
								{agents.map((agent) => {
									const selected = selectedAgent === agent.id;
									const isCustom = agent.id === "custom";
									return (
										<button
											key={agent.id}
											type="button"
											role="radio"
											aria-checked={selected}
											onClick={() => setSelectedAgent(agent.id)}
											className={cn(
												"flex w-full items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
												selected
													? "border-foreground/70 bg-muted/50"
													: "border-border bg-background hover:border-foreground/30 hover:bg-muted/25",
											)}
										>
											<div className="flex min-w-0 flex-1 items-center gap-3">
												<span
													className={cn(
														"flex size-8 shrink-0 items-center justify-center rounded-lg border transition-colors",
														selected
															? "border-foreground/20 bg-background"
															: "border-border/60 bg-muted/40",
													)}
												>
													<WorkerAgentIcon agent={agent.id} className="size-4" />
												</span>
												<div className="min-w-0 flex-1 space-y-0.5">
													<div className="flex flex-wrap items-center gap-2">
														<span className="text-sm font-medium text-foreground">
															{agent.name}
														</span>
														{!isCustom && (
															<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
																{agent.command}
															</code>
														)}
														{agent.installed && !isCustom ? (
															<span className="inline-flex items-center gap-1 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 text-[10.5px] font-medium text-emerald-700 dark:border-emerald-400/25 dark:bg-emerald-400/10 dark:text-emerald-300">
																Installed
															</span>
														) : isCustom ? (
															<span className="inline-flex items-center rounded-md border border-border bg-muted/60 px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground">
																Any CLI
															</span>
														) : (
															<span className="inline-flex items-center rounded-md border border-border bg-muted/40 px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground">
																Not detected
															</span>
														)}
													</div>

													<p className="truncate text-xs text-muted-foreground">
														{agent.installed || isCustom
															? agent.description || (agent.resolvedPath ? `Path: ${agent.resolvedPath}` : "Ready to launch")
															: `Not found on PATH. Install "${agent.command}" CLI or pick an installed agent.`}
													</p>
												</div>
											</div>

											<span
												className={cn(
													"flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-colors",
													selected
														? "border-foreground bg-foreground text-background"
														: "border-border bg-transparent",
												)}
											>
												{selected && <Check className="h-2.5 w-2.5" />}
											</span>
										</button>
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
				</div>

				<DialogFooter className="flex-wrap items-center justify-between gap-2 pt-1 sm:justify-between sm:space-x-0">
					<Button
						type="button"
						variant="ghost"
						size="sm"
						disabled={saving}
						onClick={() => openProfilesDialog()}
						className="gap-1.5 text-xs text-muted-foreground hover:text-foreground"
					>
						<Users className="h-3.5 w-3.5" />
						Worker Profiles
					</Button>
					<div className="flex items-center gap-2">
						<Button
							type="button"
							variant="outline"
							size="sm"
							disabled={saving}
							onClick={() => handleOpenChange(false)}
						>
							Cancel
						</Button>
						<Button
							type="button"
							size="sm"
							disabled={saving}
							onClick={() => void handleSave()}
							className="min-w-[132px]"
						>
							{saving ? (
								<>
									<Loader2 className="h-3.5 w-3.5 animate-spin" />
									Saving...
								</>
							) : (
								"Save & Continue"
							)}
						</Button>
					</div>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
