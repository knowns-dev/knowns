#!/usr/bin/env bun
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

interface TargetMapping {
	bunTarget: string;
	distSubdir: string;
	ext: "" | ".exe";
}

export const HERDR_CORE_VERSION = "0.1.20";
export const HERDR_CORE_STUB_MARKER = "KNOWNS_HERDR_CORE_PLACEHOLDER_STUB";
const MIN_REAL_BINARY_BYTES = 1024;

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

export function resolveHerdrCoreVersion(
	env: Record<string, string | undefined> = process.env,
	override?: string,
): string {
	const fromOverride = override?.trim();
	if (fromOverride) {
		return fromOverride;
	}
	const fromEnv = env.KNOWNS_HERDR_CORE_VERSION?.trim();
	return fromEnv || HERDR_CORE_VERSION;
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

function probeHerdrCoreVersion(binaryPath: string): string | null {
	try {
		const proc = Bun.spawnSync([binaryPath, "--version"], {
			stdout: "pipe",
			stderr: "pipe",
		});
		if (proc.exitCode !== 0) {
			return null;
		}
		const output = proc.stdout.toString("utf8").trim();
		const match = output.match(/(\d+\.\d+\.\d+(?:[-+][^\s]+)?)/);
		return match?.[1] ?? (output || null);
	} catch {
		return null;
	}
}

function isRealBinaryFile(filePath: string): boolean {
	if (!existsSync(filePath)) {
		return false;
	}
	try {
		const stat = statSync(filePath);
		if (!stat.isFile() || stat.size < MIN_REAL_BINARY_BYTES) {
			return false;
		}
		return true;
	} catch {
		return false;
	}
}

function stageFileAtomically(sourcePath: string, destPath: string, isWindows: boolean): void {
	mkdirSync(dirname(destPath), { recursive: true });
	const tmpPath = `${destPath}.${process.pid}.tmp`;
	try {
		copyFileSync(sourcePath, tmpPath);
		if (!isWindows) {
			chmodSync(tmpPath, 0o755);
		}
		renameSync(tmpPath, destPath);
	} catch (err) {
		rmSync(tmpPath, { force: true });
		throw err;
	}
}

function writeHerdrCoreStub(destPath: string, isWindows: boolean): void {
	mkdirSync(dirname(destPath), { recursive: true });
	const tmpPath = `${destPath}.${process.pid}.tmp`;
	const content = isWindows
		? ""
		: `#!/bin/sh\n# ${HERDR_CORE_STUB_MARKER}\necho "herdr-core sidecar placeholder; stage a real binary or set KNOWNS_HERDR_CORE_SOURCE" >&2\nexit 1\n`;
	try {
		writeFileSync(tmpPath, content, "utf8");
		if (!isWindows) {
			chmodSync(tmpPath, 0o755);
		}
		renameSync(tmpPath, destPath);
	} catch (err) {
		rmSync(tmpPath, { force: true });
		throw err;
	}
}

function findBinaryRecursive(dir: string, candidates: string[]): string | null {
	const entries = readdirSync(dir, { withFileTypes: true });
	for (const entry of entries) {
		const full = join(dir, entry.name);
		if (entry.isFile() && candidates.includes(entry.name)) {
			return full;
		}
	}
	for (const entry of entries) {
		if (entry.isDirectory()) {
			const nested = findBinaryRecursive(join(dir, entry.name), candidates);
			if (nested) {
				return nested;
			}
		}
	}
	return null;
}

function findLocalMacOsHerdrCore(): string | null {
	const home = homedir();
	const candidates = [
		join(home, ".local", "share", "herdr-core", "active", "Herdr Core.app", "Contents", "MacOS", "herdr-core"),
		join(home, ".local", "share", "herdr-core", "current", "Contents", "MacOS", "herdr-core"),
	];
	for (const candidate of candidates) {
		if (isRealBinaryFile(candidate)) {
			return candidate;
		}
	}
	return null;
}

function findLocalPathHerdrCore(): string | null {
	for (const binName of ["herdr-core", "hc"]) {
		const found = Bun.which(binName);
		if (found && isRealBinaryFile(found)) {
			return found;
		}
	}
	return null;
}

async function downloadHerdrCoreBinary(
	url: string,
	isWindows: boolean,
	expectedSha256?: string,
): Promise<{ binaryPath: string; cleanupDir: string }> {
	const response = await fetch(url, { redirect: "follow" });
	if (!response.ok) {
		throw new Error(`Failed to download herdr-core from ${url}: HTTP ${response.status} ${response.statusText}`);
	}

	const bytes = new Uint8Array(await response.arrayBuffer());
	if (bytes.byteLength < MIN_REAL_BINARY_BYTES) {
		throw new Error(`Downloaded herdr-core payload from ${url} is unexpectedly small (${bytes.byteLength} bytes)`);
	}

	if (expectedSha256) {
		const hasher = new Bun.CryptoHasher("sha256");
		hasher.update(bytes);
		const actual = hasher.digest("hex").toLowerCase();
		const normalized = expectedSha256.trim().toLowerCase();
		if (actual !== normalized) {
			throw new Error(`herdr-core SHA-256 mismatch for ${url}: expected ${normalized}, got ${actual}`);
		}
	}

	const workDir = mkdtempSync(join(tmpdir(), "knowns-herdr-core-"));
	const urlPath = new URL(url).pathname.toLowerCase();
	const expectedNames = isWindows ? ["herdr-core.exe", "hc.exe"] : ["herdr-core", "hc"];

	try {
		if (urlPath.endsWith(".tar.gz") || urlPath.endsWith(".tgz")) {
			const archivePath = join(workDir, "herdr-core.tar.gz");
			writeFileSync(archivePath, bytes);
			const extractDir = join(workDir, "extracted");
			mkdirSync(extractDir, { recursive: true });
			runStep(["tar", "-xzf", archivePath, "-C", extractDir], workDir);
			const found = findBinaryRecursive(extractDir, expectedNames);
			if (!found) {
				throw new Error(`Archive from ${url} did not contain ${expectedNames.join(" or ")}`);
			}
			return { binaryPath: found, cleanupDir: workDir };
		}

		if (urlPath.endsWith(".zip")) {
			const archivePath = join(workDir, "herdr-core.zip");
			writeFileSync(archivePath, bytes);
			const extractDir = join(workDir, "extracted");
			mkdirSync(extractDir, { recursive: true });
			if (process.platform === "win32") {
				runStep(
					[
						"powershell",
						"-NoProfile",
						"-Command",
						`Expand-Archive -Path '${archivePath}' -DestinationPath '${extractDir}' -Force`,
					],
					workDir,
				);
			} else {
				runStep(["unzip", "-q", archivePath, "-d", extractDir], workDir);
			}
			const found = findBinaryRecursive(extractDir, expectedNames);
			if (!found) {
				throw new Error(`Archive from ${url} did not contain ${expectedNames.join(" or ")}`);
			}
			return { binaryPath: found, cleanupDir: workDir };
		}

		const rawPath = join(workDir, isWindows ? "herdr-core.exe" : "herdr-core");
		writeFileSync(rawPath, bytes);
		return { binaryPath: rawPath, cleanupDir: workDir };
	} catch (err) {
		rmSync(workDir, { recursive: true, force: true });
		throw err;
	}
}

export interface StageHerdrCoreResult {
	status: "staged" | "stub" | "skipped";
	destPath: string;
	source?: string;
	detectedVersion?: string | null;
}

export async function stageHerdrCoreBinary(
	repoRoot: string,
	target: string,
	mapping: TargetMapping,
	herdrCoreVersion: string,
	env: Record<string, string | undefined> = process.env,
): Promise<StageHerdrCoreResult> {
	const isWindows = mapping.ext === ".exe";
	const destPath = join(
		repoRoot,
		"desktop",
		"src-tauri",
		"binaries",
		`herdr-core-${target}${mapping.ext}`,
	);
	const requireHerdrCore = env.KNOWNS_REQUIRE_HERDR_CORE === "1";

	// 1. Explicit source path override
	const explicitSource = env.KNOWNS_HERDR_CORE_SOURCE?.trim();
	if (explicitSource) {
		const resolvedSource = resolve(explicitSource);
		if (!isRealBinaryFile(resolvedSource)) {
			throw new Error(`KNOWNS_HERDR_CORE_SOURCE does not point to a valid binary: ${resolvedSource}`);
		}
		stageFileAtomically(resolvedSource, destPath, isWindows);
		const detectedVersion =
			detectHostTriple() === target ? probeHerdrCoreVersion(destPath) : null;
		const sizeMb = (statSync(destPath).size / (1024 * 1024)).toFixed(1);
		console.log(
			`✓ Prepared herdr-core sidecar from KNOWNS_HERDR_CORE_SOURCE: ${destPath} (${sizeMb} MB${detectedVersion ? `, v${detectedVersion}` : ""})`,
		);
		return { status: "staged", destPath, source: resolvedSource, detectedVersion };
	}

	// 2. Local host binary reuse when target triple matches host
	const hostTriple = detectHostTriple();
	if (hostTriple === target) {
		const localCandidate =
			(process.platform === "darwin" ? findLocalMacOsHerdrCore() : null) ??
			findLocalPathHerdrCore();
		if (localCandidate) {
			const detectedVersion = probeHerdrCoreVersion(localCandidate);
			if (detectedVersion && detectedVersion !== herdrCoreVersion) {
				console.warn(
					`⚠ Local herdr-core at ${localCandidate} reports v${detectedVersion} (pinned v${herdrCoreVersion}); staging anyway.`,
				);
			}
			stageFileAtomically(localCandidate, destPath, isWindows);
			const sizeMb = (statSync(destPath).size / (1024 * 1024)).toFixed(1);
			console.log(
				`✓ Prepared herdr-core sidecar from local install: ${destPath} (${sizeMb} MB, v${detectedVersion ?? herdrCoreVersion})`,
			);
			return { status: "staged", destPath, source: localCandidate, detectedVersion };
		}
	}

	// 3. Optional pinned download URL
	const downloadUrl = env.KNOWNS_HERDR_CORE_URL?.trim();
	if (downloadUrl) {
		console.log(`==> Downloading herdr-core v${herdrCoreVersion} from ${downloadUrl}...`);
		const { binaryPath, cleanupDir } = await downloadHerdrCoreBinary(
			downloadUrl,
			isWindows,
			env.KNOWNS_HERDR_CORE_SHA256,
		);
		try {
			stageFileAtomically(binaryPath, destPath, isWindows);
		} finally {
			rmSync(cleanupDir, { recursive: true, force: true });
		}
		const detectedVersion =
			hostTriple === target ? probeHerdrCoreVersion(destPath) : null;
		const sizeMb = (statSync(destPath).size / (1024 * 1024)).toFixed(1);
		console.log(
			`✓ Prepared herdr-core sidecar from URL: ${destPath} (${sizeMb} MB${detectedVersion ? `, v${detectedVersion}` : ""})`,
		);
		return { status: "staged", destPath, source: downloadUrl, detectedVersion };
	}

	// 4. Unavailable fallback
	if (requireHerdrCore) {
		throw new Error(
			`herdr-core v${herdrCoreVersion} binary not available for ${target} and KNOWNS_REQUIRE_HERDR_CORE=1. Set KNOWNS_HERDR_CORE_SOURCE or KNOWNS_HERDR_CORE_URL.`,
		);
	}

	if (isRealBinaryFile(destPath)) {
		const sizeMb = (statSync(destPath).size / (1024 * 1024)).toFixed(1);
		console.log(`✓ Reusing already-staged herdr-core sidecar: ${destPath} (${sizeMb} MB)`);
		return { status: "staged", destPath, source: destPath };
	}

	console.warn(
		`⚠ herdr-core v${herdrCoreVersion} binary unavailable for ${target} (set KNOWNS_HERDR_CORE_SOURCE or KNOWNS_HERDR_CORE_URL to bundle it). Writing placeholder stub so build succeeds.`,
	);
	writeHerdrCoreStub(destPath, isWindows);
	return { status: "stub", destPath };
}

function buildThirdPartyNoticesContent(herdrCoreVersion: string): string {
	return `Knowns Desktop — Third-Party Software Notices
==============================================

Knowns Desktop bundles and distributes third-party software components under
their respective open-source licenses. Required license texts and attribution
notices are included below.

--------------------------------------------------------------------------------
1. herdr-core (hc) v${herdrCoreVersion} — Apache License, Version 2.0
--------------------------------------------------------------------------------

\`herdr-core\` (\`hc\`) is licensed under the Apache License, Version 2.0.
For the complete verbatim notice list of all embedded dependencies compiled into
\`herdr-core\`, run \`herdr-core --licenses\`.

                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by the Licensor or its
      representatives for the purpose of discussing and improving the Work,
      but excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated into the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright notices, patent notices,
          trademark notices, and attribution notices from the Source form
          of the Work, excluding those notices that do not pertain to any
          part of the Work; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Work, in at least one of the following
          places: within a NOTICE text file distributed as part of the
          Derivative Works; within the Source form or documentation, if
          provided along with the Derivative Works; or, within a display
          generated by the Derivative Works, if and wherever such
          third-party notices are normally displayed. The contents of the
          NOTICE file are for informational purposes only and do not modify
          the License. You may add Your own attribution notices within
          Derivative Works that You distribute, alongside or as an addendum
          to the NOTICE text file from the Work, provided that such
          additional attribution notices cannot be construed as modifying
          the License.

      You may add Your own copyright notice to Your Derivative Works and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your Derivative Works,
      or for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the License conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be intentionally submitted under the
      terms and conditions of this License, without any additional terms or
      conditions. Notwithstanding the above, nothing herein shall supersede
      or modify the terms of any separate licensing agreement you may have
      executed with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the Work.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your use of the Work.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and labor to accept, support, warranty, or indemnity obligations
      and/or other liability obligations and/or rights consistent with
      this License. However, in accepting such obligations, You may act
      only on Your own behalf and on Your own responsibility, and not
      on behalf of any other Contributor, and only if You agree to
      indemnify, defend, and hold each Contributor harmless for any
      liability incurred by, or claims asserted against, such Contributor
      by reason of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

--------------------------------------------------------------------------------
2. Components Embedded in herdr-core (from \`herdr-core --licenses\`)
--------------------------------------------------------------------------------

==== Ghostty's libghostty-vt (MIT)

MIT License

Copyright (c) 2024 Mitchell Hashimoto, Ghostty contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

==== simdutf, in libghostty-vt (MIT, or Apache-2.0)

Copyright 2021 The simdutf authors

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

==== Highway, in libghostty-vt (BSD-3-Clause, or Apache-2.0)

Copyright (c) The Highway Project Authors. All rights reserved.

Redistribution and use in source and binary forms, with or without modification,
are permitted provided that the following conditions are met:

1.  Redistributions of source code must retain the above copyright notice, this
    list of conditions and the following disclaimer.

2.  Redistributions in binary form must reproduce the above copyright notice,
    this list of conditions and the following disclaimer in the documentation
    and/or other materials provided with the distribution.

3.  Neither the name of the copyright holder nor the names of its
    contributors may be used to endorse or promote products derived from
    this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO THE
IMPLIED WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

==== Wuffs, in libghostty-vt (MIT, or Apache-2.0)

Copyright 2023 The Wuffs Authors

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

==== Zig's compiler_rt (MIT)

The MIT License (Expat)

Copyright (c) Zig contributors

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

==== uucode (MIT), 9d55524551411b493cca41ca06363625d90aff1e

MIT License

Copyright (c) 2026 Jacob Sandlund

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;
}

export function ensureThirdPartyNotices(repoRoot: string, herdrCoreVersion: string): string {
	const noticesPath = join(
		repoRoot,
		"desktop",
		"src-tauri",
		"resources",
		"THIRD_PARTY_NOTICES.txt",
	);
	const requiredMarkers = [
		"Apache License",
		"Version 2.0",
		`herdr-core (hc) v${herdrCoreVersion}`,
		"libghostty-vt",
		"simdutf",
		"Highway",
	];
	if (existsSync(noticesPath)) {
		const existing = readFileSync(noticesPath, "utf8");
		if (requiredMarkers.every((marker) => existing.includes(marker))) {
			return noticesPath;
		}
	}

	mkdirSync(dirname(noticesPath), { recursive: true });
	const tmpPath = `${noticesPath}.${process.pid}.tmp`;
	try {
		writeFileSync(tmpPath, buildThirdPartyNoticesContent(herdrCoreVersion), "utf8");
		renameSync(tmpPath, noticesPath);
	} catch (err) {
		rmSync(tmpPath, { force: true });
		throw err;
	}
	return noticesPath;
}

function parseArgs(argv: string[]): {
	target: string;
	skipUi: boolean;
	skipInstall: boolean;
	herdrCoreOnly: boolean;
	version?: string;
	herdrCoreVersion?: string;
} {
	let target = process.env.DESKTOP_TARGET?.trim() || "";
	let skipUi = false;
	let skipInstall = false;
	let herdrCoreOnly = false;
	let version: string | undefined;
	let herdrCoreVersion: string | undefined;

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
		} else if (arg === "--herdr-core-version" && argv[i + 1]) {
			herdrCoreVersion = argv[++i];
		} else if (arg?.startsWith("--herdr-core-version=")) {
			herdrCoreVersion = arg.slice("--herdr-core-version=".length);
		} else if (arg === "--skip-ui") {
			skipUi = true;
		} else if (arg === "--skip-install") {
			skipInstall = true;
		} else if (arg === "--herdr-core-only") {
			herdrCoreOnly = true;
		} else if (arg === "--help" || arg === "-h") {
			console.log(
				[
					"Usage: bun scripts/prepare-desktop-sidecar.ts [options]",
					"",
					"Options:",
					"  --target <rust-triple>         Target triple (default: host triple)",
					`                                 Supported: ${Object.keys(TAURI_TARGET_MAP).join(", ")}`,
					"  --version <semver>             Override KNOWNS_VERSION / APP_VERSION",
					`  --herdr-core-version <semver>  Override pinned herdr-core version (default: ${HERDR_CORE_VERSION})`,
					"  --skip-ui                      Skip rebuilding ui/ before compiling cli/",
					"  --skip-install                 Skip running bun install in ui/ and cli/",
					"  --herdr-core-only              Only stage herdr-core sidecar and THIRD_PARTY_NOTICES.txt",
					"",
					"Environment:",
					"  KNOWNS_HERDR_CORE_VERSION      Override pinned herdr-core version",
					"  KNOWNS_HERDR_CORE_SOURCE       Explicit local path to herdr-core binary",
					"  KNOWNS_HERDR_CORE_URL          Optional download URL (binary, .tar.gz, or .zip)",
					"  KNOWNS_HERDR_CORE_SHA256       Optional SHA-256 checksum for KNOWNS_HERDR_CORE_URL",
					"  KNOWNS_REQUIRE_HERDR_CORE=1    Fail if real herdr-core binary cannot be staged",
				].join("\n"),
			);
			process.exit(0);
		}
	}

	if (!target) {
		target = detectHostTriple();
	}

	return { target, skipUi, skipInstall, herdrCoreOnly, version, herdrCoreVersion };
}

async function main(): Promise<void> {
	const repoRoot = resolve(import.meta.dir, "..");
	const {
		target,
		skipUi,
		skipInstall,
		herdrCoreOnly,
		version,
		herdrCoreVersion: herdrCoreVersionArg,
	} = parseArgs(process.argv.slice(2));
	const mapping = TAURI_TARGET_MAP[target];
	if (!mapping) {
		console.error(
			`Unsupported Tauri target triple "${target}". Supported: ${Object.keys(TAURI_TARGET_MAP).join(", ")}`,
		);
		process.exit(1);
	}

	const pinnedHerdrVersion = resolveHerdrCoreVersion(process.env, herdrCoreVersionArg);

	if (!herdrCoreOnly) {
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
		stageFileAtomically(builtBinary, destPath, mapping.ext === ".exe");

		const sizeMb = (statSync(destPath).size / (1024 * 1024)).toFixed(1);
		console.log(`✓ Prepared Tauri sidecar: ${destPath} (${sizeMb} MB)`);
	}

	console.log(`==> Preparing herdr-core sidecar (v${pinnedHerdrVersion}, ${target})...`);
	await stageHerdrCoreBinary(repoRoot, target, mapping, pinnedHerdrVersion);

	const noticesPath = ensureThirdPartyNotices(repoRoot, pinnedHerdrVersion);
	console.log(`✓ Ensured third-party notices: ${noticesPath}`);
}

if (import.meta.main) {
	main().catch((err) => {
		console.error(err instanceof Error ? err.message : String(err));
		process.exit(1);
	});
}
