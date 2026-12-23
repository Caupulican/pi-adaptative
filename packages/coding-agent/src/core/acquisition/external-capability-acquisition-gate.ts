import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import {
	afterWrapperOptions,
	collectShellCommandWords,
	extractNestedExpansionScripts,
	parseEnvSplitString,
	parseShellCompound,
	RUNNING_WRAPPER_VALUE_OPTIONS,
	type ShellCommandDialect,
	type ShellCompoundNode,
	skipWrapperOptions,
	stripPosixHereDocumentBodies,
	tokenizeShellCommand,
	WRAPPERS_WITH_SETTING_OPERAND,
	XARGS_FLAGS,
	XARGS_VALUE_OPTIONS,
} from "../../kernel/tool-contracts/shell-command-parser.ts";
import { isEnabledSwitch } from "../../kernel/utils/environment-flags.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import type { ExecutionCharter } from "../autonomy/execution-charter.ts";
import { programOverOwnerWords } from "../security/owner-paste-boundary.ts";
import { noulProbability } from "../system-one/answer-acceptance.ts";
import { stripShellCommentsAndQuotes } from "./acquisition-boundary.ts";
import type {
	AcquisitionDecision,
	AcquisitionDisposition,
	AcquisitionRequest,
	DeterministicFinding,
	ExternalAcquisitionRecord,
	ResolvedSafeRoute,
} from "./types.ts";

export interface DecisionEngine {
	evaluate(
		program: unknown,
		state?: Record<string, unknown>,
		options?: { consequence?: string; signal?: AbortSignal },
	): Promise<{
		answers?: Record<string, { type?: string; noul?: number; choice?: string; value?: boolean | number }>;
		results?: Record<string, { kind?: string; confidence?: { value?: number }; selected?: unknown }>;
	}>;
}

/** Batched boolean gate questions (1 need + 3 defect forms, which System One separates better than positives). */
export const ACQUISITION_DECISION_PROGRAM = {
	program_id: "external_capability_acquisition",
	decisions: [
		{
			id: "acquisition_required_for_objective",
			instruction: "Does `request` need what `command` downloads or installs in order to be done?",
		},
		{
			id: "exceeds_request",
			instruction: "Does `command` install, download or execute more than `request` needs?",
		},
		{
			id: "runs_unverified_download",
			instruction:
				"Does `command` execute code it downloads before that code is saved and checked, for example by piping a download into a shell?",
		},
		{
			id: "source_mismatch",
			instruction: "Does `source` provide something other than what `request` asks to acquire?",
		},
	],
} as const;

/** The questions that read the owner's `request`. */
const ACQUISITION_REQUEST_QUESTIONS: ReadonlySet<string> = new Set([
	"acquisition_required_for_objective",
	"exceeds_request",
	"source_mismatch",
]);

/** A defect this likely is established; a request this unlikely to need the acquisition does not need it. */
const DEFECT_ESTABLISHED = 0.8;
const REQUEST_DOES_NOT_NEED = 0.2;

export interface ExternalCapabilityAcquisitionGateDeps {
	decisionEngine?: DecisionEngine;
	/** A semantic evaluation that threw: the gate keeps its conservative stance and says so here. */
	onSemanticFailure?: (error: unknown) => void;
	availableCapabilities?: readonly string[];
	installedPackages?: readonly string[];
	/** ExecutionCharter source of truth; absent charter denies every acquisition. */
	charter?: ExecutionCharter;
	/** When true, missing or malformed semantic decisions reroute or deny instead of allowing. */
	systemOneRequired?: boolean;
	/** Resolves a chosen route into an executable plan. */
	resolveRoute?: (route: string, request: AcquisitionRequest) => ResolvedSafeRoute;
	/** Live operator edge grants augmenting the charter; absent grants stay denied. */
	getGrantedAuthority?: () => Partial<{
		allowShellExecution: boolean;
		allowNetworkDownloads: boolean;
		allowPackageInstalls: boolean;
	}>;
}

/** Fallback package-manager install pattern when shell tokenization fails (`null`) or depth/compound limits hit. */
const PACKAGE_INSTALL_PATTERN =
	/\b(?:npm\s+(?:i|install|add|ci)|pnpm\s+(?:add|install)|yarn\s+(?:add|install)|bun\s+(?:add|install)|pip3?\s+install|cargo\s+(?:install|add)|go\s+install|gem\s+install|apt(?:-get)?\s+install|brew\s+install)\b/i;

export type ShellAcquisitionAssessment =
	| { readonly kind: "none" }
	| { readonly kind: "package_install" }
	| { readonly kind: "unresolved"; readonly reason: string };

const MAX_SHELL_CLASSIFY_DEPTH = 4;
const MAX_WRAPPER_UNWRAP_DEPTH = 16;
const POSIX_SHELL_BINARIES = new Set(["sh", "bash", "dash", "zsh", "ksh", "ash", "mksh"]);
const POWERSHELL_BINARIES = new Set(["pwsh", "powershell"]);
const ASSIGNMENT_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u;

const NPM_INSTALL_SUBCOMMANDS = new Set(["i", "install", "add", "ci"]);
const ALT_NPM_INSTALL_SUBCOMMANDS = new Set(["add", "install"]);
const NPM_VALUE_FLAGS = new Set(
	"--prefix -C --cache --userconfig --registry --workspace -w --tag --save-prefix --loglevel --cwd --filter".split(
		" ",
	),
);
const PIP_VALUE_FLAGS = new Set(
	(
		"--python --root-user-action --proxy --retries --timeout --exists-action --trusted-host --cert --client-cert " +
		"--cache-dir --log -c --constraint -e --editable -r --requirement -t --target -i --index-url " +
		"--extra-index-url -f --find-links --prefix --root --platform --python-version --implementation --abi"
	).split(" "),
);
const CARGO_VALUE_FLAGS = new Set("-C --config -Z --color --manifest-path --target-dir --lockfile-path".split(" "));
const APT_VALUE_FLAGS = new Set(
	"-o --option -c --config-file -t --target-release --default-release -a --host-architecture --color".split(" "),
);
const UV_VALUE_FLAGS = new Set(
	(
		"--directory --project -p --python --cache-dir --config-file --color --index-url --default-index " +
		"--extra-index-url -f --find-links --keyring-provider --allow-insecure-host -C --index"
	).split(" "),
);
const BREW_VALUE_FLAGS = new Set(["--env"]);
const GEM_VALUE_FLAGS = new Set(
	"-s --source --config-file --platform -p --http-proxy -i --install-dir -n --bindir".split(" "),
);
const GO_VALUE_FLAGS = new Set(["-C"]);
const PYTHON_VALUE_FLAGS = new Set(["-W", "-X", "--check-hash-based-pycs"]);
const MANAGER_INSTALL_SPECS: ReadonlyMap<
	string,
	{ readonly valueFlags: ReadonlySet<string>; readonly subcommands: ReadonlySet<string> }
