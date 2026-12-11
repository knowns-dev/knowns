import { describe, expect, mock, test } from "bun:test";

// WorkersContext and SidebarOnboardingCard import navigateTo from @/ui/lib/navigation,
// which eagerly initializes TanStack Router's browser history (unavailable in Bun unit tests).
mock.module("@/ui/lib/navigation", () => ({
	navigateTo: () => Promise.resolve(),
}));

const { computeClampedPreviewTop, computeOnboardingSteps } = await import(
	"./SidebarOnboardingCard"
);

describe("computeClampedPreviewTop", () => {
	test("clamps to the top viewport margin when the hovered row is near the top edge", () => {
		expect(computeClampedPreviewTop(24, 180, 800, 12)).toBe(12);
		expect(computeClampedPreviewTop(0, 180, 800, 16)).toBe(16);
	});

	test("centers the preview vertically on the row when comfortably within bounds", () => {
		expect(computeClampedPreviewTop(400, 180, 800, 12)).toBe(310);
		expect(computeClampedPreviewTop(350, 160, 900, 12)).toBe(270);
	});

	test("clamps flush above the bottom viewport margin for bottom rows such as Run a worker", () => {
		expect(computeClampedPreviewTop(760, 180, 800, 12)).toBe(608);
		expect(computeClampedPreviewTop(795, 180, 800, 12)).toBe(608);
	});

	test("falls back cleanly to the top margin when the preview exceeds available viewport height", () => {
		expect(computeClampedPreviewTop(120, 300, 240, 12)).toBe(12);
	});
});

describe("computeOnboardingSteps", () => {
	test("returns 0/5 completed on an empty machine with no skipped badge by default", () => {
		const steps = computeOnboardingSteps({
			projectCount: 0,
			connectedToolsCount: 0,
			workerOnboardingCompleted: false,
			hasAnyTask: false,
			workerCount: 0,
		});

		expect(steps.map((s) => s.id)).toEqual([
			"project",
			"tools",
			"profiles",
			"task",
			"worker",
		]);
		expect(steps.map((s) => s.label)).toEqual([
			"Add a project",
			"Connect AI tools",
			"Worker profiles",
			"Create a task",
			"Run a worker",
		]);
		expect(steps.filter((s) => s.done)).toHaveLength(0);
		expect(steps.every((s) => s.skipped === false)).toBe(true);
	});

	test("computes 3/5 partial progress accurately across mixed app state", () => {
		const steps = computeOnboardingSteps({
			projectCount: 2,
			connectedToolsCount: 1,
			workerOnboardingCompleted: false,
			hasAnyTask: true,
			workerCount: 0,
		});

		expect(steps.filter((s) => s.done)).toHaveLength(3);
		expect(steps.find((s) => s.id === "project")?.done).toBe(true);
		expect(steps.find((s) => s.id === "tools")?.done).toBe(true);
		expect(steps.find((s) => s.id === "profiles")?.done).toBe(false);
		expect(steps.find((s) => s.id === "task")?.done).toBe(true);
		expect(steps.find((s) => s.id === "worker")?.done).toBe(false);
	});

	test("computes 5/5 when all steps are complete", () => {
		const steps = computeOnboardingSteps({
			projectCount: 1,
			connectedToolsCount: 3,
			workerOnboardingCompleted: true,
			hasAnyTask: true,
			workerCount: 2,
			onboardingSkipped: true,
		});

		expect(steps.filter((s) => s.done)).toHaveLength(5);
		expect(steps.every((s) => s.done)).toBe(true);
		expect(steps.find((s) => s.id === "project")?.skipped).toBe(false);
	});

	test("marks Add a project as Skipped only when incomplete and onboardingSkipped is true", () => {
		const skippedSteps = computeOnboardingSteps({
			projectCount: 0,
			connectedToolsCount: 1,
			workerOnboardingCompleted: false,
			hasAnyTask: false,
			workerCount: 0,
			onboardingSkipped: true,
		});

		expect(skippedSteps.find((s) => s.id === "project")).toEqual({
			id: "project",
			label: "Add a project",
			done: false,
			skipped: true,
		});
		expect(
			skippedSteps
				.filter((s) => s.id !== "project")
				.every((s) => s.skipped === false),
		).toBe(true);

		const completedSteps = computeOnboardingSteps({
			projectCount: 1,
			connectedToolsCount: 0,
			workerOnboardingCompleted: false,
			hasAnyTask: false,
			workerCount: 0,
			onboardingSkipped: true,
		});
		expect(completedSteps.find((s) => s.id === "project")?.done).toBe(true);
		expect(completedSteps.find((s) => s.id === "project")?.skipped).toBe(false);
	});
});
