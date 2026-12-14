import { useMemo } from "react";
import { createPortal } from "react-dom";
import {
	Archive,
	ArrowUpRight,
	CheckCircle2,
	Copy,
	FileText,
	Flag,
	Layers,
	Link2,
	RotateCcw,
	User,
	UserMinus,
} from "lucide-react";
import { api, type HubTask } from "@/ui/api/client";
import type { Task, TaskPriority, TaskStatus } from "@/ui/models/task";
import { getTaskLifecycleState } from "@/ui/models/taskLifecycle";
import { TaskStatusIcon } from "@/ui/components/atoms/TaskStatusIcon";
import { Menu, type MenuItem, type MenuSection } from "@/ui/components/ui/knowns/menu";
import { PriorityBars, type Priority as KnownsPriority } from "@/ui/components/ui/knowns/priority-bars";
import { toast } from "@/ui/components/ui/sonner";
import { columnLabel } from "./boardHelpers";

export interface TaskContextMenuState {
	task: Task | HubTask;
	x: number;
	y: number;
}

interface TaskContextMenuProps {
	state: TaskContextMenuState | null;
	onClose: () => void;
	statuses: readonly string[];
	assignees?: readonly string[];
	onOpen: (task: Task | HubTask) => void;
	/** Optional custom status change handler (e.g. Board optimistic move). */
	onChangeStatus?: (task: Task | HubTask, nextStatus: TaskStatus) => void | Promise<void>;
	/** Optional optimistic local patch callback after priority/assignee update. */
	onPatched?: (updated: Task) => void;
	/** Optional optimistic remove callback after archiving. */
	onRemoved?: (taskId: string) => void;
	/** Called after any server mutation to refresh counts/hub summary. */
	onMutated?: () => void;
}

const PRIORITIES: readonly { value: TaskPriority; label: string; bar: KnownsPriority }[] = [
	{ value: "high", label: "High", bar: "high" },
	{ value: "medium", label: "Medium", bar: "medium" },
	{ value: "low", label: "Low", bar: "low" },
];

async function copyText(text: string, label: string): Promise<void> {
	try {
		await navigator.clipboard.writeText(text);
		toast.success(`Copied ${label}`, { description: text });
	} catch {
		toast.error(`Failed to copy ${label}`);
	}
}

