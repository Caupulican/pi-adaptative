/**
 * Capability proof obligation compiler.
 *
 * A proof obligation is only a proof when a runner can execute it. Synthesized capability specs
 * therefore declare real commands against the real artifact path, never placeholder test names:
 * an identifier like `test_cap_x_isolated` can only ever be asserted, which is what
 * EXECUTION_FAIL_CLOSED.md forbids.
 *
 * The script body is carried as base64 so it needs no quoting under `/bin/sh` or `cmd.exe`: the
 * base64 alphabet contains no character either shell treats specially. The runtime prefix (executable
 * and any environment it needs) is rendered for the shell the proof runner uses on this host.
 */

import { join } from "node:path";
import { getJavaScriptRuntime } from "../process-matrix/javascript-runtime.ts";
import type { CapabilityKind, CapabilitySpecProof } from "./types.ts";

/** The host publishes the verified bytes at the same target that the capability proofs inspect. */
export function capabilityArtifactPath(artifactRoot: string, capabilityId: string): string {
	if (!capabilityId || /[\\/\0:]/.test(capabilityId)) throw new Error("Invalid capability artifact name");
	return join(artifactRoot, `${capabilityId}.mjs`);
}

/**
 * One JavaScript-runtime `-e` invocation carrying `source` verbatim, for the host shell the proof
 * runner spawns (`cmd.exe /d /s /c` on Windows, `/bin/sh -c` elsewhere). Proofs run within the
 * synthesis that compiled them, so the running generation's runtime is the right one.
 */
export function compileNodeProofCommand(source: string): string {
	const encoded = Buffer.from(source, "utf-8").toString("base64");
	const runtime = getJavaScriptRuntime();
	const environment = Object.entries(runtime.environment)
		.map(([name, value]) => (process.platform === "win32" ? `set "${name}=${value}" && ` : `${name}=${value} `))
		.join("");
	return `${environment}"${runtime.executable}" -e "eval(Buffer.from('${encoded}','base64').toString('utf8'))"`;
}

function artifactBytesProofSource(artifactPath: string): string {
	return [
		"const { statSync } = require('node:fs');",
		`const target = ${JSON.stringify(artifactPath)};`,
		"let stats;",
		"try { stats = statSync(target); } catch (error) {",
		"  console.error('capability artifact is not readable: ' + (error && error.message));",
		"  process.exit(1);",
		"}",
		"if (!stats.isFile() || stats.size === 0) {",
		"  console.error('capability artifact is missing or empty');",
		"  process.exit(1);",
		"}",
	].join("\n");
}

/** Load, inspect or invoke the same published module for the requested proof. */
export function artifactLoadProofSource(artifactPath: string, mode: "load" | "callable" | "invoke"): string {
	return [
		"const { pathToFileURL } = require('node:url');",
		`const href = pathToFileURL(${JSON.stringify(artifactPath)}).href;`,
		"import(href).then(async (loaded) => {",
		...(mode === "load"
			? []
			: [
					"  const entry = loaded.default ?? loaded.run;",
					"  if (typeof entry !== 'function') throw new Error('capability entry point is not callable');",
				]),
		...(mode === "invoke" ? ["  await entry({});"] : []),
		"}).catch((error) => {",
		`  console.error('capability ${mode} failed: ' + (error && error.message));`,
		"  process.exit(1);",
		"});",
	].join("\n");
}

/**
 * Compiles the executable proof obligations for a capability.
 *
 * - deterministic proof: the artifact exists, is non-empty, and evaluates as a module.
 * - task-specific proof: the artifact exposes the callable entry point the activation contract
 *   depends on, so activation cannot succeed against an artifact that cannot be invoked.
 *
 * Kinds without a host-loadable module artifact (runtime patches, compositions) still prove the
 * artifact bytes exist and are readable; that check runs, it is not asserted.
 */
export function compileCapabilityProofObligations(kind: CapabilityKind, artifactPath: string): CapabilitySpecProof {
	const bytesProof = compileNodeProofCommand(artifactBytesProofSource(artifactPath));

	if (kind === "runtime_patch" || kind === "composition") {
		return {
			deterministic_tests: [bytesProof],
			task_specific_test: bytesProof,
		};
	}

	return {
		deterministic_tests: [bytesProof, compileNodeProofCommand(artifactLoadProofSource(artifactPath, "load"))],
		task_specific_test: compileNodeProofCommand(artifactLoadProofSource(artifactPath, "callable")),
	};
}
