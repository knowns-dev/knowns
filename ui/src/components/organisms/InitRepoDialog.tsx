import { useEffect, useState, type FormEvent } from "react";
import {
	AlertTriangle,
	Check,
	FileCode2,
	FolderGit2,
	GitBranch,
	Loader2,
} from "lucide-react";
import {
	workspaceApi,
	WorkspaceInitError,
	type WorkspaceInitOptions,
	type WorkspaceInitResult,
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
import { extractFolderName } from "@/ui/lib/onboardingFlow";
import { cn } from "@/ui/lib/utils";

export interface InitRepoDialogProps {
	path: string | null;
	open?: boolean;
	createIfMissing?: boolean;
	onOpenChange: (open: boolean) => void;
	onInitialized: (result: WorkspaceInitResult) => void | Promise<void>;
}

type GitTrackingChoice = "git-tracked" | "git-ignored";

function formatDisplayPath(rawPath: string): string {
	const normalized = rawPath.replace(/\\/g, "/");
	return normalized
		.replace(/^\/Users\/[^/]+(?=\/|$)/, "~")
		.replace(/^\/home\/[^/]+(?=\/|$)/, "~");
}

function sanitizeTaskPrefix(raw: string): string {
	return raw.toUpperCase().replace(/[^A-Z0-9_-]/g, "").slice(0, 12);
}

export function InitRepoDialog({
	path,
	open,
	createIfMissing = false,
	onOpenChange,
	onInitialized,
}: InitRepoDialogProps) {
	const isOpen = open ?? path !== null;
	const folderName = path ? extractFolderName(path) : "this folder";

	const [projectName, setProjectName] = useState("");
	const [taskPrefix, setTaskPrefix] = useState("");
	const [gitTrackingMode, setGitTrackingMode] = useState<GitTrackingChoice>("git-tracked");
	const [syncAgentFiles, setSyncAgentFiles] = useState(true);
	const [initGit, setInitGit] = useState(true);
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (!isOpen || !path) return;
		const derived = extractFolderName(path);
		setProjectName(derived === "this folder" ? "" : derived);
		setTaskPrefix("");
		setGitTrackingMode("git-tracked");
		setSyncAgentFiles(true);
		setInitGit(true);
		setSubmitting(false);
		setError(null);
	}, [isOpen, path]);

	const handleOpenChange = (nextOpen: boolean) => {
		if (submitting) return;
		onOpenChange(nextOpen);
	};

	const handleSubmit = async (event: FormEvent) => {
		event.preventDefault();
		if (!path || submitting) return;

		setSubmitting(true);
		setError(null);
		try {
			const options: WorkspaceInitOptions = {
				name: projectName.trim() || undefined,
				gitTrackingMode,
				taskPrefix: taskPrefix.trim() ? sanitizeTaskPrefix(taskPrefix) : undefined,
				syncAgentFiles,
				initGit,
				...(createIfMissing ? { createIfMissing: true } : {}),
			};
			const result = await workspaceApi.init(path, options);
			await onInitialized(result);
			onOpenChange(false);
		} catch (err) {
			if (err instanceof WorkspaceInitError) {
				setError(err.message);
			} else {
				setError(err instanceof Error ? err.message : "Could not initialize this folder.");
			}
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<Dialog open={isOpen} onOpenChange={handleOpenChange}>
			<DialogContent className="max-w-lg gap-4 p-6">
				<DialogHeader className="space-y-1 text-left">
					<DialogTitle className="text-base font-semibold tracking-tight">
						{createIfMissing
							? `Create & initialize ${folderName}`
							: `Initialize Knowns in ${folderName}`}
					</DialogTitle>
					<DialogDescription className="text-xs leading-relaxed text-muted-foreground">
						{createIfMissing
							? "Creates the project directory and initializes a local .knowns workspace without any cloud setup."
							: "Creates a lightweight .knowns folder locally to store tasks, specs, and project memory."}
					</DialogDescription>
				</DialogHeader>

				<form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
					{path && (
						<div
							className="break-all rounded-lg border border-border/70 bg-muted/40 px-3 py-2 font-mono text-[11.5px] text-muted-foreground"
							title={path}
						>
							{formatDisplayPath(path)}
						</div>
					)}

					{/* Project Name & Optional Task ID Prefix */}
					<div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
						<div className="space-y-1.5 sm:col-span-2">
							<Label htmlFor="init-repo-name" className="text-xs font-medium">
								Project Name
							</Label>
							<Input
								id="init-repo-name"
								value={projectName}
								onChange={(e) => setProjectName(e.target.value)}
								placeholder={folderName}
								className="h-9 text-xs"
								autoFocus
							/>
						</div>

						<div className="space-y-1.5">
							<Label htmlFor="init-repo-prefix" className="text-xs font-medium">
								Task ID Prefix{" "}
								<span className="font-normal text-muted-foreground">(opt.)</span>
							</Label>
							<Input
								id="init-repo-prefix"
								value={taskPrefix}
								onChange={(e) => setTaskPrefix(sanitizeTaskPrefix(e.target.value))}
								placeholder="APP"
								className="h-9 font-mono text-xs uppercase"
								maxLength={12}
							/>
						</div>
					</div>

					{/* Git Tracking Mode */}
					<div className="space-y-1.5">
						<span className="text-xs font-medium text-foreground">Git Tracking Mode</span>
						<div
							role="radiogroup"
							aria-label="Git tracking mode"
							className="grid grid-cols-1 gap-2 sm:grid-cols-2"
						>
							<button
								type="button"
								role="radio"
								aria-checked={gitTrackingMode === "git-tracked"}
								onClick={() => setGitTrackingMode("git-tracked")}
								className={cn(
									"flex cursor-pointer flex-col items-start gap-1.5 rounded-xl border p-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
									gitTrackingMode === "git-tracked"
										? "border-foreground/70 bg-muted/55 shadow-xs"
										: "border-border/80 bg-background hover:border-foreground/30 hover:bg-muted/25",
								)}
							>
								<div className="flex w-full items-center justify-between gap-2">
									<span className="text-xs font-medium text-foreground">
										Track .knowns/ in Git
									</span>
									<span
										className={cn(
											"flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors",
											gitTrackingMode === "git-tracked"
												? "border-foreground bg-foreground text-background"
												: "border-border bg-transparent",
										)}
									>
										{gitTrackingMode === "git-tracked" && <Check className="size-2.5" />}
									</span>
								</div>
								<span className="rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:bg-emerald-400/10 dark:text-emerald-300">
									Recommended for team repos
								</span>
							</button>

							<button
								type="button"
								role="radio"
								aria-checked={gitTrackingMode === "git-ignored"}
								onClick={() => setGitTrackingMode("git-ignored")}
								className={cn(
									"flex cursor-pointer flex-col items-start gap-1.5 rounded-xl border p-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
									gitTrackingMode === "git-ignored"
										? "border-foreground/70 bg-muted/55 shadow-xs"
										: "border-border/80 bg-background hover:border-foreground/30 hover:bg-muted/25",
								)}
							>
								<div className="flex w-full items-center justify-between gap-2">
									<span className="text-xs font-medium text-foreground">
										Git-ignore .knowns/
									</span>
									<span
										className={cn(
											"flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors",
											gitTrackingMode === "git-ignored"
												? "border-foreground bg-foreground text-background"
												: "border-border bg-transparent",
										)}
									>
										{gitTrackingMode === "git-ignored" && <Check className="size-2.5" />}
									</span>
								</div>
								<span className="text-[11px] text-muted-foreground">
									Personal / keep repo clean
								</span>
							</button>
						</div>
					</div>

					{/* Checkboxes */}
					<div className="space-y-2">
						<label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-border/70 bg-muted/20 px-3 py-2.5 text-xs transition-colors hover:bg-muted/35 select-none">
							<input
								type="checkbox"
								checked={syncAgentFiles}
								onChange={(e) => setSyncAgentFiles(e.target.checked)}
								className="mt-0.5 size-3.5 shrink-0 rounded border-border accent-foreground"
							/>
							<div className="min-w-0 flex-1">
								<div className="flex items-center gap-1.5 font-medium text-foreground">
									<FileCode2 className="size-3.5 text-muted-foreground" />
									<span>Generate AI instruction files</span>
								</div>
								<p className="mt-0.5 text-[11px] text-muted-foreground">
									Creates <code className="font-mono">KNOWNS.md</code>,{" "}
									<code className="font-mono">AGENTS.md</code>,{" "}
									<code className="font-mono">CLAUDE.md</code>, and{" "}
									<code className="font-mono">GEMINI.md</code>.
								</p>
							</div>
						</label>

						<label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-border/70 bg-muted/20 px-3 py-2.5 text-xs transition-colors hover:bg-muted/35 select-none">
							<input
								type="checkbox"
								checked={initGit}
								onChange={(e) => setInitGit(e.target.checked)}
								className="mt-0.5 size-3.5 shrink-0 rounded border-border accent-foreground"
							/>
							<div className="min-w-0 flex-1">
								<div className="flex items-center gap-1.5 font-medium text-foreground">
									{initGit ? (
										<GitBranch className="size-3.5 text-muted-foreground" />
									) : (
										<FolderGit2 className="size-3.5 text-muted-foreground" />
									)}
									<span>Initialize Git repository if needed</span>
								</div>
								<p className="mt-0.5 text-[11px] text-muted-foreground">
									Enables isolated git worktree workers right away if this folder is not a git repo yet.
								</p>
							</div>
						</label>
					</div>

					{error && (
						<div
							role="alert"
							className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
						>
							<AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
							<span>{error}</span>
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
						<Button type="submit" size="sm" disabled={submitting} className="min-w-[140px]">
							{submitting ? (
								<>
									<Loader2 className="size-3.5 animate-spin" />
									{createIfMissing ? "Creating..." : "Initializing..."}
								</>
							) : createIfMissing ? (
								"Create & initialize"
							) : (
								"Initialize project"
							)}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
