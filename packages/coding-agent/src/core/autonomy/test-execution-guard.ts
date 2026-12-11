/**
 * Deterministic local-test-on-demand execution guard: refuses test runners and named local trials invoked by the root
 * agent or delegated workers unless the active owner turn explicitly requested running tests.
 * Allows static checks, linters, typecheckers, and builds cleanly.
 */

import { readFileSync, statSync } from "node:fs";
import nodePath from "node:path";
import type { BeforeToolCallResult } from "../../kernel/index.ts";
import { normalizeOwnerRule, type OwnerRulePolicy } from "../project-rules/durable-owner-rules.ts";
import { extractToolShellArgvs } from "./edge-policy.ts";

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
const MAX_SCANNED_PACKAGE_SCRIPTS = 64;
const MAX_PACKAGE_MANIFEST_BYTES = 1024 * 1024;

function toolBasename(token: string): string {
	return nodePath.win32
		.basename(token)
		.replace(/\.(?:exe|cmd|bat|ps1)$/i, "")
		.toLowerCase();
}

function isTestScriptName(scriptName: string): boolean {
	const lower = scriptName.toLowerCase();
	if (lower === "t" || lower === "test" || lower.startsWith("test:")) return true;
	if (lower.startsWith("check:harness-") || lower.endsWith("-regressions") || lower === "check:history-work") {
		return true;
	}
	if (SAFE_SCRIPT_PREFIXES.includes(lower)) return false;
	return LOCAL_TRIAL_NAME.test(lower);
}

function classifyPackageScript(
	script: string,
	cwd: string | undefined,
	scanned: Set<string>,
	lifecycle: boolean,
): string | undefined {
	if (!cwd || scanned.size >= MAX_SCANNED_PACKAGE_SCRIPTS) return undefined;
	const key = `${cwd}\0${script}`;
	if (scanned.has(key)) return undefined;
	scanned.add(key);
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
			const nested = classifyShellTestExecution("bash", { command }, cwd, scanned);
			if (nested) return `${script} -> ${nested.runner}`;
		}
	} catch {
		// Unreadable or dynamic scripts supply no evidence that a test runner is invoked.
	}
	return undefined;
}

function classifySingleInvocation(
	argv: readonly string[],
	cwd: string | undefined,
	scanned: Set<string>,
): string | undefined {
	if (argv.length === 0) return undefined;
	let index = 0;
	while (
		index < argv.length &&
		(toolBasename(argv[index]!) === "env" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[index]!))
	) {
		index++;
	}
	if (index >= argv.length) return undefined;
	const tool = toolBasename(argv[index]!);
	const rest = argv.slice(index + 1);
	const pos = rest.filter((token) => !token.startsWith("-") && token !== "--");

	if (DIRECT_TEST_RUNNERS.has(tool)) return tool;
	if (
		LOCAL_TRIAL_NAME.test(argv[index]!.replace(/\\/g, "/")) &&
		/\.(?:[cm]?[jt]s|py|sh|ps1|cmd|bat)$/i.test(argv[index]!)
	) {
		return argv[index];
	}

	if (WRAPPED_EXEC_RUNNERS.has(tool)) {
		const inner = pos[0]?.toLowerCase();
		if (inner && DIRECT_TEST_RUNNERS.has(toolBasename(inner))) return `${tool} ${inner}`;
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
		if (
			script &&
			LOCAL_TRIAL_NAME.test(script.replace(/\\/g, "/")) &&
			/\.(?:[cm]?[jt]s|py|sh|ps1|cmd|bat)$/i.test(script)
		) {
			return `${tool} ${script}`;
		}
	}
	if ((tool === "python" || tool === "python3" || tool === "py") && rest.includes("-m")) {
		const mIdx = rest.indexOf("-m");
		const mod = rest[mIdx + 1]?.toLowerCase();
		if (mod === "pytest" || mod === "unittest" || mod === "nose2") return `${tool} -m ${mod}`;
	}

	if (tool === "cargo" && (pos[0] === "test" || pos[0] === "nextest" || pos[0] === "bench")) return `cargo ${pos[0]}`;
	if (tool === "go" && pos[0] === "test") return "go test";
	if (tool === "dotnet" && pos[0] === "test") return "dotnet test";
	if ((tool === "mvn" || tool === "mvnw" || tool === "gradle" || tool === "gradlew") && pos[0] === "test") {
		return `${tool} test`;
	}
	if (tool === "deno" && pos[0] === "test") return "deno test";

	if (NODE_PKG_MANAGERS.has(tool)) {
		const sub = pos[0]?.toLowerCase() ?? "";
		if (sub === "t" || sub === "test") return `${tool} ${sub}`;
		if ((sub === "run" || sub === "run-script") && pos[1]) {
			if (isTestScriptName(pos[1])) return `${tool} run ${pos[1]}`;
			// shortcut: workspace-selected scripts are classified by name until their manifest owner can be resolved.
			if (
				rest.some((arg) => /^(?:--workspace(?:=|$)|-w$|--workspaces$|--prefix(?:=|$)|--cwd(?:=|$)|-C$)/.test(arg))
			) {
				return undefined;
			}
			const lifecycle = tool === "npm" && !rest.some((arg) => /^--ignore-scripts(?:=true)?$/.test(arg));
			return classifyPackageScript(pos[1], cwd, scanned, lifecycle);
		}
		if (sub === "exec" || sub === "x") {
			const nestedIdx = rest.indexOf("--");
			const innerArgv = nestedIdx >= 0 ? rest.slice(nestedIdx + 1) : pos.slice(1);
			return classifySingleInvocation(innerArgv, cwd, scanned);
		}
	}
	return undefined;
}

