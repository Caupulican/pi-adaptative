import {
	isChangeDirectoryInvocation,
	parseShellCommandSequence,
	parseShellInvocationPrefixes,
	type ShellCommandSequence,
	tokenizeShellCommand,
} from "../../kernel/tool-contracts/shell-command-parser.ts";
import {
	assertExecutionAbsolutePath,
	type ExecutionPathFlavor,
	executionPathApi,
	pathContains,
	resolveExecutionPath,
} from "../../kernel/utils/paths.ts";
import { sha256Base64Url } from "../../kernel/utils/sha256.ts";
import type { VerificationRunner } from "./test-verification-output.ts";

const DIRECT_TEST_RUNNERS = new Set([
	"ava",
	"bats",
	"jest",
	"mocha",
	"node-tap",
	"playwright",
	"pytest",
	"tap",
	"vitest",
]);

const EXECUTABLE_EXTENSIONS_RE = /\.(?:bat|cmd|exe)$/iu;
const TEST_SCRIPT_EXTENSIONS_RE = /\.(?:bat|cjs|cmd|js|mjs|ps1|py|sh|ts)$/iu;
const TEST_NAME_SEGMENT_RE = /(?:^|[.\-_:])(?:tests?|coverage|verify|verification)(?:[.\-_:]|$)/iu;
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/u;

function executableName(token: string): string {
	return (token.replace(/\\/gu, "/").split("/").at(-1) ?? token).toLowerCase();
}

function executableStem(token: string): string {
	return executableName(token).replace(EXECUTABLE_EXTENSIONS_RE, "");
}

function isNamedTestScript(token: string): boolean {
	const name = executableName(token);
	if (!TEST_SCRIPT_EXTENSIONS_RE.test(name)) return false;
	return TEST_NAME_SEGMENT_RE.test(name.replace(TEST_SCRIPT_EXTENSIONS_RE, ""));
}

function firstNonOption(tokens: string[], start: number): string | undefined {
	for (let index = start; index < tokens.length; index++) {
		if (!tokens[index].startsWith("-")) return tokens[index];
	}
	return undefined;
}

function isRunnerToken(token: string | undefined): boolean {
	if (!token) return false;
	const stem = executableStem(token);
	return DIRECT_TEST_RUNNERS.has(stem) || /(?:^|[\\/])node_modules[\\/].*(?:vitest|jest|mocha)/iu.test(token);
}

function isTestScriptName(token: string | undefined): boolean {
	if (!token) return false;
	return TEST_NAME_SEGMENT_RE.test(token.toLowerCase());
}

function verificationArguments(invocation: string[]): string[] {
	const parsed = parseShellInvocationPrefixes(invocation);
	// Queries and env options can avoid execution or change cwd/argv. Keep those opaque.
	if (
		parsed.nonExecutingQuery ||
		parsed.prefixes.some((arg) => arg !== parsed.envExecutable && !ENV_ASSIGNMENT_RE.test(arg))
	)
		return [];
	return parsed.args;
}

/** Test recognition also selects the evidence parser. Opaque wrappers retain command evidence. */
function testRunner(args: string[]): VerificationRunner | undefined {
	if (args.length === 0) return undefined;
	const executable = executableStem(args[0]);
	if (executable === "test" || executable === "[") return undefined;
	if (isNamedTestScript(args[0])) return "command";
	if (DIRECT_TEST_RUNNERS.has(executable)) return executable === "vitest" ? "vitest" : "command";

	if (executable === "node") {
		if (args.slice(1).some((token) => token === "--test" || token.startsWith("--test="))) return "node-test";
		const script = firstNonOption(args, 1) ?? "";
		if (!isRunnerToken(script) && !isNamedTestScript(script)) return undefined;
		return /(?:^|[\\/])node_modules[\\/]vitest[\\/]/u.test(script) ? "vitest" : "command";
	}
	if (executable === "python" || executable === "python3" || executable === "py") {
		const moduleIndex = args.indexOf("-m");
		if (moduleIndex !== -1 && isRunnerToken(args[moduleIndex + 1])) return "command";
		return isNamedTestScript(firstNonOption(args, 1) ?? "") ? "command" : undefined;
	}
	if (executable === "npx" || executable === "pnpx" || executable === "bunx") {
		const runner = firstNonOption(args, 1);
		if (!isRunnerToken(runner)) return undefined;
		return executableStem(runner ?? "") === "vitest" ? "vitest" : "command";
	}
	const action = args[1]?.toLowerCase();
	const npm = executable === "npm";
	if (npm || executable === "pnpm" || executable === "yarn" || executable === "bun") {
		if (action === "test" || (npm && (action === "t" || action === "tst"))) return "command";
		if (action === "run" || (npm && action === "run-script"))
			return isTestScriptName(args[2]) ? "command" : undefined;
		const indirect = action === "exec" || (!npm && action === "dlx");
		if (npm && !indirect) return undefined;
		const runner = indirect ? firstNonOption(args, 2) : args[1];
		if (!isRunnerToken(indirect ? runner : action)) return undefined;
		// Recognize wrapper actions case-insensitively but grant Vitest evidence only to the literal command.
		return runner === "vitest" && (!indirect || args[1] === action) ? "vitest" : "command";
	}
	if (executable === "uv" || executable === "poetry" || executable === "pipenv") {
		return action === "run" && isRunnerToken(firstNonOption(args, 2)) ? "command" : undefined;
	}
	if (executable === "make" || executable === "just") return isTestScriptName(args[1]) ? "command" : undefined;
	if (executable === "deno" || executable === "cargo" || executable === "go" || executable === "dotnet") {
		return action === "test" || (executable === "dotnet" && action === "vstest") ? "command" : undefined;
	}
	if (executable === "mvn" || executable === "mvnw" || executable === "gradle" || executable === "gradlew") {
		return args.slice(1).some((token) => token.toLowerCase() === "test") ? "command" : undefined;
	}
	return undefined;
}

