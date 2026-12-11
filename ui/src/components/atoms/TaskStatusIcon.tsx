import { cn } from "@/ui/lib/utils";

interface TaskStatusIconProps {
	status: string;
	className?: string;
}

/**
 * Crisp Linear / Knowns Team geometric status glyph:
 * - todo: hollow circle
 * - in-progress: amber half-filled ring
 * - in-review: indigo 3/4-filled ring
 * - done: emerald solid circle with check
 * - blocked: red circle with slash
 * - on-hold: muted dashed ring
 * - urgent: orange ring with exclamation dot
 */
export function TaskStatusIcon({ status, className }: TaskStatusIconProps) {
	const key = status.toLowerCase();
	const base = cn("size-3.5 shrink-0", className);

	switch (key) {
		case "todo":
			return (
				<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" className={cn(base, "text-muted-foreground/80")}>
					<circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.5" />
				</svg>
			);

		case "in-progress":
			return (
				<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" className={cn(base, "text-amber-500 dark:text-amber-400")}>
					<circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.5" />
					<path d="M8 4.25A3.75 3.75 0 0 1 8 11.75Z" fill="currentColor" />
				</svg>
			);

		case "in-review":
			return (
				<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" className={cn(base, "text-indigo-500 dark:text-indigo-400")}>
					<circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.5" />
					<path d="M8 4.25A3.75 3.75 0 1 1 4.25 8H8Z" fill="currentColor" />
				</svg>
			);

		case "done":
			return (
				<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" className={cn(base, "text-emerald-500 dark:text-emerald-400")}>
					<circle cx="8" cy="8" r="6.25" fill="currentColor" />
					<path
						d="M5.4 8.2 7.15 9.95 10.7 6.35"
						stroke="var(--background)"
						strokeWidth="1.65"
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
				</svg>
			);

		case "blocked":
			return (
				<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" className={cn(base, "text-red-500 dark:text-red-400")}>
					<circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.5" />
					<path d="M5.5 10.5 10.5 5.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
				</svg>
			);

		case "urgent":
			return (
				<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" className={cn(base, "text-orange-500 dark:text-orange-400")}>
					<circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.5" />
					<path d="M8 5.1v3.2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
					<circle cx="8" cy="10.75" r="0.85" fill="currentColor" />
				</svg>
			);

		case "on-hold":
		default:
			return (
				<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" className={cn(base, "text-muted-foreground/65")}>
					<circle
						cx="8"
						cy="8"
						r="5.5"
						stroke="currentColor"
						strokeWidth="1.5"
						strokeDasharray="2.2 2.2"
						strokeLinecap="round"
					/>
				</svg>
			);
	}
}
