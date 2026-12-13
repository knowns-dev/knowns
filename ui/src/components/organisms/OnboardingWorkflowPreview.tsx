import { Check, FileCode2, FolderGit2, GitBranch, Layers, Sparkles, Terminal } from "lucide-react";
import { WorkerAgentIcon } from "@/ui/components/atoms/WorkerAgentIcon";
import { Badge } from "@/ui/components/ui/knowns/badge";
import { Card } from "@/ui/components/ui/knowns/card";
import { changeBlocks } from "@/ui/components/ui/knowns/diff/diff-utils";
import { ChangeCounts } from "@/ui/components/ui/knowns/diff/inline-diff";
import { LiveActivity } from "@/ui/components/ui/knowns/live-activity/live-activity";
import { StatusDot } from "@/ui/components/ui/knowns/status-dot";
import { Tag } from "@/ui/components/ui/knowns/tag";
import { MotionStyle } from "@/ui/lib/knowns/motion";
import { cn } from "@/ui/lib/utils";

const ONBOARDING_VISUAL_CSS = `
@keyframes kn-ob-dial-spin {
	from { transform: rotate(0deg); }
	to { transform: rotate(360deg); }
}
@keyframes kn-ob-card-rise {
	from { opacity: 0; transform: translateY(12px); }
	to { opacity: 1; transform: translateY(0); }
}
@keyframes kn-ob-seg-reveal {
	from { transform: scaleX(0); }
	to { transform: scaleX(1); }
}
@keyframes kn-ob-halo-pop {
	from { opacity: 0; transform: scale(0.72); }
	to { opacity: 1; transform: scale(1); }
}
@keyframes kn-ob-halo-breathe {
	0%, 100% { transform: scale(1); opacity: 0.45; }
	50% { transform: scale(1.08); opacity: 0.25; }
}
@keyframes kn-ob-check-stroke {
	from { stroke-dashoffset: 1; }
	to { stroke-dashoffset: 0; }
}
.kn-ob-dial {
	animation: kn-ob-dial-spin 40s linear infinite;
}
.kn-ob-card-stagger {
	animation: kn-ob-card-rise var(--kn-dur-slow, 280ms) var(--kn-ease-out, cubic-bezier(0.22, 1, 0.36, 1)) both;
}
.kn-ob-seg {
	transform-origin: left center;
	animation: kn-ob-seg-reveal var(--kn-dur-glide, 410ms) var(--kn-ease-glide, cubic-bezier(0.22, 1, 0.36, 1)) both;
}
.kn-ob-halo-outer {
	animation:
		kn-ob-halo-pop var(--kn-dur-pop, 670ms) var(--kn-ease-pop, cubic-bezier(0.22, 1, 0.36, 1)) both,
		kn-ob-halo-breathe 3.4s var(--kn-ease-inout, cubic-bezier(0.65, 0, 0.35, 1)) 700ms infinite;
}
.kn-ob-halo-mid {
	animation: kn-ob-halo-pop var(--kn-dur-glide, 410ms) var(--kn-ease-glide, cubic-bezier(0.22, 1, 0.36, 1)) 60ms both;
}
.kn-ob-halo-core {
	animation: kn-ob-halo-pop var(--kn-dur-pop, 670ms) var(--kn-ease-pop, cubic-bezier(0.22, 1, 0.36, 1)) 100ms both;
}
.kn-ob-check-path {
	stroke-dasharray: 1;
	stroke-dashoffset: 0;
	animation: kn-ob-check-stroke var(--kn-dur-slow, 280ms) var(--kn-ease-out, cubic-bezier(0.22, 1, 0.36, 1)) 240ms backwards;
}
@media (prefers-reduced-motion: reduce) {
	.kn-ob-dial,
	.kn-ob-card-stagger,
	.kn-ob-seg,
	.kn-ob-halo-outer,
	.kn-ob-halo-mid,
	.kn-ob-halo-core,
	.kn-ob-check-path {
		animation: none !important;
	}
}
`;

/** Hoisted keyframes shared across onboarding hero, how-it-works, and celebration visuals. */
export function OnboardingVisualStyle() {
	return (
		<>
			<MotionStyle />
			<style href="kn-onboarding-visuals" precedence="default">
				{ONBOARDING_VISUAL_CSS}
			</style>
		</>
	);
}