/** Static verification has command-exit evidence; it never certifies executed tests. */
function isStaticVerification(args: string[]): boolean {
	// Information, configuration generation and dry-run modes supply no compile/lint/build evidence.
	if (
		args
			.slice(1)
			.some((arg) =>
				/^(?:--(?:help|version|showConfig|print-config|inspect-config|dry-run|init|listFilesOnly|clean)(?:=|$)|-[hHvV]$)/u.test(
					arg,
				),
			)
	)
		return false;
	const executable = executableStem(args[0] ?? "");
	if (executable === "tsc" || executable === "tsrs" || executable === "eslint") return true;
	if (executable === "biome") return args[1] === "check" || args[1] === "lint";
	if (executable === "ruff") return args[1] === "check";
	if (executable === "cargo") return args[1] === "check" || args[1] === "build" || args[1] === "clippy";
	if (executable === "go") return args[1] === "build" || args[1] === "vet";
	if (executable === "dotnet") return args[1] === "build";
	const isCheckScript = (name: string | undefined) =>
		name !== undefined && /^(?:check|typecheck|lint|build)(?::[a-z0-9_-]+)*$/iu.test(name);
	if (executable === "npm") return (args[1] === "run" || args[1] === "run-script") && isCheckScript(args[2]);
	if (executable === "pnpm" || executable === "yarn" || executable === "bun") {
		return isCheckScript(args[1] === "run" ? args[2] : args[1]);
	}
	if (executable === "node") {
		const script = executableName(firstNonOption(args, 1) ?? "");
		return (
			script === "run-tsc.mjs" ||
			/^check-[a-z0-9-]+\.mjs$/u.test(script) ||
			((script === "architecture-map.mjs" || script === "vocabulary-map.mjs") &&
				args[2] === "--check" &&
				args.length === 3)
		);
	}
	return false;
}

function commandArguments(command: string): string[] | undefined {
	const tokens = tokenizeShellCommand(command);
	if (!tokens || tokens.some((token) => token.kind === "operator" || token.kind === "pipe")) return undefined;

	const args: string[] = [];
	for (const token of tokens) {
		if (token.kind === "redirect") break;
		if (token.kind === "arg") args.push(token.value);
	}

	return args;
}

/** Conservatively identifies commands whose stdout is owned by a test runner. */
export function isProjectableTestCommand(command: string): boolean {
	const args = commandArguments(command);
	return args !== undefined && testRunner(verificationArguments(args)) !== undefined;
}

export interface ShellVerificationCommand {
	kind: "test";
	/** Every stage has an explicit evidence strategy; opaque commands remain distinct from witnessed tests. */
	runners: VerificationRunner[];
	/** Stable, bounded identity of the verification argv, stages, and execution location. */
	id: string;
	/** Equivalent literal stages within a host-specified workspace; only setup failures may use it. */
	repairGroup?: string;
	/** Expected execution directory when the command can be canonicalized without shell evaluation. */
	cwd?: string;
	/** The verification as a person would read it (stages joined by their connectors), bounded. */
	display: string;
}

const MAX_DISPLAY_LENGTH = 200;

function displayCommand(sequence: ShellCommandSequence): string {
	const parts: string[] = [];
	sequence.invocations.forEach((invocation, index) => {
		if (index > 0) parts.push(sequence.connectors[index - 1] ?? "&&");
		parts.push(invocation.join(" "));
	});
	const text = parts.join(" ").replace(/\s+/g, " ").trim();
	return text.length <= MAX_DISPLAY_LENGTH ? text : `${text.slice(0, MAX_DISPLAY_LENGTH - 1)}…`;
}

function isPipefailSetup(args: string[]): boolean {
	return args.length === 3 && args[0] === "set" && args[1] === "-o" && args[2] === "pipefail";
}

function isTeeInvocation(args: string[]): boolean {
	return executableStem(args[0] ?? "") === "tee";
}

function isWhitespaceCheck(args: string[]): boolean {
	if (executableStem(args[0] ?? "") !== "git" || args[1] !== "diff") return false;
	const operands = args.slice(2);
	if (!operands.includes("--check")) return false;
	return operands.every(
		(arg) =>
			arg === "--check" ||
			arg === "--cached" ||
			/^(?:HEAD(?:[~^][0-9]*)?|[a-f0-9]{7,64})(?:\.\.(?:HEAD(?:[~^][0-9]*)?|[a-f0-9]{7,64}))?$/u.test(arg),
	);
}

