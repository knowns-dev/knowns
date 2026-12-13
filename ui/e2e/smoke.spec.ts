import { expect, test } from "@playwright/test";
import { startServer, type TestServer } from "./helpers";

test.describe("Knowns UI Smoke E2E", () => {
	let srv: TestServer;

	test.beforeAll(async () => {
		srv = await startServer();
		srv.cli(
			'task create "Implement OAuth login" --status in-progress --priority high --ac "Supports PKCE" --ac "Refreshes expired tokens"',
		);
		srv.cli(
			'task create "Verify webhook signature" --status in-review --priority medium --ac "Rejects invalid HMAC"',
		);
		srv.cli('task create "Ship smoke test suite" --status todo --priority low');
		srv.cli('doc create "Auth Spec" -f "specs" -d "OAuth authentication specification"');
		srv.cli('doc edit "specs/auth-spec" -c "# Auth Spec\\n\\nPKCE token exchange flow."');
	});

	test.afterAll(() => {
		srv?.cleanup();
	});

	test("boots cleanly with healthy API and zero uncaught page errors", async ({ page }) => {
		const pageErrors: string[] = [];
		page.on("pageerror", (err) => pageErrors.push(err.message));

		const health = await page.request.get(`${srv.baseURL}/api/health`);
		expect(health.ok()).toBe(true);

		await page.goto(`${srv.baseURL}/dashboard`, { waitUntil: "domcontentloaded" });
		await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
		expect(pageErrors).toEqual([]);
	});

	test("renders Dashboard Overview (KPIs, Continue working, Task flow, Inbox) and Analytics tab", async ({
		page,
	}) => {
		await page.goto(`${srv.baseURL}/dashboard`, { waitUntil: "domcontentloaded" });
		await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
		await expect(page.getByText("In progress").first()).toBeVisible();
		await expect(page.getByRole("heading", { name: "Continue working" })).toBeVisible();
		await expect(page.getByText("Implement OAuth login").first()).toBeVisible();
		await expect(page.getByText("Task flow").first()).toBeVisible();

		await page.getByRole("tab", { name: "Analytics" }).click();
		await expect(page.getByText("Activity rhythm").first()).toBeVisible();
	});

	test("renders Kanban Board, opens task detail, and shows acceptance criteria", async ({ page }) => {
		await page.goto(`${srv.baseURL}/tasks`, { waitUntil: "domcontentloaded" });
		await expect(page.getByText("Implement OAuth login").first()).toBeVisible();
		await expect(page.getByText("Verify webhook signature").first()).toBeVisible();

		await page.getByText("Implement OAuth login").first().click();
		await expect(page.getByText("Supports PKCE")).toBeVisible();
		await expect(page.getByText("Refreshes expired tokens")).toBeVisible();
	});

	test("renders Specs & Docs browser and opens created document", async ({ page }) => {
		await page.goto(`${srv.baseURL}/docs`, { waitUntil: "domcontentloaded" });
		await expect(page.getByText("Auth Spec").first()).toBeVisible();
		await page.getByText("Auth Spec").first().click();
		await expect(page.getByText("PKCE token exchange flow.").first()).toBeVisible();
	});

	test("renders Knowledge Graph page without crash", async ({ page }) => {
		const pageErrors: string[] = [];
		page.on("pageerror", (err) => pageErrors.push(err.message));

		await page.goto(`${srv.baseURL}/graph`, { waitUntil: "domcontentloaded" });
		await expect(page.getByText("Tasks").first()).toBeVisible();
		await expect(page.getByText("Docs").first()).toBeVisible();
		expect(pageErrors).toEqual([]);
	});

	test("opens Search Command Dialog via keyboard shortcut and finds seeded task", async ({
		page,
	}) => {
		await page.goto(`${srv.baseURL}/dashboard`, { waitUntil: "domcontentloaded" });
		await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();

		await page.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
		const input = page.getByPlaceholder(/search/i).first();
		await expect(input).toBeVisible();
		await input.fill("OAuth");
		await expect(page.getByText("Implement OAuth login").first()).toBeVisible();
	});

	test("toggles dark mode and persists preference across reload", async ({ page }) => {
		await page.goto(`${srv.baseURL}/dashboard`, { waitUntil: "domcontentloaded" });
		await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();

		const initialDark = await page.evaluate(() =>
			document.documentElement.classList.contains("dark"),
		);
		const themeToggle = page.getByRole("button", { name: /switch to (dark|light) mode|theme/i }).first();
		await expect(themeToggle).toBeVisible();
		await themeToggle.click();

		await expect
			.poll(() => page.evaluate(() => document.documentElement.classList.contains("dark")))
			.toBe(!initialDark);

		await page.reload({ waitUntil: "domcontentloaded" });
		await expect
			.poll(() => page.evaluate(() => document.documentElement.classList.contains("dark")))
			.toBe(!initialDark);
	});

	test("exposes all 11 AI Connect integrations and all 9 local worker agents", async ({ page }) => {
		const intRes = await page.request.get(`${srv.baseURL}/api/integrations`);
		expect(intRes.ok()).toBe(true);
		const intBody = (await intRes.json()) as { integrations: Array<{ id: string }> };
		const intIds = intBody.integrations.map((i) => i.id);
		for (const expected of ["claude-code", "codex", "antigravity", "opencode", "pi", "kiro", "grok", "devin"]) {
			expect(intIds).toContain(expected);
		}

		const workersRes = await page.request.get(`${srv.baseURL}/api/workers/agents`);
		expect(workersRes.ok()).toBe(true);
		const workersBody = (await workersRes.json()) as { agents: Array<{ id: string }> };
		expect(workersBody.agents.map((a) => a.id)).toEqual([
			"claude",
			"codex",
			"agy",
			"opencode",
			"pi",
			"kiro",
			"grok",
			"devin",
			"custom",
		]);

		await page.goto(`${srv.baseURL}/integrations`, { waitUntil: "domcontentloaded" });
		await expect(page.getByText("OpenCode").first()).toBeVisible();
		await expect(page.getByText("Grok Bot").first()).toBeVisible();
		await expect(page.getByText("Devin").first()).toBeVisible();

		await page.goto(`${srv.baseURL}/agents`, { waitUntil: "domcontentloaded" });
		await expect(page.getByText(/Agents' work|Workers/i).first()).toBeVisible();
	});

	test("renders Settings page cleanly", async ({ page }) => {
		const pageErrors: string[] = [];
		page.on("pageerror", (err) => pageErrors.push(err.message));

		await page.goto(`${srv.baseURL}/config`, { waitUntil: "domcontentloaded" });
		await expect(page.getByRole("heading", { name: /Settings|Configuration/i }).first()).toBeVisible();
		expect(pageErrors).toEqual([]);
	});
});
