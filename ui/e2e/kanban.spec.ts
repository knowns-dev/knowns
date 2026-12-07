import { test, expect } from "@playwright/test";
import { boardCard, boardColumn, startServer, type TestServer } from "./helpers";

let server: TestServer;

test.beforeAll(async () => {
	server = await startServer();
});

test.afterAll(() => {
	server?.cleanup();
});

test.describe("Kanban Board", () => {
	test("shows board columns", async ({ page }) => {
		await test.step("Navigate to kanban page", async () => {
			await page.goto(`${server.baseURL}/kanban`);
		});

		await test.step("Shared page header is visible", async () => {
			// /kanban is now the unified Tasks page pinned to board view.
			await expect(page.getByRole("heading", { name: "Tasks" })).toBeVisible();
			await expect(page.getByRole("button", { name: "Board view" })).toHaveAttribute(
				"aria-pressed",
				"true",
			);
		});

		await test.step("Board columns are rendered", async () => {
			await expect(page.getByRole("region", { name: "Task board" })).toBeVisible();
			for (const name of ["To Do", "In Progress", "Done"]) {
				await expect(page.getByRole("heading", { level: 3, name, exact: true })).toBeVisible();
			}
			await expect(boardColumn(page, "todo").first()).toBeVisible();
		});
	});

	test("displays tasks created via CLI", async ({ page }) => {
		await test.step("Create task via CLI", async () => {
			server.cli('task create "Kanban Visible Task" -d "Should appear on board"');
		});

		await test.step("Navigate to kanban page", async () => {
			await page.goto(`${server.baseURL}/kanban`);
		});

		await test.step("Task is visible in the To Do column", async () => {
			await expect(boardCard(boardColumn(page, "todo"), "Kanban Visible Task")).toBeVisible();
		});
	});

	test("opens task detail on click", async ({ page }) => {
		await test.step("Create task via CLI", async () => {
			server.cli('task create "Clickable Task" -d "Click to see details"');
		});

		await test.step("Navigate to kanban page", async () => {
			await page.goto(`${server.baseURL}/kanban`);
		});

		await test.step("Click the task card", async () => {
			await boardCard(page, "Clickable Task").click();
		});

		await test.step("Task detail sheet opens with description", async () => {
			await expect(page.getByRole("heading", { name: "Description" })).toBeVisible();
		});
	});

	test("can create task from board UI", async ({ page }) => {
		await test.step("Navigate to kanban page", async () => {
			await page.goto(`${server.baseURL}/kanban`);
		});

		await test.step("Open 'Add card' in the To Do column", async () => {
			await boardColumn(page, "todo").first().getByRole("button", { name: "Add card" }).click();
		});

		await test.step("Type the title and press Enter", async () => {
			const input = page.getByRole("textbox", { name: "New card in To Do" });
			await input.fill("Board Created Task");
			await input.press("Enter");
		});

		await test.step("New task appears in the To Do column", async () => {
			await expect(boardCard(boardColumn(page, "todo"), "Board Created Task")).toBeVisible();
		});
	});

	test("hides and shows a column", async ({ page }) => {
		await test.step("Navigate to kanban page", async () => {
			await page.goto(`${server.baseURL}/kanban`);
			await expect(boardColumn(page, "blocked").first()).toBeVisible();
		});

		const toggle = page.getByRole("group", { name: "Visible columns" }).getByRole("button", { name: /^Blocked/ });

		await test.step("Hide Blocked", async () => {
			await toggle.click();
			await expect(toggle).toHaveAttribute("aria-pressed", "false");
			await expect(boardColumn(page, "blocked")).toHaveCount(0);
		});

		await test.step("Choice survives a reload", async () => {
			await page.reload();
			await expect(boardColumn(page, "todo").first()).toBeVisible();
			await expect(boardColumn(page, "blocked")).toHaveCount(0);
		});

		await test.step("Show Blocked again", async () => {
			await toggle.click();
			await expect(boardColumn(page, "blocked").first()).toBeVisible();
		});
	});

	test("swimlanes per assignee", async ({ page }) => {
		await test.step("Create an assigned task", async () => {
			server.cli('task create "Lane Task" -a @alice');
		});

		await test.step("Navigate to kanban and group by assignee", async () => {
			await page.goto(`${server.baseURL}/kanban`);
			await page.getByRole("radio", { name: "Assignee" }).click();
		});

		await test.step("The card sits in alice's To Do lane", async () => {
			await expect(boardCard(page.getByRole("group", { name: "To Do, alice" }), "Lane Task")).toBeVisible();
		});
	});

	test("empty column shows one dashed create card at top on hover/focus", async ({ page }) => {
		await page.goto(`${server.baseURL}/kanban`);
		const inProgress = boardColumn(page, "in-progress").first();
		const emptyList = inProgress.locator("[data-kb-list]");
		const addButton = inProgress.getByRole("button", { name: "Add card" });

		await test.step("At rest: empty list collapses and create card stays hidden", async () => {
			await page.mouse.move(0, 0);
			const listHeight = await emptyList.evaluate((el) => el.getBoundingClientRect().height);
			expect(listHeight).toBe(0);
			await expect.poll(() => addButton.evaluate((el) => getComputedStyle(el).opacity)).toBe("0");
		});

		await test.step("Hover reveals a single dashed create card at the top of the column", async () => {
			await inProgress.hover();
			await expect.poll(() => addButton.evaluate((el) => getComputedStyle(el).opacity)).toBe("1");
			const [cellBox, addBox] = await Promise.all([inProgress.boundingBox(), addButton.boundingBox()]);
			expect(cellBox).not.toBeNull();
			expect(addBox).not.toBeNull();
			expect(Math.round(addBox!.y - cellBox!.y)).toBeLessThanOrEqual(12);
			expect(addBox!.height).toBeGreaterThanOrEqual(64);
			const borderStyle = await addButton.evaluate((el) => getComputedStyle(el).borderTopStyle);
			expect(borderStyle).toBe("dashed");
		});

		await test.step("Keyboard focus also reveals the create card", async () => {
			await page.mouse.move(0, 0);
			await expect.poll(() => addButton.evaluate((el) => getComputedStyle(el).opacity)).toBe("0");
			await addButton.focus();
			await expect.poll(() => addButton.evaluate((el) => getComputedStyle(el).opacity)).toBe("1");
		});
	});
});