function MiniChangeBlocks({ added, removed }: { added: number; removed: number }) {
	const [a, d, e] = changeBlocks(added, removed);
	return (
		<span aria-hidden="true" className="inline-flex items-center gap-[2.5px]">
			{[
				...Array<string>(a).fill("bg-emerald-500"),
				...Array<string>(d).fill("bg-red-500"),
				...Array<string>(e).fill("bg-foreground/15"),
			].map((toneClass, i) => (
				<span key={i} className={cn("size-1.5 rounded-[1.5px]", toneClass)} />
			))}
		</span>
	);
}

// ─── Step 0: Hero Floating Knowns Preview Cards + Rotating Radial Tick Dial ──

export function OnboardingHeroVisual({ className }: { className?: string }) {
	const ticks = Array.from({ length: 48 }, (_, i) => i * 7.5);

	return (
		<div
			className={cn(
				"relative mx-auto flex h-[284px] w-full max-w-[440px] items-center justify-center select-none sm:h-[300px]",
				className,
			)}
			aria-hidden="true"
		>
			<OnboardingVisualStyle />

			{/* Soft ambient lavender/violet radial halo behind dial */}
			<div className="pointer-events-none absolute inset-0 flex items-center justify-center">
				<div className="h-[250px] w-[320px] rounded-full bg-[radial-gradient(circle,rgba(124,58,237,0.18)_0%,rgba(99,102,241,0.08)_46%,transparent_72%)] blur-xl dark:bg-[radial-gradient(circle,rgba(139,92,246,0.28)_0%,rgba(99,102,241,0.12)_48%,transparent_74%)]" />
			</div>

			{/* Rotating SVG radial dashed-tick dial (~40s linear, paused under prefers-reduced-motion) */}
			<svg
				viewBox="0 0 280 280"
				className="kn-ob-dial pointer-events-none absolute size-[268px] text-violet-600/25 dark:text-violet-300/25 sm:size-[284px]"
				fill="none"
			>
				<circle
					cx="140"
					cy="140"
					r="128"
					stroke="currentColor"
					strokeWidth="1"
					strokeDasharray="3 6"
				/>
				<circle
					cx="140"
					cy="140"
					r="102"
					stroke="currentColor"
					strokeOpacity="0.45"
					strokeWidth="1"
					strokeDasharray="1.5 7.5"
				/>
				{ticks.map((deg, idx) => {
					const major = idx % 4 === 0;
					return (
						<line
							key={deg}
							x1="140"
							y1={major ? "16" : "20"}
							x2="140"
							y2="26"
							stroke="currentColor"
							strokeWidth={major ? "1.35" : "0.9"}
							strokeOpacity={major ? "0.7" : "0.35"}
							strokeLinecap="round"
							transform={`rotate(${deg} 140 140)`}
						/>
					);
				})}
			</svg>

			{/* Floating Chip — Top Right: Worktree */}
			<div className="absolute top-3 right-4 z-20 inline-flex items-center gap-1.5 rounded-full border border-violet-500/25 bg-card/95 px-2.5 py-1 text-[11px] font-medium text-foreground shadow-[0_8px_20px_-8px_rgba(109,74,255,0.28)] backdrop-blur-md dark:border-violet-400/25 dark:bg-card/90 sm:right-6">
				<GitBranch className="size-3 text-violet-600 dark:text-violet-400" />
				<span>Worktree</span>
			</div>

			{/* Floating Chip — Bottom Left: Auto-run */}
			<div className="absolute bottom-3 left-4 z-20 inline-flex items-center gap-1.5 rounded-full border border-emerald-500/25 bg-card/95 px-2.5 py-1 text-[11px] font-medium text-foreground shadow-[0_8px_20px_-8px_rgba(16,185,129,0.25)] backdrop-blur-md dark:border-emerald-400/25 dark:bg-card/90 sm:left-6">
				<Sparkles className="size-3 text-emerald-600 dark:text-emerald-400" />
				<span>Auto-run</span>
			</div>

			{/* Left / Upper Floating Card — Mini Knowns Task Card (tilted -3deg) */}
			<Card className="absolute top-7 left-3 z-10 w-[238px] -rotate-3 rounded-2xl border-border/80 bg-card/95 p-3.5 text-left shadow-[0_18px_40px_-18px_rgba(15,23,42,0.24),0_2px_8px_-2px_rgba(15,23,42,0.08)] backdrop-blur-md dark:border-white/12 dark:bg-card/95 dark:shadow-[0_24px_48px_-18px_rgba(0,0,0,0.72)] sm:left-6 sm:w-[252px]">
				<div className="flex items-center justify-between gap-2">
					<div className="flex items-center gap-1.5">
						<span className="font-mono text-[10.5px] font-semibold text-muted-foreground">KN-42</span>
						<Tag tone="accent" size="sm" className="h-4.5 px-1.5 font-mono text-[9.5px]">
							@spec/auth
						</Tag>
					</div>
					<Badge
						size="sm"
						shape="pill"
						tone="info"
						icon={
							<StatusDot
								state="busy"
								tone="accent"
								pulse
								label={false}
								className="size-1.5"
							/>
						}
						className="h-5 px-2 text-[10px]"
					>
						In Progress
					</Badge>
				</div>

				<p className="mt-2 text-[13.5px] font-semibold tracking-[-0.015em] text-foreground">
					OAuth login
				</p>

				<div className="mt-2.5 flex items-center justify-between border-t border-border/55 pt-2">
					<span className="inline-flex items-center gap-1.5 rounded-full border border-violet-500/25 bg-violet-500/[0.08] px-2 py-0.5 text-[10.5px] font-medium text-foreground dark:border-violet-400/30 dark:bg-violet-400/15">
						<WorkerAgentIcon agent="agy" className="size-3" />
						<span>@antigravity</span>
					</span>
					<span className="font-mono text-[10px] text-muted-foreground">wt/kn-42</span>
				</div>
			</Card>

			{/* Right / Lower Floating Card — Mini Dark Live-Output Terminal Card (tilted +2.5deg) */}
			<div className="absolute right-3 bottom-6 z-20 w-[256px] rotate-[2.5deg] overflow-hidden rounded-2xl border border-zinc-700/75 bg-[#151517] text-left text-zinc-100 shadow-[0_22px_48px_-16px_rgba(0,0,0,0.52),0_4px_12px_-4px_rgba(0,0,0,0.3)] dark:border-white/12 sm:right-5 sm:w-[274px]">
				<div className="flex items-center justify-between border-b border-white/[0.08] bg-[#1c1c20] px-3 py-1.5">
					<div className="flex items-center gap-1.5">
						<Terminal className="size-3 text-zinc-400" />
						<span className="font-mono text-[10px] text-zinc-300">worker · live</span>
					</div>
					<span className="inline-flex items-center gap-1 text-[9.5px] font-medium text-emerald-400">
						<StatusDot state="busy" tone="success" pulse label={false} className="size-1.5" />
						Streaming
					</span>
				</div>
				<div className="space-y-1.5 px-3 py-2.5 font-mono text-[11px] leading-[1.45]">
					<div className="flex items-center gap-2">
						<span className="text-sky-400">●</span>
						<span className="truncate text-zinc-200">Explored 4 files</span>
					</div>
					<div className="flex items-center gap-2">
						<span className="text-emerald-400">✓</span>
						<span className="truncate text-zinc-100">Added /api/auth/oauth</span>
					</div>
					<div className="flex items-center justify-between gap-2">
						<span className="inline-flex items-center gap-2">
							<span className="text-emerald-400">✓</span>
							<span className="text-emerald-300">14 tests pass</span>
						</span>
						<span className="text-[9.5px] tabular-nums text-zinc-500">182ms</span>
					</div>
				</div>
			</div>
		</div>
	);
}