function verificationRunners(sequence: ShellCommandSequence, staticOnly = false): VerificationRunner[] | undefined {
	let index = 0;
	if (isChangeDirectoryInvocation(sequence.invocations[index] ?? [])) {
		if (sequence.connectors[index] !== "&&") return undefined;
		index++;
	}

	let hasPipefail = false;
	if (isPipefailSetup(sequence.invocations[index] ?? [])) {
		const connector = sequence.connectors[index];
		if (connector !== ";" && connector !== "&&") return undefined;
		hasPipefail = true;
		index++;
	}

	// A supplemental whitespace check can share a run but cannot certify a static suite on its own.
	const runners: VerificationRunner[] = [];
	for (; ; index++) {
		const args = verificationArguments(sequence.invocations[index] ?? []);
		const runner = testRunner(args);
		if (runner) {
			if (staticOnly) return undefined;
			runners.push(runner);
		} else if (isStaticVerification(args)) runners.push("command");
		else if (!isWhitespaceCheck(args)) return undefined;
		const connector = sequence.connectors[index];
		if (connector === undefined) break;
		if (connector === "&&") continue;
		if (connector === "|" && hasPipefail && isTeeInvocation(sequence.invocations[index + 1] ?? [])) {
			const teeIndex = index + 1;
			const afterTee = sequence.connectors[teeIndex];
			if (afterTee === undefined) break;
			if (afterTee !== "&&") return undefined;
			index = teeIndex;
			continue;
		}
		return undefined;
	}
	return runners.length ? runners : undefined;
}

/**
 * Recognizes only shell shapes whose outcome proves every identified verification stage passed.
 * Arbitrary compounds remain opaque; an explicit pipefail test-to-tee pipeline is the sole output
 * pipeline admitted because its exit status remains the test's status before a following && stage.
 */
export function classifyShellVerificationCommand(
	command: string,
	context: { cwd: string; workspaceRoot?: string; flavor: ExecutionPathFlavor; staticOnly?: boolean },
): ShellVerificationCommand | undefined {
	const sequence = parseShellCommandSequence(command);
	if (!sequence) return undefined;
	const runners = verificationRunners(sequence, context.staticOnly);
	if (!runners) return undefined;
	const { cwd: initialCwd, workspaceRoot, flavor } = context;
	try {
		assertExecutionAbsolutePath(initialCwd, flavor);
		if (workspaceRoot !== undefined) assertExecutionAbsolutePath(workspaceRoot, flavor);
	} catch {
		return undefined;
	}
	// The parser does not evaluate expansions or every shell escape. Preserve exact source for
	// those shapes rather than allowing a quote/escape change to certify a different operation.
	let identity: unknown = { version: 2, cwd: initialCwd, source: command };
	let executionCwd: string | undefined;
	let repairGroup: string | undefined;
	const paths = executionPathApi(flavor);
	const leadingCd = isChangeDirectoryInvocation(sequence.invocations[0]) ? sequence.invocations[0][1] : undefined;
	if (
		paths.isAbsolute(initialCwd) &&
		!/[\\$`~{}()*?[\]#!]/u.test(command) &&
		!/[^\S \t\r\n]/u.test(command) &&
		(leadingCd === undefined ||
			(!leadingCd.startsWith("-") &&
				!leadingCd.startsWith("//") &&
				!(flavor === "win32" && /^[A-Za-z]:(?![\\/])/u.test(leadingCd))))
	) {
		executionCwd = leadingCd === undefined ? initialCwd : resolveExecutionPath(leadingCd, initialCwd, flavor);
		const stages = {
			invocations: leadingCd === undefined ? sequence.invocations : sequence.invocations.slice(1),
			connectors: leadingCd === undefined ? sequence.connectors : sequence.connectors.slice(1),
		};
		identity = {
			version: 2,
			cwd: executionCwd,
			...stages,
		};
		if (workspaceRoot !== undefined && paths.isAbsolute(workspaceRoot)) {
			if (pathContains(workspaceRoot, executionCwd, paths)) {
				// Environment values select package/configuration identity. Workspace containment
				// cannot prove equivalent package roots, so preserve every assignment.
				const repairInvocations = stages.invocations.map((invocation) => {
					const { args, prefixes, envExecutable } = parseShellInvocationPrefixes(invocation);
					const retained = prefixes.filter((prefix) => prefix !== envExecutable);
					return [...retained, ...args];
				});
				repairGroup = `shell-repair-${sha256Base64Url(
					JSON.stringify({
						version: 1,
						workspace: paths.normalize(workspaceRoot),
						...stages,
						invocations: repairInvocations,
					}),
				)}`;
			}
		}
	}
	return {
		kind: "test",
		runners,
		cwd: executionCwd,
		...(repairGroup !== undefined ? { repairGroup } : {}),
		id: `shell-test-${sha256Base64Url(JSON.stringify(identity))}`,
		display: displayCommand(sequence),
	};
}
