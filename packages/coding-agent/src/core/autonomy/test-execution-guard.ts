/**
 * Deterministic local-test-on-demand execution guard: refuses test runners and named local trials invoked by the root
 * agent or delegated workers unless the owner explicitly requested tests for this task.
 * Allows static checks, linters, typecheckers, and builds cleanly.
 */

import { readFileSync, statSync } from "node:fs";
import nodePath from "node:path";
import type { BeforeToolCallResult } from "../../kernel/index.ts";
import { physicalPathSync, usesWindowsPath } from "../../kernel/path-scope.ts";
import { argvExecutions, isWindowsPowerShellInvocation } from "../../kernel/tool-contracts/read-only-shell-policy.ts";
import { normalizeOwnerRule, type OwnerRulePolicy } from "../project-rules/durable-owner-rules.ts";
import { commandBasename, extractToolShellArgvs } from "./edge-policy.ts";
import type { LocalTestPermission, LocalTestScope, WorkerTestCaller } from "./local-test-permission.ts";

export interface TestCommandClassification {
	readonly matched: true;
	readonly runner: string;
	readonly command: string;
}

const DIRECT_TEST_RUNNERS = new Set([
	"vitest",
	"jest",
	"mocha",
	"ava",
	"tap",
	"pytest",
	"py.test",
	"unittest",
	"tox",
	"nox",
	"rspec",
	"phpunit",
	"ctest",
	"bats",
]);
const WRAPPED_EXEC_RUNNERS = new Set(["npx", "pnpx", "bunx"]);
const NODE_PKG_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const SAFE_SCRIPT_PREFIXES = ["check:static", "check", "build", "lint", "typecheck", "format"];
const LOCAL_TRIAL_NAME =
	/(?:^|[./:_-])(?:tests?|e2e|vitest|jest|playwright|cypress|pytest|probes?|bench(?:mark)?s?|stress|soak|fuzz)(?:$|[./:_-])/i;
const TEST_DIR_SEGMENT = /(?:^|\/)(?:__tests__|tests?|e2e)\//i;
function matchesTrialScriptPath(scriptPath: string): boolean {
	const normalized = scriptPath.replace(/\\/g, "/");
	return LOCAL_TRIAL_NAME.test(commandBasename(normalized)) || TEST_DIR_SEGMENT.test(normalized);
}
const MAX_SCANNED_PACKAGE_SCRIPTS = 64;
const MAX_PACKAGE_MANIFEST_BYTES = 1024 * 1024;

function isTestScriptName(scriptName: string): boolean {
	const lower = scriptName.toLowerCase();
	if (lower === "t" || lower === "test" || lower.startsWith("test:")) return true;
	if (lower.startsWith("check:harness-") || lower.endsWith("-regressions") || lower === "check:history-work") {
		return true;
	}
	if (SAFE_SCRIPT_PREFIXES.includes(lower)) return false;
	return LOCAL_TRIAL_NAME.test(lower);
}

interface TestScan {
	readonly scripts: Map<string, string | undefined>;
	readonly permission?: (cwd: string) => LocalTestScope | undefined;
	/** An exact package test request covers ordinary test commands inside its script tree only. */
	readonly packageRunner?: string;
}

function classifyPackageScript(
	script: string,
	cwd: string | undefined,
	scan: TestScan,
	lifecycle: boolean,
): string | undefined {
	if (!cwd) return;
	const key = `${cwd}\0${lifecycle}\0${scan.packageRunner ?? ""}\0${script}`;
	if (scan.scripts.has(key)) return scan.scripts.get(key);
	if (scan.scripts.size >= MAX_SCANNED_PACKAGE_SCRIPTS) return;
	scan.scripts.set(key, undefined); // Break recursive scripts. Repeated calls retain their actual classification.
	const path = nodePath.join(cwd, "package.json");
	try {
		if (statSync(path).size > MAX_PACKAGE_MANIFEST_BYTES) return undefined;
		const manifest: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!manifest || typeof manifest !== "object" || !("scripts" in manifest)) return undefined;
		const scripts = manifest.scripts;
		if (!scripts || typeof scripts !== "object") return undefined;
		for (const name of lifecycle ? [`pre${script}`, script, `post${script}`] : [script]) {
			const command: unknown = Reflect.get(scripts, name);
			if (typeof command !== "string") continue;
			const nested = classifyShellTestExecution("bash", { command }, cwd, scan);
			if (nested) {
				const denied = `${script} -> ${nested.runner}`;
				scan.scripts.set(key, denied);
				return denied;
			}
		}
	} catch {
		// Unreadable or dynamic scripts supply no evidence that a test runner is invoked.
	}
	return undefined;
}

