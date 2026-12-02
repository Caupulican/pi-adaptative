/** Shell builtin and verification command rules used by the read-only policy walk. */
import type { ShellCommandDialect } from "../tools/shell-command-parser.ts";

const SAFE_SET_LONG_OPTIONS = new Set(["errexit", "nounset", "pipefail"]);

/** POSIX shell error-handling options only. Bare `set` and `set -o` print shell state. */
function safeShellSet(args: readonly string[]): boolean {
	if (args.length === 0) return false;
	for (let index = 0; index < args.length; index++) {
		const flags = args[index]!;
		if (/^-[eu]+$/u.test(flags)) continue;
		if (!/^-[eu]*o$/u.test(flags) || !SAFE_SET_LONG_OPTIONS.has(args[++index] ?? "")) return false;
	}
	return true;
}

/**
 * A type check a requirement check may run: `tsc --noEmit` emits nothing but may write its own incremental build
 * cache, as a test run writes its runner's caches. Options that create files, build projects or never finish are not.
 */
const TSC_CHECK_EFFECT_RE = /^(?:--init|--build|-b|--watch|-w|--generateTrace|--tsBuildInfoFile)(?:=|$)/u;

/** Undefined leaves the command to the general rules. Null admits this specialized command. */
export function limitedShellCommand(
	name: string,
	args: readonly string[],
	context: { dialect: ShellCommandDialect; admitVerificationChecks?: boolean; admitTestRuns: boolean },
): string | null | undefined {
	if (name === "set")
		return context.dialect === "posix" && args[0] === "set" && safeShellSet(args.slice(1))
			? null
			: "set may only enable errexit, nounset or pipefail";
	if (context.admitVerificationChecks && (name === "tsc" || name === "biome")) {
		const expected = name === "tsc" ? "--noEmit" : "check";
		return args.length === 2 && args[0] === name && args[1] === expected
			? null
			: `${name} has unverified options for local evidence collection`;
	}
	if (name === "tsc" && context.admitTestRuns) {
		const option = args.find((arg) => TSC_CHECK_EFFECT_RE.test(arg));
		if (option) return `tsc ${option} writes files or never finishes`;
		return args.includes("--noEmit") ? null : "tsc without --noEmit writes compiled files";
	}
	return undefined;
}
