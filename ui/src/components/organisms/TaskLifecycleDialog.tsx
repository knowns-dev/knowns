import { Loader2, RotateCcw } from "lucide-react";
import { Button } from "../ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "../ui/dialog";
import type { TaskLifecycleResponse } from "@/ui/models/taskLifecycle";
import { TASK_LIFECYCLE_REASON_LABELS } from "@/ui/models/taskLifecycle";

interface TaskLifecycleDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	description?: string;
	response: TaskLifecycleResponse | null;
	loading?: boolean;
	error?: string | null;
	confirmLabel?: string;
	onConfirm: () => void;
	allowCancelWhileLoading?: boolean;
}

/** The tasks of a preview that can be changed now: what a confirm sends and nothing else. */
export function eligibleTaskIds(response: TaskLifecycleResponse | null | undefined): string[] {
	return (response?.items ?? []).filter((item) => item.eligible && item.reasons.length === 0).map((item) => item.taskId);
}

function buildSummaryMessage(
	response: TaskLifecycleResponse | null,
	fallbackDescription: string | undefined,
	eligibleCount: number,
	repairPending: boolean,
): string {
	if (!response) return fallbackDescription || "Checking tasks…";

	const total = response.items.length;
	const skippedCount = Math.max(0, total - eligibleCount);
	const isRestore = response.items.some((item) => item.operation === "unarchive");
	const verb = isRestore ? "restored" : "archived";

	if (repairPending) {
		return "Some tasks could not be updated. Retry to finish the remaining items.";
	}

	if (!response.execute) {
		if (eligibleCount === 0) {
			const firstReason = response.items.find((item) => item.reasons.length > 0)?.reasons[0];
			if (firstReason) {
				const reasonLabel = firstReason.message || TASK_LIFECYCLE_REASON_LABELS[firstReason.code];
				return total === 1
					? `This task cannot be ${verb} right now (${reasonLabel}).`
					: `No tasks can be ${verb} right now (${reasonLabel}).`;
			}
			return isRestore
				? "There are no archived tasks to restore."
				: "There are no completed tasks ready to archive.";
		}

		const noun = eligibleCount === 1 ? "task" : "tasks";
		const base = `${eligibleCount} ${noun} will be ${verb}.`;
		return skippedCount > 0 ? `${base} (${skippedCount} skipped)` : base;
	}

	const changed = response.changed;
	return `${changed} ${changed === 1 ? "task" : "tasks"} ${verb}.`;
}

export function TaskLifecycleDialog({
	open,
	onOpenChange,
	title,
	description,
	response,
	loading = false,
	error,
	confirmLabel = "Confirm",
	onConfirm,
	allowCancelWhileLoading = false,
}: TaskLifecycleDialogProps) {
	const eligible = eligibleTaskIds(response).length;
	const canExecute = !!response && !response.execute && eligible > 0;
	const repairPending = !!response?.failedTaskId
		|| response?.items.some((item) => item.reasons.some((reason) => reason.code === "operation_failed")) === true;
	const canRetry = !!response?.execute && repairPending;

	const summaryMessage = buildSummaryMessage(response, description, eligible, repairPending);
	const primaryLabel = loading
		? "Working…"
		: canRetry
			? "Retry remaining"
			: eligible > 1 && confirmLabel
				? `${confirmLabel} (${eligible})`
				: confirmLabel;

	return (
		<Dialog open={open} onOpenChange={(next) => (!loading || allowCancelWhileLoading) && onOpenChange(next)}>
			<DialogContent className="max-w-md p-6" data-testid="task-lifecycle-dialog">
				<DialogHeader className="space-y-2 text-left">
					<DialogTitle className="text-[16px] font-semibold tracking-tight">{title}</DialogTitle>
					{error ? (
						<DialogDescription className="text-[13px] text-destructive" role="alert">
							{error}
						</DialogDescription>
					) : loading && !response ? (
						<DialogDescription className="flex items-center gap-2 text-[13px] text-muted-foreground">
							<Loader2 className="h-3.5 w-3.5 animate-spin" />
							<span>Checking tasks…</span>
						</DialogDescription>
					) : (
						<DialogDescription className="text-[13.5px] leading-relaxed text-muted-foreground" data-testid="lifecycle-summary">
							{summaryMessage}
						</DialogDescription>
					)}
				</DialogHeader>

				<DialogFooter className="mt-2 gap-2">
					{canExecute || canRetry ? (
						<Button onClick={onConfirm} disabled={loading} data-testid="lifecycle-confirm" className="w-full sm:w-auto">
							{canRetry && <RotateCcw className="mr-1.5 h-3.5 w-3.5" />}
							{primaryLabel}
						</Button>
					) : (
						<Button variant="outline" onClick={() => onOpenChange(false)} disabled={loading && !allowCancelWhileLoading}>
							Close
						</Button>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