function classifySingleInvocation(
	argv: readonly string[],
	cwd: string | undefined,
	scan: TestScan,
): string | undefined {
	if (argv.length === 0) return undefined;
	let index = 0;
	while (
		index < argv.length &&
		(commandBasename(argv[index]!) === "env" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[index]!))
	) {
		index++;
	}
	if (index >= argv.length) return undefined;
	const tool = commandBasename(argv[index]!);
	const rest = argv.slice(index + 1);
	const pos = rest.filter((token) => !token.startsWith("-") && token !== "--");

	if (tool === "cargo") {
		const action = pos[0]?.startsWith("+") ? pos[1] : pos[0];
		if (action !== "test" && action !== "t" && action !== "bench" && action !== "nextest") return;
		// After -- the flag belongs to the test executable, not Cargo.
		if (action !== "nextest" && beforeSeparator(rest).includes("--no-run")) return;
		return `cargo ${action}`;
	}
	if (DIRECT_TEST_RUNNERS.has(tool)) return tool;
	const executable = argv[index]!.replace(/\\/g, "/");
	if (
		((/\.exe$/i.test(executable) || executable.includes("/")) && LOCAL_TRIAL_NAME.test(tool)) ||
		/(?:^|\/)target\/(?:[^/]+\/)?(?:debug|release)\/deps\/[^/]+-[a-f0-9]{16}(?:\.exe)?$/i.test(executable) ||
		((executable.includes("/") || /(?:\.exe$|-[a-f0-9]{16}$|^\$\w+$)/i.test(executable)) &&
			rest.some((arg) =>
				/^--(?:test-threads(?:=|$)|nocapture$|show-output$|include-ignored$|ignored$|exact$)/.test(arg),
			))
	)
		return argv[index];
	if (matchesTrialScriptPath(argv[index]!) && /\.(?:[cm]?[jt]s|py|sh|ps1|cmd|bat)$/i.test(argv[index]!)) {
		return argv[index];
	}

	if (WRAPPED_EXEC_RUNNERS.has(tool)) {
		const inner = pos[0]?.toLowerCase();
		if (inner && DIRECT_TEST_RUNNERS.has(commandBasename(inner))) return `${tool} ${inner}`;
		if (inner === "playwright" && pos[1]?.toLowerCase() === "test") return `${tool} playwright test`;
		if (inner === "cypress" && (pos[1]?.toLowerCase() === "run" || pos[1]?.toLowerCase() === "open")) {
			return `${tool} cypress`;
		}
	}

	if (tool === "playwright" && pos[0]?.toLowerCase() === "test") return "playwright test";
	if (tool === "cypress" && (pos[0]?.toLowerCase() === "run" || pos[0]?.toLowerCase() === "open")) return "cypress";

	if (tool === "node" && rest.some((arg) => arg === "--test" || arg.startsWith("--test="))) return "node --test";
	if (["node", "tsx", "ts-node", "python", "python3", "py", "bash", "sh", "pwsh", "powershell"].includes(tool)) {
		const script = pos[0];
		if (script && matchesTrialScriptPath(script) && /\.(?:[cm]?[jt]s|py|sh|ps1|cmd|bat)$/i.test(script)) {
			return `${tool} ${script}`;
		}
	}
	if ((tool === "python" || tool === "python3" || tool === "py") && rest.includes("-m")) {
		const mIdx = rest.indexOf("-m");
		const mod = rest[mIdx + 1]?.toLowerCase();
		if (mod === "pytest" || mod === "unittest" || mod === "nose2") return `${tool} -m ${mod}`;
	}

	if (tool === "go" && pos[0] === "test") {
		const flags = beforeSeparator(rest);
		const testArgs = flags.indexOf("-args");
		if (!flags.slice(0, testArgs === -1 ? flags.length : testArgs).includes("-c")) return "go test";
	}
	if (tool === "dotnet" && pos[0] === "test") return "dotnet test";
	if ((tool === "mvn" || tool === "mvnw" || tool === "gradle" || tool === "gradlew") && pos[0] === "test") {
		return `${tool} test`;
	}
	if (tool === "deno" && pos[0] === "test") return "deno test";

	if (NODE_PKG_MANAGERS.has(tool)) {
		const options = beforeSeparator(rest);
		const operands: string[] = [];
		let selected = false;
		for (let i = 0; i < rest.length; i++) {
			const option = rest[i]!;
			if (!option.startsWith("-")) operands.push(option);
			else if (i >= options.length) continue;
			else if (/^(?:--workspaces|--workspace-root)$/.test(option) || (tool === "pnpm" && option === "-w")) {
				selected = true;
			} else if (/^(?:--workspace|-w|--prefix|--cwd|-C|--dir|--filter|-F)(?:=|$)/.test(option)) {
				selected = true;
				if (!option.includes("=")) i++;
			}
		}
		const sub = operands[0]?.toLowerCase() ?? "";
		const direct = sub === "t" || sub === "test";
		const script = direct ? "test" : sub === "run" || sub === "run-script" ? operands[1] : undefined;
		if (script) {
			const runner = direct ? `${tool} ${sub}` : isTestScriptName(script) ? `${tool} run ${script}` : undefined;
			if (direct && tool === "bun") return runner; // Bun has a built-in test runner.
			// shortcut: workspace-selected scripts are classified by name until their manifest owner can be resolved.
			if (selected) return runner;
			const lifecycle = tool === "npm" && !options.some((arg) => /^--ignore-scripts(?:=true)?$/.test(arg));
			const nested = direct && !scan.packageRunner ? { ...scan, packageRunner: runner } : scan;
			return classifyPackageScript(script, cwd, nested, lifecycle) ?? runner;
		}
		if (sub === "exec" || sub === "x") {
			const nestedIdx = rest.indexOf("--");
			const innerArgv = nestedIdx >= 0 ? rest.slice(nestedIdx + 1) : operands.slice(1);
			return classifySingleInvocation(innerArgv, cwd, scan);
		}
	}
	return undefined;
}