// ─── Step 1: How It Works — 3 Stacked Frosted Cards with 45ms Stagger ────────

export function OnboardingHowItWorksCards({ className }: { className?: string }) {
	return (
		<div className={cn("space-y-3 text-left", className)}>
			<OnboardingVisualStyle />

			{/* Card 1 — Local Repos & Specs */}
			<Card
				style={{ animationDelay: "0ms" }}
				className="kn-ob-card-stagger rounded-2xl border-border/75 bg-card/85 p-4 shadow-[0_8px_28px_-18px_rgba(15,23,42,0.18)] backdrop-blur-md dark:border-white/10 dark:bg-card/80 dark:shadow-[0_14px_32px_-18px_rgba(0,0,0,0.6)]"
			>
				<div className="flex items-start gap-3.5">
					<span className="flex size-10 shrink-0 items-center justify-center rounded-full border border-dashed border-amber-500/60 bg-amber-500/[0.08] text-amber-600 dark:border-amber-400/50 dark:bg-amber-400/12 dark:text-amber-300">
						<FolderGit2 className="size-4.5" />
					</span>
					<div className="min-w-0 flex-1">
						<div className="flex items-center justify-between gap-2">
							<h3 className="text-[14.5px] font-semibold tracking-[-0.015em] text-foreground">
								Local Repos &amp; Specs
							</h3>
							<span className="font-mono text-[10.5px] text-muted-foreground">.knowns/</span>
						</div>
						<p className="mt-0.5 text-[12.5px] text-muted-foreground">
							Specs &amp; tasks in <code className="font-mono text-foreground/85">.knowns/</code>
						</p>
						<div className="mt-2.5 flex flex-wrap items-center gap-1.5">
							<Badge
								size="sm"
								shape="pill"
								variant="outline"
								tone="neutral"
								icon={<GitBranch className="size-2.5 text-violet-600 dark:text-violet-400" />}
								className="bg-background/70 text-[11px]"
							>
								Git-tracked
							</Badge>
							<Badge
								size="sm"
								shape="pill"
								variant="outline"
								tone="neutral"
								icon={<FileCode2 className="size-2.5 text-muted-foreground" />}
								className="bg-background/70 font-mono text-[10.5px]"
							>
								KNOWNS.md
							</Badge>
						</div>
					</div>
				</div>
			</Card>

			{/* Card 2 — Kanban -> AI Workers */}
			<Card
				style={{ animationDelay: "45ms" }}
				className="kn-ob-card-stagger rounded-2xl border-border/75 bg-card/85 p-4 shadow-[0_8px_28px_-18px_rgba(15,23,42,0.18)] backdrop-blur-md dark:border-white/10 dark:bg-card/80 dark:shadow-[0_14px_32px_-18px_rgba(0,0,0,0.6)]"
			>
				<div className="flex items-start gap-3.5">
					<span className="flex size-10 shrink-0 items-center justify-center rounded-full border border-dashed border-violet-500/60 bg-violet-500/[0.08] text-violet-600 dark:border-violet-400/50 dark:bg-violet-400/12 dark:text-violet-300">
						<Layers className="size-4.5" />
					</span>
					<div className="min-w-0 flex-1">
						<h3 className="text-[14.5px] font-semibold tracking-[-0.015em] text-foreground">
							Kanban &rarr; AI Workers
						</h3>

						{/* Agent pills */}
						<div className="mt-2 flex flex-wrap items-center gap-1.5">
							{[
								{ id: "agy", label: "Antigravity" },
								{ id: "claude", label: "Claude Code" },
								{ id: "codex", label: "Codex" },
								{ id: "opencode", label: "OpenCode" },
								{ id: "pi", label: "Pi" },
								{ id: "kiro", label: "Kiro" },
								{ id: "grok", label: "Grok Bot" },
								{ id: "devin", label: "Devin" },
							].map((agent) => (
								<Tag
									key={agent.id}
									size="sm"
									tone="neutral"
									icon={<WorkerAgentIcon agent={agent.id} className="size-3" />}
									className="h-5.5 rounded-full bg-background/80 px-2 text-[11px]"
								>
									{agent.label}
								</Tag>
							))}
						</div>

						{/* Mini 3-segment visual flow bar */}
						<div className="mt-3 space-y-1.5">
							<div className="flex h-2 w-full gap-1.5 overflow-hidden rounded-full">
								<span
									style={{ animationDelay: "120ms" }}
									className="kn-ob-seg h-full w-[28%] rounded-full bg-slate-400/75 dark:bg-slate-500/75"
								/>
								<span
									style={{ animationDelay: "180ms" }}
									className="kn-ob-seg h-full w-[42%] rounded-full bg-violet-600 dark:bg-violet-400"
								/>
								<span
									style={{ animationDelay: "240ms" }}
									className="kn-ob-seg h-full w-[30%] rounded-full bg-emerald-500 dark:bg-emerald-400"
								/>
							</div>
							<div className="flex items-center justify-between text-[10.5px] font-medium text-muted-foreground">
								<span className="inline-flex items-center gap-1">
									<span className="size-1.5 rounded-full bg-slate-400" />
									To do
								</span>
								<span className="inline-flex items-center gap-1 text-violet-700 dark:text-violet-300">
									<span className="size-1.5 rounded-full bg-violet-600 dark:bg-violet-400" />
									In Progress
								</span>
								<span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-300">
									<span className="size-1.5 rounded-full bg-emerald-500" />
									Auto-run
								</span>
							</div>
						</div>
					</div>
				</div>
			</Card>

			{/* Card 3 — Live Watch & Review */}
			<Card
				style={{ animationDelay: "90ms" }}
				className="kn-ob-card-stagger rounded-2xl border-border/75 bg-card/85 p-4 shadow-[0_8px_28px_-18px_rgba(15,23,42,0.18)] backdrop-blur-md dark:border-white/10 dark:bg-card/80 dark:shadow-[0_14px_32px_-18px_rgba(0,0,0,0.6)]"
			>
				<div className="flex items-start gap-3.5">
					<span className="flex size-10 shrink-0 items-center justify-center rounded-full border border-dashed border-emerald-500/60 bg-emerald-500/[0.08] text-emerald-600 dark:border-emerald-400/50 dark:bg-emerald-400/12 dark:text-emerald-300">
						<Terminal className="size-4.5" />
					</span>
					<div className="min-w-0 flex-1">
						<div className="flex flex-wrap items-center justify-between gap-2">
							<h3 className="text-[14.5px] font-semibold tracking-[-0.015em] text-foreground">
								Live Watch &amp; Review
							</h3>
							<Badge
								size="sm"
								shape="pill"
								tone="success"
								icon={<Check className="size-2.5 stroke-[2.75]" />}
								className="h-5 px-2 text-[10px]"
							>
								Done &rarr; Auto-stopped
							</Badge>
						</div>

						{/* Compact 5-block diff meter + LiveActivity indicator */}
						<div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/60 bg-muted/35 px-3 py-2">
							<div className="flex items-center gap-2">
								<ChangeCounts added={142} removed={18} className="text-[11.5px] font-semibold" />
								<MiniChangeBlocks added={142} removed={18} />
								<span className="text-muted-foreground/50">&middot;</span>
								<span className="font-mono text-[10.5px] text-muted-foreground">3 files</span>
							</div>
							<LiveActivity
								compact
								tone="surface"
								leading={<WorkerAgentIcon agent="agy" className="size-3" />}
								title="Reviewed"
								state="finished"
								pulse={false}
								className="max-w-none border-0 bg-transparent shadow-none [&>div]:min-h-0 [&>div]:gap-1.5 [&>div]:p-0 [&>div]:text-[10.5px]"
							/>
						</div>
					</div>
				</div>
			</Card>
		</div>
	);
}