export function TaskContextMenu({
	state,
	onClose,
	statuses,
	assignees = [],
	onOpen,
	onChangeStatus,
	onPatched,
	onRemoved,
	onMutated,
}: TaskContextMenuProps) {
	const task = state?.task ?? null;
	const projectId = task && "projectId" in task ? task.projectId : undefined;
	const isCrossProject = Boolean(projectId);

	const sections = useMemo<MenuSection[]>(() => {
		if (!task) return [];
		const lifecycle = getTaskLifecycleState(task);
		const isArchived = lifecycle === "archived" || task.archived;
		const uniqueAssignees = Array.from(
			new Set([
				...assignees.map((a) => a.trim()).filter(Boolean),
				...(task.assignee?.trim() ? [task.assignee.trim()] : []),
			]),
		).sort((a, b) => a.localeCompare(b));

		const statusItems: MenuItem[] = statuses.map((status) => ({
			id: `status:${status}`,
			label: columnLabel(status),
			kind: "radio",
			checked: task.status === status,
			icon: <TaskStatusIcon status={status} className="size-3.5" />,
		}));

		const priorityItems: MenuItem[] = PRIORITIES.map((p) => ({
			id: `priority:${p.value}`,
			label: p.label,
			kind: "radio",
			checked: task.priority === p.value,
			icon: <PriorityBars priority={p.bar} label={false} className="size-3.5" />,
		}));

		const assigneeItems: MenuItem[] = [
			{
				id: "assignee:",
				label: "Unassigned",
				kind: "radio",
				checked: !task.assignee?.trim(),
				icon: <UserMinus className="size-3.5 text-muted-foreground" />,
			},
			...uniqueAssignees.map((person) => ({
				id: `assignee:${person}`,
				label: person.replace(/^@/, ""),
				kind: "radio" as const,
				checked: task.assignee?.trim() === person,
				icon: <User className="size-3.5 text-muted-foreground" />,
			})),
		];

		const primaryItems: MenuItem[] = [
			{
				id: "open",
				label: "Open task",
				icon: <ArrowUpRight className="size-3.5" />,
			},
		];

		if (!isArchived) {
			primaryItems.push(
				{
					id: "submenu:status",
					label: "Status",
					icon: <Layers className="size-3.5" />,
					items: statusItems,
				},
				{
					id: "submenu:priority",
					label: "Priority",
					icon: <Flag className="size-3.5" />,
					items: priorityItems,
				},
			);
			if (uniqueAssignees.length > 0 || task.assignee) {
				primaryItems.push({
					id: "submenu:assignee",
					label: "Assignee",
					icon: <User className="size-3.5" />,
					items: assigneeItems,
				});
			}
		}

		const copyItems: MenuItem[] = [
			{
				id: "copy:id",
				label: "Copy ID",
				shortcut: task.id,
				icon: <Copy className="size-3.5" />,
			},
			{
				id: "copy:ref",
				label: "Copy @task reference",
				icon: <Link2 className="size-3.5" />,
			},
			{
				id: "copy:title",
				label: "Copy title",
				icon: <FileText className="size-3.5" />,
			},
		];

		const lifecycleItems: MenuItem[] = [];
		if (isArchived && !isCrossProject) {
			lifecycleItems.push({
				id: "lifecycle:restore",
				label: "Restore task",
				icon: <RotateCcw className="size-3.5" />,
			});
		} else if (!isArchived) {
			if (task.status !== "done") {
				lifecycleItems.push({
					id: "status:done",
					label: "Mark as Done",
					icon: <CheckCircle2 className="size-3.5 text-emerald-600 dark:text-emerald-400" />,
				});
			}
			if (task.status === "done" && !isCrossProject) {
				lifecycleItems.push({
					id: "lifecycle:archive",
					label: "Archive task",
					icon: <Archive className="size-3.5" />,
				});
			}
		}

		const out: MenuSection[] = [
			{ id: "primary", items: primaryItems },
			{ id: "copy", items: copyItems },
		];
		if (lifecycleItems.length > 0) {
			out.push({ id: "lifecycle", items: lifecycleItems });
		}
		return out;
	}, [task, statuses, assignees, isCrossProject]);

	const handleSelect = (item: MenuItem) => {
		if (!task) return;
		const id = item.id;
		onClose();

		if (id === "open") {
			onOpen(task);
			return;
		}
		if (id === "copy:id") {
			void copyText(task.id, "task ID");
			return;
		}
		if (id === "copy:ref") {
			void copyText(`@task-${task.id}`, "task reference");
			return;
		}
		if (id === "copy:title") {
			void copyText(task.title, "title");
			return;
		}
		if (id.startsWith("status:")) {
			const nextStatus = id.slice("status:".length) as TaskStatus;
			if (nextStatus === task.status) return;
			if (onChangeStatus) {
				void onChangeStatus(task, nextStatus);
				return;
			}
			onPatched?.({ ...task, status: nextStatus });
			api
				.updateTask(task.id, { status: nextStatus }, projectId)
				.then((updated) => {
					onPatched?.(updated);
					toast.success("Status updated", {
						description: `${task.id} moved to ${columnLabel(nextStatus)}`,
					});
					onMutated?.();
				})
				.catch((err: unknown) => {
					toast.error("Failed to update status", {
						description: err instanceof Error ? err.message : String(err),
					});
					onMutated?.();
				});
			return;
		}
		if (id.startsWith("priority:")) {
			const nextPriority = id.slice("priority:".length) as TaskPriority;
			if (nextPriority === task.priority) return;
			onPatched?.({ ...task, priority: nextPriority });
			api
				.updateTask(task.id, { priority: nextPriority }, projectId)
				.then((updated) => {
					onPatched?.(updated);
					toast.success("Priority updated", {
						description: `${task.id} set to ${nextPriority}`,
					});
					onMutated?.();
				})
				.catch((err: unknown) => {
					toast.error("Failed to update priority", {
						description: err instanceof Error ? err.message : String(err),
					});
					onMutated?.();
				});
			return;
		}
		if (id.startsWith("assignee:")) {
			const nextAssignee = id.slice("assignee:".length);
			if ((task.assignee ?? "") === nextAssignee) return;
			onPatched?.({ ...task, assignee: nextAssignee || undefined });
			api
				.updateTask(task.id, { assignee: nextAssignee }, projectId)
				.then((updated) => {
					onPatched?.(updated);
					toast.success("Assignee updated", {
						description: nextAssignee ? `${task.id} assigned to ${nextAssignee}` : `${task.id} unassigned`,
					});
					onMutated?.();
				})
				.catch((err: unknown) => {
					toast.error("Failed to update assignee", {
						description: err instanceof Error ? err.message : String(err),
					});
					onMutated?.();
				});
			return;
		}
		if (id === "lifecycle:archive") {
			api
				.archiveTask(task.id, true)
				.then(() => {
					onRemoved?.(task.id);
					toast.success("Task archived", { description: task.id });
					onMutated?.();
				})
				.catch((err: unknown) => {
					toast.error("Failed to archive task", {
						description: err instanceof Error ? err.message : String(err),
					});
				});
			return;
		}
		if (id === "lifecycle:restore") {
			api
				.unarchiveTask(task.id, true)
				.then(() => {
					onRemoved?.(task.id);
					toast.success("Task restored", { description: task.id });
					onMutated?.();
				})
				.catch((err: unknown) => {
					toast.error("Failed to restore task", {
						description: err instanceof Error ? err.message : String(err),
					});
				});
		}
	};

	if (!state || !task || typeof document === "undefined") return null;

	return createPortal(
		<Menu
			key={`${task.id}:${state.x}:${state.y}`}
			aria-label={`Actions for ${task.id}`}
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			align="start"
			side="bottom"
			width={232}
			items={sections}
			onSelect={handleSelect}
			header={
				<div className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-muted-foreground">
					<span className="shrink-0 font-mono font-medium text-foreground/85">{task.id}</span>
					<span aria-hidden="true">·</span>
					<span className="truncate">{task.title}</span>
				</div>
			}
			trigger={
				<span
					aria-hidden="true"
					style={{
						position: "fixed",
						left: state.x,
						top: state.y,
						width: 0,
						height: 0,
						pointerEvents: "none",
					}}
				/>
			}
		/>,
		document.body,
	);
}