/** Determine whether a tool call executes a local test suite or test runner. */
function classifyShellTestExecution(
	toolName: string,
	args: unknown,
	cwd: string | undefined,
	scanned: Set<string>,
): TestCommandClassification | undefined {
	const record = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
	let executionCwd = typeof record.cwd === "string" ? record.cwd : cwd;
	for (const argv of extractToolShellArgvs(toolName.toLowerCase(), record)) {
		if (argv[0] === "cd" && argv.length === 2 && executionCwd) {
			executionCwd = nodePath.resolve(executionCwd, argv[1]!);
		}
		const runner = classifySingleInvocation(argv, executionCwd, scanned);
		if (runner) return { matched: true, runner, command: argv.join(" ") };
	}
	return undefined;
}

/** Determine whether a tool call or its declared package scripts execute local tests or trials. */
export function classifyTestExecutionCommand(
	toolName: string,
	args: unknown,
	cwd?: string,
): TestCommandClassification | undefined {
	return classifyShellTestExecution(toolName, args, cwd, new Set());
}

const POSITIVE_TEST_REQUEST_RE =
	/\b(?:run|execute|re-run|rerun|kick\s+off|verify\s+with)\s+(?:all\s+|the\s+|relevant\s+|those\s+|these\s+|local\s+|unit\s+|integration\s+|e2e\s+)*(?:tests?|test\s+suite|probes?|benchmarks?|stress\s+tests?|soak\s+tests?|fuzz\s+tests?|vitest|jest|pytest|playwright|cypress|cargo\s+(?:test|bench)|go\s+test)\b|\b(?:test\s+(?:it|this|these|that)\s+locally|use\s+tdd|tdd\s+this|test-first)\b/i;

const NEGATED_TEST_REQUEST_RE =
	/\b(?:do\s+not|don'?t|never|no|without|skip|avoid|only\s+on\s+demand|on\s+demand\s+only)\b[^.\n]{0,45}\b(?:local\s+)?(?:tests?|test\s+execution|test\s+suite|probes?|benchmarks?|vitest|jest|pytest|tdd)\b|\b(?:tests?|test\s+execution|probes?|benchmarks?)\b[^.\n]{0,30}\b(?:on\s+demand\s+only|forbidden|not\s+run)\b/i;

/**
 * True ONLY when the active owner turn explicitly asks to run tests locally and does not negate
 * local test execution in the same clause.
 */
export function ownerTurnRequestsLocalTests(ownerTurnText: string | undefined): boolean {
	if (!ownerTurnText?.trim()) return false;
	if (!POSITIVE_TEST_REQUEST_RE.test(ownerTurnText)) return false;
	// If the owner prompt explicitly carries a negated rule alongside e.g. system instructions echoed back, require at least one positive clause without negation.
	const clauses = ownerTurnText.split(/[\n.;!?]+/);
	return clauses.some((clause) => POSITIVE_TEST_REQUEST_RE.test(clause) && !NEGATED_TEST_REQUEST_RE.test(clause));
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
	ownerTurnText?: string;
	cwd?: string;
}): BeforeToolCallResult | undefined {
	if (!isLocalTestOnDemandActive(input)) return undefined;
	const match = classifyTestExecutionCommand(input.toolName, input.args, input.cwd);
	if (!match) return undefined;
	if (ownerTurnRequestsLocalTests(input.ownerTurnText)) return undefined;
	return {
		block: true,
		reason: `Blocked "${match.runner}": local test execution is on demand only and was not explicitly requested in the current user turn. Verify with static checks / build instead.`,
	};
}

/** Build a reusable checker bound to host owner-rule and latest-user-turn providers. */
export function createLocalTestExecutionChecker(deps: {
	getOwnerRules: () => readonly OwnerRulePolicy[];
	getAgentDir: () => string;
	getOwnerTurnText: () => string | undefined;
	getCwd?: () => string;
}): (toolName: string, args: unknown, executionCwd?: string) => BeforeToolCallResult | undefined {
	return (toolName, args, executionCwd) =>
		enforceLocalTestOnDemand({
			toolName,
			args,
			ownerRules: deps.getOwnerRules(),
			agentDir: deps.getAgentDir(),
			ownerTurnText: deps.getOwnerTurnText(),
			cwd: executionCwd ?? deps.getCwd?.(),
		});
}