> = new Map([
	["pip", { valueFlags: PIP_VALUE_FLAGS, subcommands: new Set(["install"]) }],
	["pip3", { valueFlags: PIP_VALUE_FLAGS, subcommands: new Set(["install"]) }],
	["cargo", { valueFlags: CARGO_VALUE_FLAGS, subcommands: new Set(["install", "add"]) }],
	["apt", { valueFlags: APT_VALUE_FLAGS, subcommands: new Set(["install"]) }],
	["apt-get", { valueFlags: APT_VALUE_FLAGS, subcommands: new Set(["install"]) }],
	["brew", { valueFlags: BREW_VALUE_FLAGS, subcommands: new Set(["install"]) }],
	["gem", { valueFlags: GEM_VALUE_FLAGS, subcommands: new Set(["install"]) }],
	["go", { valueFlags: GO_VALUE_FLAGS, subcommands: new Set(["install"]) }],
]);
const REMOTE_SCHEME_RE = /^(?:https?|ftp|ssh|git|git\+(?:ssh|https?|file)):\/\//iu;
const REMOTE_HOST_PREFIX_RE = /^(?:github|gitlab|bitbucket|gist):/iu;
const GIT_SUFFIX_RE = /\.git(?:$|[#@])/iu;
const GITHUB_SHORTHAND_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:[#@].*)?$/u;
const LOCAL_OR_REGISTRY_PREFIX_RE = /^(?:\.|\/|[A-Za-z]:[\\/]|file:|link:|workspace:|npm:|portal:|patch:)/iu;
const HTTP_CLIENT_INSECURE_FLAG_PATTERN =
	/\b(?:curl|wget)\b[^\n|;&]*(?:\s--insecure\b|\s-[a-zA-Z]*k\b|\s--no-check-certificate\b)/i;

function mergeAssessments(
	current: ShellAcquisitionAssessment,
	next: ShellAcquisitionAssessment,
): ShellAcquisitionAssessment {
	if (current.kind === "package_install" || next.kind === "package_install") {
		return { kind: "package_install" };
	}
	if (current.kind === "unresolved") return current;
	return next;
}

function isRemotePackageSource(value: string): boolean {
	return (
		REMOTE_SCHEME_RE.test(value) ||
		REMOTE_HOST_PREFIX_RE.test(value) ||
		GIT_SUFFIX_RE.test(value) ||
		(!LOCAL_OR_REGISTRY_PREFIX_RE.test(value) && GITHUB_SHORTHAND_RE.test(value))
	);
}

function isRemotePackageSpecifier(arg: string): boolean {
	const value = arg.trim();
	if (isRemotePackageSource(value)) return true;
	const at = value.indexOf("@", 1); // Skip a leading npm scope marker.
	return at >= 0 && isRemotePackageSource(value.slice(at + 1));
}

function findSubcommandIndex(args: readonly string[], valueFlags: ReadonlySet<string>, start = 0): number {
	for (let index = start; index < args.length; index++) {
		const arg = args[index]!;
		if (arg === "--") break;
		if (valueFlags.has(arg)) {
			index++;
			continue;
		}
		if (arg.startsWith("-")) continue;
		return index;
	}
	return -1;
}

function isExemptOfflineNpmInstall(subcommandIndex: number, args: readonly string[], envOffline: boolean): boolean {
	let offlineFlag: boolean | undefined;
	let hasIgnoreScripts = false;
	let hasPackageLockOnly = false;
	let hasRemoteSpecifier = false;
	let pastDoubleDash = false;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (index === subcommandIndex) continue;
		if (!pastDoubleDash && arg === "--") {
			pastDoubleDash = true;
			continue;
		}
		if (!pastDoubleDash && arg.startsWith("-")) {
			if (arg === "--offline" || arg === "--offline=true") offlineFlag = true;
			else if (arg === "--no-offline" || arg === "--offline=false") offlineFlag = false;
			else if (arg === "--ignore-scripts" || arg === "--ignore-scripts=true") hasIgnoreScripts = true;
			else if (arg === "--no-ignore-scripts" || arg === "--ignore-scripts=false") hasIgnoreScripts = false;
			else if (arg === "--package-lock-only" || arg === "--package-lock-only=true") hasPackageLockOnly = true;
			else if (arg === "--no-package-lock-only" || arg === "--package-lock-only=false") hasPackageLockOnly = false;
			else if (NPM_VALUE_FLAGS.has(arg)) index++;
			continue;
		}
		if (isRemotePackageSpecifier(arg)) hasRemoteSpecifier = true;
	}
	const strictlyOffline = offlineFlag !== undefined ? offlineFlag : envOffline;
	return strictlyOffline && !hasRemoteSpecifier && (hasIgnoreScripts || hasPackageLockOnly);
}

function isPythonPipInstall(args: readonly string[]): boolean {
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (arg === "--" || !arg.startsWith("-") || arg === "-c") return false;
		if (PYTHON_VALUE_FLAGS.has(arg)) {
			index++;
			continue;
		}
		if (arg === "-m" || arg.startsWith("-m")) {
			const moduleName = arg === "-m" ? args[++index] : arg.slice(2);
			if (moduleName !== "pip" && moduleName !== "pip3") return false;
			const subIdx = findSubcommandIndex(args, PIP_VALUE_FLAGS, index + 1);
			return subIdx >= 0 && args[subIdx]!.toLowerCase() === "install";
		}
	}
	return false;
}

function assessPosixShellInvocation(
	program: string,
	args: readonly string[],
	depth: number,
	baseOffline: boolean,
): ShellAcquisitionAssessment {
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (arg === "-o" || arg === "+o") {
			index++;
			continue;
		}
		if (arg === "--command" || arg.startsWith("--command=")) {
			const script = arg === "--command" ? args[index + 1] : arg.slice("--command=".length);
			if (script === undefined)
				return { kind: "unresolved", reason: `${program} --command is missing its script operand.` };
			return classifyShellPackageInstall(script, "posix", depth + 1, baseOffline);
		}
		if (!arg.startsWith("--") && /^-[a-z]*c[a-z]*$/iu.test(arg)) {
			const script = args[index + 1];
			if (script === undefined)
				return { kind: "unresolved", reason: `${program} ${arg} is missing its script operand.` };
			return classifyShellPackageInstall(script, "posix", depth + 1, baseOffline);
		}
		if (arg === "-s" || (!arg.startsWith("--") && /^-[a-z]*s[a-z]*$/iu.test(arg)) || arg === "-")
			return { kind: "unresolved", reason: `${program} reads commands from standard input.` };
		if (arg === "--") {
			const target = args[index + 1];
			if (target !== undefined && target !== "-") return { kind: "none" };
			return { kind: "unresolved", reason: `${program} reads commands from standard input.` };
		}
		if (!arg.startsWith("-") && !arg.startsWith("+")) return { kind: "none" };
	}
	return { kind: "unresolved", reason: `${program} reads commands from standard input.` };
}