function beforeSeparator(args: readonly string[]): readonly string[] {
	const end = args.indexOf("--");
	return end === -1 ? args : args.slice(0, end);
}

function windowsInvocation(argv: readonly string[]): boolean {
	const executable = argv[0]!;
	if (commandBasename(executable) === "cargo") {
		const args = beforeSeparator(argv);
		const targets = args.flatMap((arg, index) => {
			if (arg === "--target") return [args[index + 1]];
			return arg.startsWith("--target=") ? [arg.slice(9)] : [];
		});
		if (targets.length)
			return targets.every(
				(target) => target && /^[\w]+-(?:pc|uwp|win7)-windows-(?:msvc|gnu|gnullvm)$/i.test(target),
			);
	}
	return process.platform === "win32" || /\.exe$/i.test(executable) || isWindowsPowerShellInvocation(argv);
}

function requestedInvocation(
	scope: LocalTestScope,
	argv: readonly string[],
	runner: string,
	packageRunner?: string,
): boolean {
	// A request for tests does not include benchmark, probe, stress, soak or fuzz trials.
	if (/(?:^|[./\s:_-])(?:bench(?:mark)?s?|probes?|stress|soak|fuzz)(?:$|[./\s:_-])/i.test(runner)) return false;
	if (runner.includes(" -> ") || argv.includes("bench") || argv.includes("--bench")) return false;
	if (scope === "local") return true;
	if (scope === "windows") return windowsInvocation(argv);
	if (scope.runner.includes(" ")) return runner === scope.runner || packageRunner === scope.runner;
	const offset = WRAPPED_EXEC_RUNNERS.has(commandBasename(argv[0]!)) ? 1 : 0;
	if (!argv[offset] || commandBasename(argv[offset]) !== scope.runner) return false;
	const first = offset + (argv[offset + 1] === "run" ? 2 : 1);
	return !scope.target || (argv[first] === scope.target && argv.length === first + 1);
}