// ─── Step 6: All Set — Glowing Concentric Emerald Checkmark Emblem ───────────

export function OnboardingCompletionEmblem({ className }: { className?: string }) {
	return (
		<div
			className={cn("relative mx-auto flex size-24 items-center justify-center", className)}
			aria-hidden="true"
		>
			<OnboardingVisualStyle />
			{/* Outer soft emerald glow halo */}
			<span className="kn-ob-halo-outer absolute inset-0 rounded-full bg-emerald-500/18 blur-[2px] dark:bg-emerald-400/20" />
			{/* Middle concentric ring */}
			<span className="kn-ob-halo-mid absolute inset-2.5 rounded-full bg-emerald-500/22 ring-1 ring-emerald-500/20 dark:bg-emerald-400/22 dark:ring-emerald-400/25" />
			{/* Core emerald circle + stroked SVG checkmark */}
			<span className="kn-ob-halo-core relative flex size-13 items-center justify-center rounded-full bg-emerald-500 text-white shadow-[0_10px_28px_-6px_rgba(16,185,129,0.65)] dark:bg-emerald-400 dark:text-emerald-950">
				<svg viewBox="0 0 24 24" className="size-6" fill="none">
					<path
						d="M5.5 12.5L10 17L18.5 8"
						stroke="currentColor"
						strokeWidth="2.75"
						strokeLinecap="round"
						strokeLinejoin="round"
						pathLength={1}
						className="kn-ob-check-path"
					/>
				</svg>
			</span>
		</div>
	);
}

/** Backwards-compatible default export alias for hero visual preview. */
export function OnboardingWorkflowPreview({ className }: { className?: string }) {
	return <OnboardingHeroVisual className={className} />;
}