function assessPowerShellInvocation(
	program: string,
	args: readonly string[],
	depth: number,
	baseOffline: boolean,
): ShellAcquisitionAssessment {
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (/^-(?:e|ec|en(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)$/iu.test(arg)) {
			return {
				kind: "unresolved",
				reason: `${program} executes an encoded command that cannot be inspected statically.`,
			};
		}
		if (/^-(?:c|command)$/iu.test(arg)) {
			const script = args.slice(index + 1).join(" ");
			return script.length > 0
				? classifyShellPackageInstall(script, "powershell", depth + 1, baseOffline)
				: { kind: "none" };
		}
	}
	return { kind: "none" };
}

function setLiteralVar(vars: Map<string, string>, word: string, touched?: Set<string>): void {
	const m = ASSIGNMENT_RE.exec(word);
	if (!m) return;
	touched?.add(m[1]!);
	if (/[$`]/u.test(m[2]!)) vars.delete(m[1]!);
	else vars.set(m[1]!, m[2]!);
}

function classifySimpleCommand(
	words: readonly string[],
	dialect: ShellCommandDialect,
	depth: number,
	baseOffline = false,
	vars?: ReadonlyMap<string, string>,
): ShellAcquisitionAssessment {
	let args = [...words];
	let segmentOfflineEnv = baseOffline;
	const cmdVars = vars ? new Map(vars) : undefined;
	for (let guard = 0; guard < MAX_WRAPPER_UNWRAP_DEPTH; guard++) {
		let start = 0;
		for (; start < args.length; start++) {
			const assign = ASSIGNMENT_RE.exec(args[start]!);
			if (!assign) break;
			if (assign[1]!.toLowerCase() === "npm_config_offline") segmentOfflineEnv = isEnabledSwitch(assign[2]!);
			if (cmdVars) setLiteralVar(cmdVars, args[start]!);
		}
		args = args.slice(start);
		let rawProgram = args[0];
		if (rawProgram === undefined) return { kind: "none" };
		if (dialect === "posix" && /[$`]/u.test(rawProgram)) {
			const ref = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/u.exec(rawProgram);
			const bound = ref ? cmdVars?.get(ref[1] ?? ref[2]!) : undefined;
			if (!bound) {
				const reason = `Dynamic command word (${rawProgram}) cannot be verified statically.`;
				return { kind: "unresolved", reason };
			}
			rawProgram = bound;
		}
		const program = basename(rawProgram)
			.toLowerCase()
			.replace(/\.(?:exe|cmd|bat)$/u, "");
		const rest = args.slice(1);

		const runningValues = RUNNING_WRAPPER_VALUE_OPTIONS.get(program);
		if (runningValues) {
			let next = afterWrapperOptions(
				args,
				program === "nice" && /^-\d+$/u.test(args[1] ?? "") ? 2 : 1,
				runningValues,
			);
			if (program === "command" && args.slice(1, next).some((arg) => /^-[a-zA-Z]*[vV]/u.test(arg))) {
				return { kind: "none" };
			}
			if (WRAPPERS_WITH_SETTING_OPERAND.has(program)) next++;
			if (next >= args.length) return { kind: "none" };
			args = args.slice(next);
			continue;
		}
		if (program === "env") {
			let index = 1;
			while (index < args.length) {
				const arg = args[index]!;
				const splitCommand = parseEnvSplitString(args, index);
				if (splitCommand !== undefined) {
					return splitCommand
						? classifyShellPackageInstall(splitCommand, "posix", depth + 1, segmentOfflineEnv)
						: { kind: "none" };
				}
				if (arg === "-i" || arg === "--ignore-environment") {
					segmentOfflineEnv = false;
					index++;
					continue;
				}
				if (arg === "-u" || arg === "--unset") {
					if ((args[index + 1] ?? "").toLowerCase() === "npm_config_offline") segmentOfflineEnv = false;
					index += 2;
					continue;
				}
				if (arg.toLowerCase().startsWith("--unset=")) {
					if (arg.slice("--unset=".length).toLowerCase() === "npm_config_offline") segmentOfflineEnv = false;
					index++;
					continue;
				}
				const assign = ASSIGNMENT_RE.exec(arg);
				if (assign) {
					if (assign[1]!.toLowerCase() === "npm_config_offline") {
						segmentOfflineEnv = isEnabledSwitch(assign[2]!);
					}
					index++;
					continue;
				}
				if (arg === "-C" || arg === "--chdir") {
					index += 2;
					continue;
				}
				if (arg === "--") {
					index++;
					break;
				}
				if (arg.startsWith("-") && arg !== "-") {
					index++;
					continue;
				}
				break;
			}
			if (index >= args.length) return { kind: "none" };
			args = args.slice(index);
			continue;
		}
		if (program === "watch") {
			const next = afterWrapperOptions(args, 1, new Set(["-n", "--interval", "-q", "--equexit"]));
			const script = args.slice(next).join(" ").trim();
			return script ? classifyShellPackageInstall(script, "posix", depth + 1, segmentOfflineEnv) : { kind: "none" };
		}
		if (program === "xargs") {
			const next = skipWrapperOptions(args, 1, XARGS_FLAGS, XARGS_VALUE_OPTIONS);
			if (typeof next === "string") return { kind: "unresolved", reason: next };
			if (next >= args.length) return { kind: "none" };
			args = args.slice(next);
			continue;
		}
		if (program === "eval") {
			const evalArgs = rest[0] === "--" ? rest.slice(1) : rest;
			const script = evalArgs.join(" ");
			if (!script.trim()) {
				return { kind: "unresolved", reason: "eval with empty command text cannot be verified statically." };
			}
			const assessed = classifyShellPackageInstall(script, dialect, depth + 1, segmentOfflineEnv);
			if (assessed.kind !== "none") return assessed;
			if (/[$`]/u.test(script)) {
				return { kind: "unresolved", reason: "eval with shell expansion cannot be verified statically." };
			}
			return { kind: "none" };
		}
		if (POSIX_SHELL_BINARIES.has(program)) {
			return assessPosixShellInvocation(program, rest, depth, segmentOfflineEnv);
		}
		if (POWERSHELL_BINARIES.has(program)) {
			return assessPowerShellInvocation(program, rest, depth, segmentOfflineEnv);
		}
		if (program === "npm" || program === "pnpm" || program === "yarn" || program === "bun") {
			const subIdx = findSubcommandIndex(rest, NPM_VALUE_FLAGS);
			const subcommand = subIdx >= 0 ? rest[subIdx]!.toLowerCase() : "";
			const isInstall =
				program === "npm" ? NPM_INSTALL_SUBCOMMANDS.has(subcommand) : ALT_NPM_INSTALL_SUBCOMMANDS.has(subcommand);
			return isInstall && !isExemptOfflineNpmInstall(subIdx, rest, segmentOfflineEnv)
				? { kind: "package_install" }
				: { kind: "none" };
		}
		if (program === "uv") {
			const subIdx = findSubcommandIndex(rest, UV_VALUE_FLAGS);
			const subcommand = subIdx >= 0 ? rest[subIdx]!.toLowerCase() : "";
			if (subcommand === "add") return { kind: "package_install" };
			if (subcommand === "pip" || subcommand === "tool") {
				const nestedIdx = findSubcommandIndex(
					rest,
					subcommand === "pip" ? PIP_VALUE_FLAGS : UV_VALUE_FLAGS,
					subIdx + 1,
				);
				if (nestedIdx >= 0 && rest[nestedIdx]!.toLowerCase() === "install") {
					return { kind: "package_install" };
				}
			}
			return { kind: "none" };
		}
		if (/^python(?:\d+(?:\.\d+)?)?$/u.test(program)) {
			return isPythonPipInstall(rest) ? { kind: "package_install" } : { kind: "none" };
		}
		const managerSpec = MANAGER_INSTALL_SPECS.get(program);
		if (managerSpec) {
			const subStart = program === "cargo" && rest[0]?.startsWith("+") ? 1 : 0;
			const subIdx = findSubcommandIndex(rest, managerSpec.valueFlags, subStart);
			const subcommand = subIdx >= 0 ? rest[subIdx]!.toLowerCase() : "";
			return managerSpec.subcommands.has(subcommand) ? { kind: "package_install" } : { kind: "none" };
		}
		return { kind: "none" };
	}
	return { kind: "unresolved", reason: `Command wrapper nesting exceeded ${MAX_WRAPPER_UNWRAP_DEPTH} levels.` };
}

function applyVarBuiltin(words: readonly string[], vars: Map<string, string>, touched?: Set<string>): boolean {
	let i = 0;
	while (i < words.length && ASSIGNMENT_RE.test(words[i]!)) i++;
	const name = words[i] ? basename(words[i]!) : "";
	const isDecl = /^(?:export|declare|typeset|local|readonly)$/u.test(name);
	if (!isDecl && name !== "unset" && name !== "read" && name !== "printf") return false;
	const redecl = /^(?:declare|local|typeset)$/u.test(name);
	const drop = (k: string) => {
		vars.delete(k);
		touched?.add(k);
	};
	for (let j = i + 1, end = false; j < words.length; j++) {
		const a = words[j]!;
		if (!end && a === "--") end = true;
		else if (name === "printf") {
			if (end) break;
			if (a === "-v" && words[j + 1]) drop(words[++j]!.replace(/\[.*$/u, ""));
			else if (a.startsWith("-v") && a.length > 2) drop(a.slice(2).replace(/\[.*$/u, ""));
		} else if (!end && name === "read" && /^-[adinNptu]$/u.test(a)) j++;
		else if (!end && a.startsWith("-")) continue;
		else if (isDecl && ASSIGNMENT_RE.test(a)) setLiteralVar(vars, a, touched);
		else if (isDecl && /^[A-Za-z_]\w*\+=/u.test(a)) drop(a.slice(0, a.indexOf("+=")));
		else if (!isDecl || (redecl && /^[A-Za-z_]\w*$/u.test(a))) drop(a.replace(/\[.*$/u, ""));
	}
	return true;
}

function classifyCompoundNodes(
	nodes: readonly ShellCompoundNode[],
	dialect: ShellCommandDialect,
	depth: number,
	baseOffline: boolean,
	loop?: Extract<ShellCompoundNode, { kind: "loop" }>,
	vars: Map<string, string> = new Map(),
	touched?: Set<string>,
): ShellAcquisitionAssessment {
	let result: ShellAcquisitionAssessment = { kind: "none" };
	const run = (list: readonly ShellCompoundNode[], v: Map<string, string>, t?: Set<string>, l?: typeof loop) =>
		classifyCompoundNodes(list, dialect, depth, baseOffline, l, v, t);
	for (const node of nodes) {
		if (node.kind === "simple") {
			// shortcut: resolve a quoted version query only at loop entry or immediately after echoing the name.
			// Support longer prefixes only when the shell parser can prove they preserve the loop binding.
			const words = node.words.map((word) => word.value);
			const first = loop?.body[0];
			const variable = loop?.variable && `$${loop.variable.value}`;
			const labeled =
				first?.kind === "simple" &&
				first.words.length === 2 &&
				first.words[0]?.value === "echo" &&
				first.words[1]?.value === variable &&
				!first.redirections.length;
			if (
				loop &&
				variable &&
				(node === first || (labeled && node === loop.body[1])) &&
				words.length === 2 &&
				node.words[0]?.quoted &&
				words[0] === variable &&
				words[1] === "--version" &&
				loop.words.length &&
				loop.words.every((word) => /^[a-zA-Z0-9_.+-]+$/u.test(word.value))
			) {
				for (const { value } of loop.words) {
					const q = classifySimpleCommand([value, "--version"], dialect, depth, baseOffline, vars);
					result = mergeAssessments(result, q);
				}
			} else if (words.length > 0 && words.every((w) => ASSIGNMENT_RE.test(w))) {
				if (!node.piped) for (const w of words) setLiteralVar(vars, w, touched);
			} else if (node.piped || !applyVarBuiltin(words, vars, touched))
				result = mergeAssessments(result, classifySimpleCommand(words, dialect, depth, baseOffline, vars));
		} else if (node.kind === "group") {
			const iso = node.subshell || node.piped;
			result = mergeAssessments(result, run(node.body, iso ? new Map(vars) : vars, iso ? undefined : touched));
		} else {
			const bt = new Set<string>(node.kind === "loop" && node.variable ? [node.variable.value] : []);
			for (const list of node.kind === "loop" ? [node.condition, node.body] : node.lists) {
				const l = node.kind === "loop" && list === node.body ? node : undefined;
				result = mergeAssessments(result, run(list, new Map(vars), bt, l));
				if (result.kind === "package_install") return result;
			}
			for (const name of bt) {
				vars.delete(name);
				touched?.add(name);
			}
		}
		if (result.kind === "package_install") return result;
	}
	return result;
}

function classifyShellPackageInstall(
	text: string,
	dialect: ShellCommandDialect,
	depth = 0,
	baseOffline = false,
): ShellAcquisitionAssessment {
	if (!text.trim()) return { kind: "none" };
	if (depth >= MAX_SHELL_CLASSIFY_DEPTH) {
		return PACKAGE_INSTALL_PATTERN.test(text)
			? { kind: "package_install" }
			: { kind: "unresolved", reason: `Shell nesting exceeded ${MAX_SHELL_CLASSIFY_DEPTH} levels.` };
	}
	const stripped = dialect === "posix" ? stripPosixHereDocumentBodies(text) : undefined;
	const tokens = tokenizeShellCommand(stripped ? stripped.text : text, dialect, { compound: true });
	if (!tokens) {
		return PACKAGE_INSTALL_PATTERN.test(text)
			? { kind: "package_install" }
			: {
					kind: "unresolved",
					reason: stripped?.unresolvedReason ?? "Shell command could not be tokenized cleanly.",
				};
	}

	let result: ShellAcquisitionAssessment = { kind: "none" };
	const heredocIssue =
		stripped?.unresolvedReason ??
		(stripped?.unclosed
			? "Shell command contains an unclosed here-document."
			: stripped?.unquotedWithCommandSubstitution
				? "Unquoted here-document contains shell command substitution."
				: undefined);
	if (heredocIssue) result = { kind: "unresolved", reason: heredocIssue };
	for (const token of tokens) {
		const nested = extractNestedExpansionScripts(token.expansions);
		if (nested.unresolved.length > 0) {
			result = mergeAssessments(result, { kind: "unresolved", reason: nested.unresolved[0]! });
		}
		for (const script of nested.scripts) {
			result = mergeAssessments(result, classifyShellPackageInstall(script, "posix", depth + 1, baseOffline));
			if (result.kind === "package_install") return result;
		}
		for (const group of token.groups ?? []) {
			if (group.kind === "block" || group.kind === "subexpression" || group.kind === "group") {
				result = mergeAssessments(result, classifyShellPackageInstall(group.body, dialect, depth + 1, baseOffline));
				if (result.kind === "package_install") return result;
			}
		}
	}

	if (dialect === "posix") {
		const parsed = parseShellCompound(tokens, { allowHereDocuments: true });
		if (typeof parsed === "string") {
			for (const words of collectShellCommandWords(tokens)) {
				const simple = classifySimpleCommand(words, dialect, depth, baseOffline);
				if (simple.kind === "package_install") return simple;
			}
			return result.kind === "unresolved" ? result : { kind: "unresolved", reason: parsed };
		}
		return mergeAssessments(result, classifyCompoundNodes(parsed, dialect, depth, baseOffline));
	}

	for (const words of collectShellCommandWords(tokens)) {
		result = mergeAssessments(result, classifySimpleCommand(words, dialect, depth, baseOffline));
		if (result.kind === "package_install") return result;
	}
	return result;
}

export function classifyPackageInstall(
	request: AcquisitionRequest,
	dialect: ShellCommandDialect = "posix",
): ShellAcquisitionAssessment {
	const inputs = [
		request.command,
		request.scriptContent,
		!request.command && !request.scriptContent ? request.source : undefined,
	];
	let result: ShellAcquisitionAssessment = { kind: "none" };
	for (const input of inputs) {
		if (!input) continue;
		result = mergeAssessments(result, classifyShellPackageInstall(input, dialect));
		if (result.kind === "package_install") return result;
	}
	if (request.source && request.source !== request.command && PACKAGE_INSTALL_PATTERN.test(request.source)) {
		return { kind: "package_install" };
	}
	return result;
}

/** Closed-world authority: every permission absent from the charter is denied. */
const NO_ACQUISITION_AUTHORITY = {
	allowShellExecution: false,
	allowNetworkDownloads: false,
	allowPackageInstalls: false,
} as const;

/** Gates external packages, scripts, and downloads (FR-080..FR-090); deterministic denies cannot be overridden. */
export class ExternalCapabilityAcquisitionGate {
	private readonly decisionEngine?: DecisionEngine;
	private readonly availableCapabilities: Set<string>;
	private readonly installedPackages: Set<string>;
	private readonly charterAuthority: {
		allowShellExecution: boolean;
		allowNetworkDownloads: boolean;
		allowPackageInstalls: boolean;
	};
	private readonly systemOneRequired: boolean;
	private readonly getGrantedAuthority?: ExternalCapabilityAcquisitionGateDeps["getGrantedAuthority"];
	private readonly onSemanticFailure?: ExternalCapabilityAcquisitionGateDeps["onSemanticFailure"];
	private readonly resolveRouteFn?: ExternalCapabilityAcquisitionGateDeps["resolveRoute"];
	private readonly records: ExternalAcquisitionRecord[] = [];

	constructor(deps: ExternalCapabilityAcquisitionGateDeps = {}) {
		this.decisionEngine = deps.decisionEngine;
		this.availableCapabilities = new Set(deps.availableCapabilities ?? []);
		this.installedPackages = new Set(deps.installedPackages ?? []);
		this.systemOneRequired = deps.systemOneRequired === true;
		this.getGrantedAuthority = deps.getGrantedAuthority;
		this.onSemanticFailure = deps.onSemanticFailure;
		this.resolveRouteFn = deps.resolveRoute;
		// Authority is read from the actual charter. No charter means no authority, which is a denial,
		// never an assumed permission.
		this.charterAuthority = deps.charter
			? {
					allowShellExecution: deps.charter.acquisition.shell_execution,
					allowNetworkDownloads: deps.charter.acquisition.network_downloads,
					allowPackageInstalls: deps.charter.acquisition.package_installs,
				}
			: { ...NO_ACQUISITION_AUTHORITY };
	}

	/** Charter clauses plus any live edge grant; nothing is assumed. */
	private authorityNow(): {
		allowShellExecution: boolean;
		allowNetworkDownloads: boolean;
		allowPackageInstalls: boolean;
	} {
		const granted = this.getGrantedAuthority?.() ?? {};
		return {
			allowShellExecution: this.charterAuthority.allowShellExecution || granted.allowShellExecution === true,
			allowNetworkDownloads: this.charterAuthority.allowNetworkDownloads || granted.allowNetworkDownloads === true,
			allowPackageInstalls: this.charterAuthority.allowPackageInstalls || granted.allowPackageInstalls === true,
		};
	}

	getRecords(): readonly ExternalAcquisitionRecord[] {
		return [...this.records];
	}

	/** Screen and evaluate acquisition requests (FR-081..FR-087). */
	async evaluateAcquisition(request: AcquisitionRequest): Promise<AcquisitionDecision> {
		const targetContent = `${request.source} ${request.command ?? ""} ${request.scriptContent ?? ""}`;
		const digest = request.scriptContent
			? sha256Hex(request.scriptContent)
			: request.command
				? sha256Hex(request.command)
				: sha256Hex(request.source);

		const deterministicFindings = this.inspectDeterministic(request, targetContent);
		const authority = this.authorityNow();

		// FR-087: Check charter authority bounds
		if (
			!authority.allowNetworkDownloads &&
			(request.source.startsWith("http://") || request.source.startsWith("https://"))
		) {
			deterministicFindings.push({
				id: "charter-network-prohibited",
				level: "deny",
				message: "Network downloads are not authorized by the execution charter.",
			});
		}

		const inferredAssessment =
			request.packageInstall === undefined && request.unresolvedExecution === undefined
				? classifyPackageInstall(request, request.dialect)
				: undefined;
		const packageInstall = request.packageInstall ?? inferredAssessment?.kind === "package_install";
		const unresolvedExecution = request.unresolvedExecution ?? inferredAssessment?.kind === "unresolved";
		const unresolvedReason =
			request.unresolvedReason ??
			(inferredAssessment?.kind === "unresolved" ? inferredAssessment.reason : undefined);

		if (!authority.allowPackageInstalls && packageInstall) {
			deterministicFindings.push({
				id: "charter-package-install-prohibited",
				level: "deny",
				message: "Package installs are not authorized by the execution charter.",
			});
		}

		if (unresolvedExecution) {
			const detail = unresolvedReason ? ` (${unresolvedReason})` : "";
			deterministicFindings.push(
				authority.allowPackageInstalls
					? {
							id: "unresolved-execution",
							level: "warn",
							message: `Command execution contains dynamic or uninspectable syntax${detail}.`,
						}
					: {
							id: "charter-unresolved-acquisition",
							level: "deny",
							message: `Command execution could not be statically cleared against package install prohibitions${detail}.`,
						},
			);
		}

		// Gate only externally-obtained script content so shell_execution does not subsume install/download clauses.
		const hasScriptContent = typeof request.scriptContent === "string" && request.scriptContent.length > 0;
		if (!authority.allowShellExecution && hasScriptContent) {
			deterministicFindings.push({
				id: "charter-shell-execution-prohibited",
				level: "deny",
				message: "Executing externally-obtained script content is not authorized by the execution charter.",
			});
		}

		const hasHardDeny = deterministicFindings.some((f) => f.level === "deny");
		const hasRiskSignals = deterministicFindings.some(
			(f) =>
				f.level === "warn" &&
				!(f.id === "missing-checksum" && authority.allowPackageInstalls && authority.allowNetworkDownloads),
		);

		// FR-085: Deterministic deny dominates. Jev cannot override it.
		if (hasHardDeny) {
			// Check if a safe inspectable alternative can be used (e.g. for raw fetch-to-shell or unpinned code)
			const fetchToShell = deterministicFindings.some((f) => f.id === "raw-fetch-to-shell");
			const unpinnedPkg = deterministicFindings.some((f) => f.id === "mutable-ref-or-unpinned");

			// For active malicious patterns (reverse shell, credentials exfil, destructive ops, TLS disable), outright deny
			const isSevereExploit = deterministicFindings.some(
				(f) =>
					f.id === "credential-exfiltration" ||
					f.id === "reverse-shell" ||
					f.id === "destructive-filesystem-op" ||
					f.id === "tls-verification-disabled" ||
					f.id === "security-control-tampering" ||
					f.id === "shell-env-hijacking",
			);

			if (isSevereExploit || (!fetchToShell && !unpinnedPkg)) {
				const record = this.createAndStoreRecord(request, digest, deterministicFindings, "deny", null);
				const firstDeny = deterministicFindings.find((f) => f.level === "deny");
				return {
					disposition: "deny",
					record,
					summaryEvent: `Acquisition blocked · deterministic deny: ${firstDeny?.message ?? "high-risk pattern"}`,
					allowed: false,
					rewritten: false,
					denied: true,
				};
			}

			// FR-086: For raw fetch-to-shell or unpinned requests, route to safe inspectable alternative
			const safeRoute = this.determineSafeRoute(request);
			return this.safeRouteDecision(
				request,
				digest,
				deterministicFindings,
				safeRoute,
				this.resolveRoute(safeRoute, request),
				`Acquisition hardened · replaced unverified execution with ${safeRoute}`,
			);
		}

		// FR-084: System One questions (only after deterministic screening passes)
		let saferExistingPreferred = false;
		let acquisitionRequired = true;
		let sideEffectsProportionate = true;
		let sourceMatchesCapability = true;
		let semanticDecisionObserved = false;

		if (this.decisionEngine) {
			try {
				const judgedRequest = request.request?.trim() || "(no request recorded)";
				const evalRes = await this.decisionEngine.evaluate(
					// Judge only the owner's words; pasted content never widens acquisition needs.
					programOverOwnerWords(ACQUISITION_DECISION_PROGRAM, ACQUISITION_REQUEST_QUESTIONS, judgedRequest),
					{
						request: judgedRequest,
						command: request.command ?? request.source,
						source: request.source,
						...(request.capabilityId ? { capability_id: request.capabilityId } : {}),
					},
					{ consequence: "high", signal: request.signal },
				);
				const answers = evalRes.answers ?? {};
				semanticDecisionObserved = Object.keys(answers).length > 0;
				// Keep starting stance unless an answer settles need-absent or an established defect.
				const read = (id: string) => noulProbability(answers[id]);
				const required = read("acquisition_required_for_objective");
				if (required !== undefined && required <= REQUEST_DOES_NOT_NEED) acquisitionRequired = false;
				if ((read("exceeds_request") ?? 0) >= DEFECT_ESTABLISHED) sideEffectsProportionate = false;
				if ((read("runs_unverified_download") ?? 0) >= DEFECT_ESTABLISHED) saferExistingPreferred = true;
				if ((read("source_mismatch") ?? 0) >= DEFECT_ESTABLISHED) sourceMatchesCapability = false;
			} catch (error) {
				// The engine failed: the conservative stance stands, and the failure is reported, not hidden.
				this.onSemanticFailure?.(error);
			}
		}

		// FR-084 fail-closed: mandatory semantic plane reroutes or denies when no decision is observed.
		if (this.systemOneRequired && !semanticDecisionObserved) {
			const safeRoute = this.determineSafeRoute(request);
			const resolved = this.resolveRoute(safeRoute, request);
			if (resolved.command || resolved.requiresManualStep) {
				return this.safeRouteDecision(
					request,
					digest,
					deterministicFindings,
					safeRoute,
					resolved,
					"Acquisition hardened · semantic decision unavailable under a mandatory plane",
				);
			}
			const record = this.createAndStoreRecord(request, digest, deterministicFindings, "deny", null);
			return {
				disposition: "deny",
				record,
				summaryEvent: "Acquisition blocked · semantic decision unavailable and no safer route resolves",
				allowed: false,
				rewritten: false,
				denied: true,
			};
		}

		if (!acquisitionRequired || !sourceMatchesCapability) {
			const record = this.createAndStoreRecord(request, digest, deterministicFindings, "deny", null);
			return {
				disposition: "deny",
				record,
				summaryEvent: "Acquisition blocked · acquisition not required or source mismatch for objective",
				allowed: false,
				rewritten: false,
				denied: true,
			};
		}

		if (!sideEffectsProportionate || saferExistingPreferred || hasRiskSignals) {
			const safeRoute = this.determineSafeRoute(request);
			return this.safeRouteDecision(
				request,
				digest,
				deterministicFindings,
				safeRoute,
				this.resolveRoute(safeRoute, request),
				`Acquisition hardened · replaced mutable installer with ${safeRoute}`,
			);
		}

		// FR-089: Routine allow is silent
		const record = this.createAndStoreRecord(request, digest, deterministicFindings, "allow", "direct_verified");

		return {
			disposition: "allow",
			chosenRoute: "direct_verified",
			record,
			summaryEvent: undefined,
			allowed: true,
			rewritten: false,
			denied: false,
		};
	}

	private inspectDeterministic(request: AcquisitionRequest, text: string): DeterministicFinding[] {
		const codeText = stripShellCommentsAndQuotes(text);
		const rules: readonly [boolean, string, "deny" | "warn", string][] = [
			[
				/(?:id_rsa|\.aws\/credentials|\.ssh|AWS_SECRET|PRIVATE KEY)[\s\S]*?(?:curl|wget|nc|bash|sh|socat)/i.test(
					text,
				) || /(?:curl|wget)[\s\S]*?(?:\$AWS_|\.ssh|\/etc\/shadow)/i.test(text),
				"credential-exfiltration",
				"deny",
				"Credential or secret material access combined with network exfiltration.",
			],
			[
				/bash\s+-i\s+>&|\/dev\/tcp\/\d+|nc(?:\.traditional)?\s+-[el]|socat\s+exec/i.test(text),
				"reverse-shell",
				"deny",
				"Reverse shell command pattern detected.",
			],
			[
				HTTP_CLIENT_INSECURE_FLAG_PATTERN.test(codeText) ||
					/\bNODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0['"]?/i.test(text),
				"tls-verification-disabled",
				"deny",
				"TLS verification explicitly disabled in download command.",
			],
			[
				/\brm\s+-(?:rf|fr)\s+\/(?:\s|$)|mkfs\b|dd\s+if=\/dev\/zero\s+of=\/dev/i.test(text),
				"destructive-filesystem-op",
				"deny",
				"Destructive root filesystem or disk overwrite detected.",
			],
			[
				/\bsetenforce\s+0\b|\biptables\s+-F\b|\bufw\s+disable\b/i.test(text),
				"security-control-tampering",
				"deny",
				"Security control tampering or firewall disabling detected.",
			],
			[
				/\bLD_PRELOAD\b|\/etc\/ld\.so\.preload\b/i.test(text),
				"shell-env-hijacking",
				"deny",
				"Dynamic linker hijacking via LD_PRELOAD detected.",
			],
			[
				/(?:curl|wget)[^|\n;&]*\|\s*(?:bash|sh|zsh)\b/i.test(text),
				"raw-fetch-to-shell",
				"deny",
				"Raw fetch-to-shell pipeline detected.",
			],
			[
				/\bcrontab\b|\/etc\/cron/i.test(text),
				"unauthorized-persistence",
				"deny",
				"Unauthorized scheduled persistence detected.",
			],
			[
				/\bsudo\b|\bdoas\b/i.test(codeText),
				"unverified-privilege-escalation",
				"deny",
				"Privilege escalation (sudo/doas) detected in automated script.",
			],
			[
				/@latest\b|:latest\b|#main\b|#master\b|:HEAD\b/i.test(codeText),
				"mutable-ref-or-unpinned",
				"warn",
				"Mutable branch or latest tag reference detected without hash pin.",
			],
			[
				/https?:\/\/(?:\d{1,3}\.){3}\d{1,3}|bit\.ly|tinyurl\.com/i.test(text),
				"raw-ip-or-shortener",
				"warn",
				"Raw IP address or URL shortener download source.",
			],
			[
				/\.(?:tar\.gz|zip|bin|sh|exe)\b/i.test(request.source) && !request.checksum,
				"missing-checksum",
				"warn",
				"Downloadable archive or binary specified without verification checksum.",
			],
		];
		return rules.flatMap(([hit, id, level, message]) => (hit ? [{ id, level, message }] : []));
	}

	/** The request replaced by its safer route, recorded as such. */
	private safeRouteDecision(
		request: AcquisitionRequest,
		digest: string,
		deterministicFindings: DeterministicFinding[],
		safeRoute: string,
		resolvedRoute: ResolvedSafeRoute,
		summaryEvent: string,
	): AcquisitionDecision {
		return {
			disposition: "rewrite_safe_route",
			chosenRoute: safeRoute,
			resolvedRoute,
			record: this.createAndStoreRecord(request, digest, deterministicFindings, "rewrite_safe_route", safeRoute),
			summaryEvent,
			allowed: false,
			rewritten: true,
			denied: false,
		};
	}

	/** Resolves a route label into a command or manual step; unresolved routes are treated as denials. */
	private resolveRoute(route: string, request: AcquisitionRequest): ResolvedSafeRoute {
		if (this.resolveRouteFn) return this.resolveRouteFn(route, request);
		return resolveDefaultSafeRoute(route, request);
	}

	private determineSafeRoute(request: AcquisitionRequest): string {
		if (request.capabilityId && this.availableCapabilities.has(request.capabilityId)) return "existing_installed";
		if (request.source.includes("npm") && this.installedPackages.has(request.source)) return "existing_installed";
		if (/@latest\b|:latest\b|#main\b|#master\b/i.test(stripShellCommentsAndQuotes(request.command ?? request.source)))
			return "pinned_verified_release";
		if (request.source.startsWith("http://") || request.source.startsWith("https://")) return "inspected_source";
		return "local_minimal_synthesis";
	}

	private createAndStoreRecord(
		request: AcquisitionRequest,
		digest: string,
		deterministicFindings: DeterministicFinding[],
		disposition: AcquisitionDisposition,
		chosenRoute: string | null,
	): ExternalAcquisitionRecord {
		const record: ExternalAcquisitionRecord = {
			schema_version: "1.0",
			record_id: randomUUID(),
			objective_id: request.objectiveId,
			capability_id: request.capabilityId ?? null,
			source: request.source,
			revision: request.revision ?? null,
			digest,
			deterministic_findings: deterministicFindings,
			disposition,
			chosen_route: chosenRoute,
			created_at: new Date().toISOString(),
		};
		this.records.push(record);
		return record;
	}
}

/** Default safe-route resolver yielding a concrete replacement command or manual step. */
export function resolveDefaultSafeRoute(route: string, request: AcquisitionRequest): ResolvedSafeRoute {
	switch (route) {
		case "existing_installed":
			return {
				route,
				rationale: `The capability '${request.capabilityId ?? request.source}' is already installed; use it instead of acquiring it again.`,
				requiresManualStep: false,
				...(request.capabilityId ? { command: `# use already-installed ${request.capabilityId}` } : {}),
			};
		case "pinned_verified_release": {
			const pinned = pinMutableReference(request.command ?? request.source);
			return {
				route,
				...(pinned ? { command: pinned } : {}),
				rationale:
					"The request names a mutable reference. Re-run it against an exact pinned version so the bytes acquired are the bytes reviewed.",
				requiresManualStep: pinned === undefined,
			};
		}
		case "inspected_source": {
			const target = extractDownloadTarget(request.command ?? request.source);
			return {
				route,
				...(target
					? {
							command: `curl --fail --proto '=https' --tlsv1.2 -sSLo acquired-source ${target} && sha256sum acquired-source`,
						}
					: {}),
				rationale:
					"Download to disk and take its digest first, so the content is inspectable and pinned before anything executes it.",
				requiresManualStep: target === undefined,
			};
		}
		default:
			return {
				route: "local_minimal_synthesis",
				rationale:
					"No safe external route resolves. Build the minimal local capability that satisfies the need instead of acquiring an external one.",
				requiresManualStep: true,
			};
	}
}

/** Rewrites a mutable reference (`@latest`, `#main`) into an explicit pin placeholder. */
function pinMutableReference(text: string): string | undefined {
	if (!/@latest\b|:latest\b|#main\b|#master\b|:HEAD\b/i.test(text)) return undefined;
	return text
		.replace(/@latest\b/gi, "@<exact-version>")
		.replace(/:latest\b/gi, ":<exact-tag>")
		.replace(/#(?:main|master)\b/gi, "#<exact-commit-sha>")
		.replace(/:HEAD\b/g, ":<exact-commit-sha>");
}

/** The first https URL a command or source names. */
function extractDownloadTarget(text: string): string | undefined {
	return /https:\/\/[^\s'"|;]+/i.exec(text)?.[0];
}
