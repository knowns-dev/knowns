import { defineConfig } from "@playwright/test";

const isCI = !!process.env.CI;

export default defineConfig({
	testDir: "./e2e",
	timeout: isCI ? 90_000 : 60_000,
	retries: isCI ? 1 : 0,
	workers: 1, // sequential — each test manages its own server
	reporter: [["list"], ["html", { open: "never" }]],
	expect: {
		timeout: isCI ? 10_000 : 5_000,
	},
	use: {
		headless: true,
		// The graph renders through Sigma/WebGL. Headless Chromium has no GPU
		// backend, so without SwiftShader every graph test would only ever see
		// the crash/fallback path instead of the real renderer.
		launchOptions: { args: ["--enable-unsafe-swiftshader"] },
		screenshot: "only-on-failure",
		trace: "retain-on-failure",
		actionTimeout: isCI ? 15_000 : 10_000,
	},
	projects: [
		{
			name: "chromium",
			use: {
				browserName: "chromium",
				...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}),
			},
		},
	],
});