function changeDirectory(cwd: string | undefined, path: string | undefined): string | undefined {
	if (!cwd || !path || path === "-" || /[$`~%]/.test(path)) return;
	try {
		if (process.platform !== "win32" && usesWindowsPath(path)) return;
		return physicalPathSync(cwd, path.replace(/\\/g, "/"));
	} catch {
		return undefined;
	}
}

/** Find the first invocation not covered by the task. An allowed runner never clears the rest of a compound call. */
function classifyShellTestExecution(
	toolName: string,
	args: unknown,
	cwd: string | undefined,
	scan: TestScan,
): TestCommandClassification | undefined {
	const record = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
	const name = toolName.toLowerCase();
	const calls = extractToolShellArgvs(name, record);
	if (!calls.length) return;
	let executionCwd = typeof record.cwd === "string" ? changeDirectory(cwd, record.cwd) : cwd;
	const invocations =
		name === "run_process" || name === "run-process"
			? calls.flatMap((argv) => argvExecutions(argv).invocations)
			: calls;
	for (const argv of invocations) {
		if (/^(?:cd|chdir|pushd|popd|set-location)$/i.test(argv[0]!)) {
			executionCwd = changeDirectory(executionCwd, argv.length === 2 ? argv[1] : undefined);
		}
		const runner = classifySingleInvocation(argv, executionCwd, scan);
		if (!runner) continue;
		const scope = executionCwd && scan.permission?.(executionCwd);
		if (scope && requestedInvocation(scope, argv, runner, scan.packageRunner)) continue;
		return { matched: true, runner, command: argv.join(" ") };
	}
	return undefined;
}

/** Determine whether a tool call or its declared package scripts execute local tests or trials. */
export function classifyTestExecutionCommand(
	toolName: string,
	args: unknown,
	cwd?: string,
): TestCommandClassification | undefined {
	return classifyShellTestExecution(toolName, args, cwd, { scripts: new Map() });
}

let cachedAgentsRule: { path: string; mtimeMs: number; size: number; active: boolean } | undefined;

function globalAgentsForbidsUnsolicitedTests(agentDir: string | undefined): boolean {
	if (!agentDir) return false;
	const filePath = nodePath.join(agentDir, "AGENTS.md");
	try {
		const stat = statSync(filePath);
		if (
			cachedAgentsRule &&
			cachedAgentsRule.path === filePath &&
			cachedAgentsRule.mtimeMs === stat.mtimeMs &&
			cachedAgentsRule.size === stat.size
		) {
			return cachedAgentsRule.active;
		}
		const content = readFileSync(filePath, "utf8");
		const policy = normalizeOwnerRule(content);
		const active = policy?.forbid.includes("local_test_execution_without_request") === true;
		cachedAgentsRule = { path: filePath, mtimeMs: stat.mtimeMs, size: stat.size, active };
		return active;
	} catch {
		return false;
	}
}

export function isLocalTestOnDemandActive(input: {
	ownerRules: readonly OwnerRulePolicy[];
	agentDir?: string;
	globalAgentsText?: string;
	setting?: boolean;
}): boolean {
	if (input.setting === true) return true;
	if (input.ownerRules.some((policy) => policy.forbid.includes("local_test_execution_without_request"))) return true;
	if (
		input.globalAgentsText &&
		normalizeOwnerRule(input.globalAgentsText)?.forbid.includes("local_test_execution_without_request")
	) {
		return true;
	}
	return globalAgentsForbidsUnsolicitedTests(input.agentDir);
}

export function enforceLocalTestOnDemand(input: {
	toolName: string;
	args: unknown;
	ownerRules: readonly OwnerRulePolicy[];
	agentDir?: string;
	globalAgentsText?: string;
	setting?: boolean;
	permission?: (cwd: string) => LocalTestScope | undefined;
	cwd?: string;
}): BeforeToolCallResult | undefined {
	if (!isLocalTestOnDemandActive(input)) return undefined;
	const match = classifyShellTestExecution(input.toolName, input.args, input.cwd, {
		scripts: new Map(),
		permission: input.permission,
	});
	if (!match) return undefined;
	return {
		block: true,
		reason: `Blocked "${match.runner}": local test execution is on demand only and this task has no permission for that run. Verify with static checks / build instead.`,
	};
}

/** Root and worker calls share one task-scoped execution policy. */
export function createLocalTestExecutionChecker(
	deps: {
		getOwnerRulePolicies: () => readonly OwnerRulePolicy[];
		getAgentDir: () => string;
		getCwd: () => string;
	},
	localTests: LocalTestPermission,
) {
	return (toolName: string, args: unknown, executionCwd?: string, worker?: WorkerTestCaller) =>
		enforceLocalTestOnDemand({
			toolName,
			args,
			ownerRules: deps.getOwnerRulePolicies(),
			agentDir: deps.getAgentDir(),
			permission: (cwd) => localTests.current(cwd, worker),
			cwd: executionCwd ?? deps.getCwd(),
		});
}
