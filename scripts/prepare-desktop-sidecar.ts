#!/usr/bin/env bun
import { chmodSync, copyFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

interface TargetMapping {
	bunTarget: string;
	distSubdir: string;
	ext: "" | ".exe";
}

export const TAURI_TARGET_MAP: Record<string, TargetMapping> = {
	"aarch64-apple-darwin": { bunTarget: "bun-darwin-arm64", distSubdir: "darwin-arm64", ext: "" },
	"x86_64-apple-darwin": { bunTarget: "bun-darwin-x64", distSubdir: "darwin-x64", ext: "" },
	"x86_64-pc-windows-msvc": {
		bunTarget: "bun-windows-x64",
		distSubdir: "windows-x64",
		ext: ".exe",
	},
	"aarch64-pc-windows-msvc": {
		bunTarget: "bun-windows-arm64",
		distSubdir: "windows-arm64",
		ext: ".exe",
	},
	"x86_64-unknown-linux-gnu": { bunTarget: "bun-linux-x64", distSubdir: "linux-x64", ext: "" },
	"aarch64-unknown-linux-gnu": {
		bunTarget: "bun-linux-arm64",
		distSubdir: "linux-arm64",
		ext: "",
	},
};

export function detectHostTriple(
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): string {
	if (platform === "darwin") {
		return arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
	}
	if (platform === "win32") {
		return arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
	}
	if (platform === "linux") {
		return arch === "arm64" ? "aarch64-unknown-linux-gnu" : "x86_64-unknown-linux-gnu";
	}
	throw new Error(`Unsupported host platform/arch: ${platform}/${arch}`);
}

function runStep(cmd: string[], cwd: string, envOverrides?: Record<string, string>): void {
	const proc = Bun.spawnSync(cmd, {
		cwd,
		stdout: "inherit",
		stderr: "inherit",
		env: { ...process.env, ...envOverrides },
	});
	if (proc.exitCode !== 0) {
		throw new Error(`Command failed (${proc.exitCode}): ${cmd.join(" ")} (cwd: ${cwd})`);
	}
}

function parseArgs(argv: string[]): {
	target: string;
	skipUi: boolean;
	skipInstall: boolean;
	version?: string;
} {
	let target = process.env.DESKTOP_TARGET?.trim() || "";
	let skipUi = false;
	let skipInstall = false;
	let version: string | undefined;

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--target" && argv[i + 1]) {
			target = argv[++i] as string;
		} else if (arg?.startsWith("--target=")) {
			target = arg.slice("--target=".length);
		} else if (arg === "--version" && argv[i + 1]) {
			version = argv[++i];
		} else if (arg?.startsWith("--version=")) {
			version = arg.slice("--version=".length);
		} else if (arg === "--skip-ui") {
			skipUi = true;
		} else if (arg === "--skip-install") {
			skipInstall = true;
		} else if (arg === "--help" || arg === "-h") {
			console.log(
				[
					"Usage: bun scripts/prepare-desktop-sidecar.ts [options]",
					"",
					"Options:",
					"  --target <rust-triple>   Target triple (default: host triple)",
					`                           Supported: ${Object.keys(TAURI_TARGET_MAP).join(", ")}`,
					"  --version <semver>       Override KNOWNS_VERSION / APP_VERSION",
					"  --skip-ui                Skip rebuilding ui/ before compiling cli/",
					"  --skip-install           Skip running bun install in ui/ and cli/",
				].join("\n"),
			);
			process.exit(0);
		}
	}

	if (!target) {
		target = detectHostTriple();
	}

	return { target, skipUi, skipInstall, version };
}

function main(): void {
	const repoRoot = resolve(import.meta.dir, "..");
	const { target, skipUi, skipInstall, version } = parseArgs(process.argv.slice(2));
	const mapping = TAURI_TARGET_MAP[target];
	if (!mapping) {
		console.error(
			`Unsupported Tauri target triple "${target}". Supported: ${Object.keys(TAURI_TARGET_MAP).join(", ")}`,
		);
		process.exit(1);
	}

	const versionEnv: Record<string, string> = {};
	if (version) {
		versionEnv.KNOWNS_VERSION = version;
		versionEnv.APP_VERSION = version;
	}

	const uiDir = join(repoRoot, "ui");
	const cliDir = join(repoRoot, "cli");

	if (!skipUi) {
		console.log("==> Building UI (ui/)...");
		if (!skipInstall) {
			runStep(["bun", "install"], uiDir, versionEnv);
		}
		runStep(["bun", "run", "build"], uiDir, versionEnv);
	}

	console.log(`==> Compiling Knowns CLI sidecar (${mapping.bunTarget})...`);
	if (!skipInstall) {
		runStep(["bun", "install"], cliDir, versionEnv);
	}
	runStep(["bun", "run", "gen"], cliDir, versionEnv);
	runStep(["bun", "run", "build", mapping.bunTarget], cliDir, versionEnv);

	const builtBinary = join(cliDir, "dist", mapping.distSubdir, `knowns${mapping.ext}`);
	if (!existsSync(builtBinary)) {
		throw new Error(`Expected compiled sidecar binary not found at ${builtBinary}`);
	}

	const destPath = join(
		repoRoot,
		"desktop",
		"src-tauri",
		"binaries",
		`knowns-${target}${mapping.ext}`,
	);
	mkdirSync(dirname(destPath), { recursive: true });

	const tmpPath = `${destPath}.${process.pid}.tmp`;
	copyFileSync(builtBinary, tmpPath);
	if (mapping.ext === "") {
		chmodSync(tmpPath, 0o755);
	}
	renameSync(tmpPath, destPath);

	const sizeMb = (statSync(destPath).size / (1024 * 1024)).toFixed(1);
	console.log(`✓ Prepared Tauri sidecar: ${destPath} (${sizeMb} MB)`);
}

if (import.meta.main) {
	main();
}
