/** POSIX env-prefix, inline-shell wrapper, and printf formatting helpers for repo-tier shell policy. */
import type { ShellToken, StrippedPosixHereDocuments } from "../../kernel/tool-contracts/shell-command-parser.ts";
import { commandBasename, type EdgeOperation } from "./edge-policy.ts";
import {
	type ExpandedShellArg,
	poisonVarMap,
	type ReadonlyShellVarMap,
	resolveEnvDir,
	SHELL_PREFIX_ASSIGN_RE,
	type ShellVarMap,
	setBinding,
	stripPosixLineContinuations,
	toExpandedArg,
	UNKNOWN_CWD,
	UNRESOLVED_SHELL_VALUE,
	unknownBinding,
	unsetBinding,
} from "./repo-tier-shell-vars.ts";

export type OptFlag = boolean | "unknown";

export const GIT_GLOBAL_SKIP_OPTS = new Set(
	"-C --git-dir --work-tree --namespace --exec-path --attr-source".split(" "),
);
const FIND_SAFE_VALUE_PREDS = new Set(
	"-name -iname -path -ipath -wholename -iwholename -regex -iregex -type -maxdepth -mindepth -mtime -mmin -size -user -group -perm -newer".split(
		" ",
	),
);
const PUBLISH_TOOLS = new Set(["npm", "pnpm", "yarn", "cargo", "twine", "docker"]);
const DEPLOY_TOOLS = new Set(["wrangler", "fly", "flyctl", "terraform", "kubectl", "helm", "vercel", "netlify"]);

const PRINTF_INT_RE = /^[ \t\n\r\v\f]*([+-]?)(?:0[xX]([0-9a-fA-F]+)|0([0-7]*)|([1-9]\d*))$/;

function splitEnvSplitString(raw: string): string[] | undefined {
	const words: string[] = [];
	let [word, hasWord, quote] = ["", false, "" as "" | "'" | '"'];
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (quote === "'") {
			if (ch === "'") quote = "";
			else if (ch === "\\" && (raw[i + 1] === "'" || raw[i + 1] === "\\")) word += raw[++i]!;
			else if (ch === "\\") return undefined;
			else word += ch;
		} else if (quote === '"') {
			if (ch === '"') quote = "";
			else if (ch === "$") return undefined;
			else if (ch === "\\") {
				const n = raw[++i];
				if (n === "_") word += " ";
				else if (n === '"' || n === "\\" || n === "#" || n === " ") word += n;
				else return undefined;
			} else word += ch;
		} else if (/\s/.test(ch)) {
			if (hasWord) words.push(word);
			[word, hasWord] = ["", false];
		} else if (ch === "'" || ch === '"') [quote, hasWord] = [ch, true];
		else if (ch === "$" || ch === "#") return undefined;
		else if (ch === "\\") {
			const n = raw[++i];
			if (n === "_") {
				if (hasWord) words.push(word);
				[word, hasWord] = ["", false];
			} else if (n === "'" || n === '"' || n === "\\" || n === "#" || n === " ") [word, hasWord] = [word + n, true];
			else return undefined;
		} else [word, hasWord] = [word + ch, true];
	}
	return quote ? undefined : hasWord ? [...words, word] : words;
}

export type PeeledEnv =
	| { argv: ExpandedShellArg[]; vars: ShellVarMap; cwd: string; envCleared: boolean }
	| { unreadable: true };

export function peelEnvPrefix(
	args: readonly ExpandedShellArg[],
	baseVars: ReadonlyShellVarMap,
	baseCwd: string,
	baseCleared = false,
): PeeledEnv | undefined {
	let [cur, vars, cwd, cleared, splitCount] = [
		[...args],
		undefined as ShellVarMap | undefined,
		baseCwd,
		baseCleared,
		0,
	];
	while (cur.length > 0 && !cur[0]!.unresolved && commandBasename(cur[0]!.value) === "env") {
		const next: ShellVarMap = new Map(vars ?? baseVars);
		let [nextCwd, nextCleared, i, optsDone] = [cwd, cleared, 1, false];
		for (; i < cur.length; i++) {
			const arg = cur[i]!;
			const a = arg.value;
			if (!optsDone) {
				if (arg.unresolved) return { unreadable: true };
				if (a === "--") optsDone = true;
				else if (a === "-" || a === "-i" || a === "--ignore-environment") [nextCleared] = [true, next.clear()];
				else if (a === "-C" || a === "--chdir" || a.startsWith("--chdir=")) {
					const valArg = a.startsWith("--chdir=") ? { ...arg, value: a.slice(8) } : cur[++i];
					if (valArg?.maySplit) return { unreadable: true };
					nextCwd = !valArg || valArg.unresolved ? UNKNOWN_CWD : resolveEnvDir(nextCwd, valArg.value);
				} else if (a === "-u" || a === "--unset" || a.startsWith("--unset=")) {
					const valArg = a.startsWith("--unset=") ? { ...arg, value: a.slice(8) } : cur[++i];
					if (valArg?.maySplit) return { unreadable: true };
					if (!valArg || valArg.unresolved) poisonVarMap(next);
					else next.set(valArg.value, unsetBinding(false));
				} else if (a === "-S" || a === "--split-string" || a.startsWith("-S") || a.startsWith("--split-string=")) {
					if (++splitCount > 4) return { unreadable: true };
					const separate = a === "-S" || a === "--split-string";
					const valArg = separate ? cur[i + 1] : { ...arg, value: a.startsWith("-S") ? a.slice(2) : a.slice(15) };
					const splitWords = !valArg || valArg.unresolved ? undefined : splitEnvSplitString(valArg.value);
					if (!splitWords) return { unreadable: true };
					cur = [...cur.slice(0, i), ...splitWords.map(toExpandedArg), ...cur.slice(i + (separate ? 2 : 1))];
					i--;
				} else if (a.startsWith("-")) return { unreadable: true };
				else optsDone = true;
				if (!optsDone || a === "--") continue;
			}
			const rawAssign =
				arg.raw !== undefined ? SHELL_PREFIX_ASSIGN_RE.exec(stripPosixLineContinuations(arg.raw)) : null;
			if (arg.unresolved) {
				if (rawAssign && !arg.maySplit) next.set(rawAssign[1]!, unknownBinding(true));
				else return { unreadable: true };
				continue;
			}
			const eq = a.indexOf("=");
			if (eq <= 0) break;
			next.set(a.slice(0, eq), setBinding(a.slice(eq + 1), true));
		}
		if (i >= cur.length) return undefined;
		[cur, vars, cwd, cleared] = [cur.slice(i), next, nextCwd, nextCleared];
	}
	return vars ? { argv: cur, vars, cwd, envCleared: cleared } : undefined;
}

export type InlineScriptResult =
	| { script: string; shell: string; unresolved: boolean; allexport?: OptFlag; physical?: OptFlag }
	| { unresolved: true }
	| undefined;

export function posixShellInlineScript(args: readonly ExpandedShellArg[]): InlineScriptResult {
	const shell = commandBasename(args[0]?.value ?? "");
	if (args[0]?.unresolved || !/^(?:sh|bash|dash|ash|zsh|ksh|mksh)$/.test(shell)) return undefined;
	let [sawC, optUnresolved, i] = [false, false, 1];
	let allexport: OptFlag | undefined;
	let physical: OptFlag | undefined;
	for (; i < args.length; i++) {
		const a = args[i]!;
		if (a.unresolved) {
			optUnresolved = true;
			if (sawC) break;
			[allexport, physical] = ["unknown", "unknown"];
			continue;
		}
		const v = a.value;
		if (v === "--" || v === "-") {
			i++;
			break;
		}
		if (v === "--rcfile" || v === "--init-file") {
			if (args[++i]?.unresolved) optUnresolved = true;
		} else if (/^[-+][A-Za-z]+$/.test(v)) {
			if (v === "-s" && !sawC) return optUnresolved ? { unresolved: true } : undefined;
			const on = v[0] === "-";
			for (let k = 1; k < v.length; k++) {
				const ch = v[k]!;
				if (on && ch === "c") sawC = true;
				else if (ch === "a") allexport = on;
				else if (ch === "P") physical = on;
				else if (ch === "o" || ch === "O") {
					const inline = v.slice(k + 1);
					const optArg = inline ? undefined : args[++i];
					if (optArg?.unresolved) {
						optUnresolved = true;
						if (ch === "o") [allexport, physical] = ["unknown", "unknown"];
					} else if (ch === "o") {
						const opt = inline || optArg?.value;
						if (opt === "allexport") allexport = on;
						else if (opt === "physical") physical = on;
					}
					break;
				}
			}
		} else if (!v.startsWith("--")) break;
	}
	if (!sawC) return optUnresolved ? { unresolved: true } : undefined;
	return {
		script: args[i]?.value ?? "",
		shell,
		unresolved: optUnresolved || Boolean(args[i]?.unresolved),
		...(allexport !== undefined ? { allexport } : {}),
		...(physical !== undefined ? { physical } : {}),
	};
}

export function reconstructSimplePrintf(fmt: ExpandedShellArg, vals: readonly ExpandedShellArg[]): string | undefined {
	if (fmt.unresolved || fmt.value.includes("\\") || vals.some((v) => v.unresolved || v.maySplit)) return undefined;
	let [out, idx] = ["", 0];
	do {
		const startIdx = idx;
		for (let i = 0; i < fmt.value.length; i++) {
			if (fmt.value[i] !== "%") out += fmt.value[i];
			else {
				const sp = fmt.value[++i];
				if (sp === "%") out += "%";
				else if (sp === "s") out += vals[idx++]?.value ?? "";
				else if (sp === "d" || sp === "i" || sp === "u") {
					const v = vals[idx++]?.value || "0";
					const m = v.length <= 64 ? PRINTF_INT_RE.exec(v) : null;
					if (!m) return undefined;
					const mag = BigInt(m[2] ? `0x${m[2]}` : m[3] !== undefined ? `0o${m[3] || 0}` : m[4]!);
					const n = m[1] === "-" ? -mag : mag;
					if (sp === "u" ? n < 0n || n >= 1n << 64n : n < -(1n << 63n) || n >= 1n << 63n) return undefined;
					out += n.toString();
				} else return undefined;
			}
		}
		if (idx === startIdx) break;
	} while (idx < vals.length);
	return out;
}

export type PeeledBuiltinWrapper =
	| { kind: "run"; args: ExpandedShellArg[] }
	| { kind: "noop" }
	| { kind: "unresolved"; reason: string };

export function peelInProcessBuiltinWrappers(args: readonly ExpandedShellArg[]): PeeledBuiltinWrapper {
	let cur = [...args];
	for (let hop = 0; hop < 16 && cur.length > 0; hop++) {
		const head = cur[0]!;
		if (head.unresolved || (head.value !== "command" && head.value !== "builtin")) return { kind: "run", args: cur };
		if (head.value === "command") {
			let [i, isQuery] = [1, false];
			for (; i < cur.length; i++) {
				const a = cur[i]!;
				if (a.unresolved) return { kind: "unresolved", reason: "command wrapper has unresolved option" };
				if (a.value === "--") {
					i++;
					break;
				}
				if (/^-[pVv]+$/.test(a.value)) isQuery ||= /[vV]/.test(a.value);
				else if (a.value.startsWith("-") && a.value !== "-")
					return { kind: "unresolved", reason: "unrecognized command option" };
				else break;
			}
			if (isQuery || i >= cur.length) return { kind: "noop" };
			cur = cur.slice(i);
		} else {
			let i = 1;
			const a = cur[i];
			if (a?.unresolved) return { kind: "unresolved", reason: "builtin wrapper has unresolved option" };
			if (a?.value === "--") i++;
			else if (a?.value.startsWith("-") && a.value !== "-")
				return { kind: "unresolved", reason: "unrecognized builtin option" };
			if (i >= cur.length) return { kind: "noop" };
			cur = cur.slice(i);
		}
	}
	return { kind: "unresolved", reason: "nested in-process wrapper depth exceeded" };
}

const isSafeUnresolvedGitConfig = (arg: ExpandedShellArg, inlinePrefixLen: number): boolean => {
	if (arg.maySplit) return false;
	const eq = arg.value.indexOf("=", inlinePrefixLen);
	if (eq <= inlinePrefixLen) return false;
	const key = arg.value.slice(inlinePrefixLen, eq).trim().toLowerCase();
	return !key.includes(UNRESOLVED_SHELL_VALUE) && key !== "core.hookspath" && !key.startsWith("alias.");
};

export function classifyUnresolvedSecurityArgs(
	tool: string,
	args: readonly ExpandedShellArg[],
	repoTier: string,
	deleteTools: ReadonlySet<string>,
	gitWorktreeDiscardSubcmds: ReadonlySet<string>,
): Array<{ class: EdgeOperation["class"]; reason: string }> {
	const out: Array<{ class: EdgeOperation["class"]; reason: string }> = [];
	const push = (cls: EdgeOperation["class"], reason: string) => out.push({ class: cls, reason });
	const rest = args.slice(1);
	if (tool === "git") {
		let subIdx = -1;
		for (let i = 0; i < rest.length; i++) {
			const a = rest[i]!;
			if (a.unresolved) {
				push("settings.authority", "executes git with unresolved global option or subcommand");
				return out;
			}
			if (a.value === "-c" || a.value === "--config-env") {
				const cfg = rest[++i];
				if (cfg?.unresolved && !isSafeUnresolvedGitConfig(cfg, 0))
					push("settings.authority", "overrides git config with unresolved value");
			} else if (GIT_GLOBAL_SKIP_OPTS.has(a.value)) {
				if (rest[++i]?.maySplit) push("settings.authority", `passes splitting argument to ${a.value}`);
			} else if (!a.value.startsWith("-")) {
				subIdx = i;
				break;
			}
		}
		if (subIdx < 0) return out;
		const [sub, gitRest] = [rest[subIdx]!.value, rest.slice(subIdx + 1)];
		if (sub === "push" && gitRest.some((a) => a.unresolved))
			push("git.publish", "runs git push with unresolved argument");
		else if (sub === "tag") {
			let [isList, pastDash] = [false, false];
			for (const a of gitRest) {
				if (!pastDash && a.value === "--") pastDash = true;
				else if (!pastDash && /^-(?:l|-list)$/.test(a.value)) isList = true;
				else if (a.unresolved && !(isList && pastDash && !a.maySplit)) {
					push("git.publish", "runs git tag with unresolved argument");
					break;
				}
			}
		} else if (repoTier !== "personal" && gitWorktreeDiscardSubcmds.has(sub) && gitRest.some((a) => a.unresolved))
			push("destructive.fs", `runs git ${sub} with unresolved argument in a ${repoTier} repository`);
		return out;
	}
	if (deleteTools.has(tool) && rest.some((a) => a.unresolved)) {
		push("destructive.fs", `runs ${tool} with unresolved argument`);
		return out;
	}
	if (tool === "find") {
		const hasDelete = rest.some((a) => a.value === "-delete");
		for (let i = 0; i < rest.length; i++) {
			const a = rest[i]!;
			if (!a.unresolved) {
				if (!hasDelete && FIND_SAFE_VALUE_PREDS.has(a.value) && rest[i + 1] && !rest[i + 1]!.maySplit) i++;
				continue;
			}
			push(
				"destructive.fs",
				hasDelete ? "deletes via find with unresolved argument" : "runs find with unresolved argument",
			);
			break;
		}
		return out;
	}
	if (tool === "gh") {
		const [topic, verb] = rest.filter((a) => !a.value.startsWith("-") || a.unresolved);
		if (!topic || topic.unresolved) push("package.publish", "runs gh with unresolved topic");
		else if (topic.value === "release" && (!verb || verb.unresolved || rest.some((a) => a.maySplit)))
			push("package.publish", "runs gh release with unresolved argument");
		else if (
			repoTier !== "personal" &&
			(verb?.unresolved || (topic.value === "api" && rest.some((a) => a.unresolved)))
		)
			push("forge.write", `runs gh with unresolved argument in a ${repoTier} repository`);
		return out;
	}
	if (tool === "chmod" && rest.some((a) => a.maySplit || (a.unresolved && a !== rest[rest.length - 1]))) {
		push("settings.authority", "runs chmod with unresolved mode or splitting argument");
		return out;
	}
	if (PUBLISH_TOOLS.has(tool)) {
		const first = rest.find((a) => !a.value.startsWith("-") || a.unresolved);
		if (
			first?.unresolved ||
			rest.some((a, idx) => a.maySplit && (!first || idx <= rest.indexOf(first))) ||
			(tool === "docker" && first?.value === "buildx" && rest.some((a) => a.unresolved && a.value.startsWith("-")))
		)
			push("package.publish", `runs ${tool} with unresolved subcommand or flag`);
		return out;
	}
	if (DEPLOY_TOOLS.has(tool)) {
		const first = rest.find((a) => !a.value.startsWith("-") || a.unresolved);
		if (
			first?.unresolved ||
			((tool === "vercel" || tool === "netlify") && rest.some((a) => a.unresolved && a.value.startsWith("-")))
		)
			push("operation.irreversible", `runs ${tool} with unresolved subcommand or flag`);
	}
	return out;
}

const UNSAFE_UNJUDGED_RE =
	/program named by an expansion|nests (?:wrappers|command lines) deeper|eval runs text|runs an encoded command/;

export function isGitWorktreeDiscard(subcommand: string, rest: readonly string[]): boolean {
	const options = rest.filter((token) => token.startsWith("-")).map((token) => token.toLowerCase());
	const args = rest.filter((token) => !token.startsWith("-"));
	switch (subcommand) {
		case "reset":
			return options.includes("--hard") || options.includes("--merge");
		case "clean":
			return options.some((opt) => opt === "--force" || /^-[a-z]*f/.test(opt));
		case "checkout":
			return rest.includes("--") || (args.length > 0 && args.every((t) => t === "."));
		case "restore":
			return args.length > 0 && !options.some((opt) => opt === "--staged" || opt === "-s");
		case "stash":
			return ["push", "save", "drop", "clear"].includes(args[0]?.toLowerCase() ?? "push");
		default:
			return false;
	}
}

export function hereDocPrepassIssue(stripped: StrippedPosixHereDocuments): string | undefined {
	return (
		stripped.unresolvedReason ?? (stripped.unclosed ? "Shell command contains an unclosed here-document." : undefined)
	);
}

export function mapHereDocTargets(
	tokens: readonly ShellToken[],
	bodies: readonly (string | null)[] | undefined,
): Map<ShellToken, string> | "mismatch" | undefined {
	if (!bodies?.length) return undefined;
	const map = new Map<ShellToken, string>();
	let idx = 0;
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (token.kind !== "redirect" || !/^\d*<<-?$/u.test(token.value)) continue;
		const target = tokens[i + 1];
		if (target?.kind !== "arg" || idx >= bodies.length) return "mismatch";
		const body = bodies[idx++];
		if (body !== null && body !== undefined) map.set(target, body);
		i++;
	}
	return idx === bodies.length ? map : "mismatch";
}

function isShellQueryOnly(args: readonly ExpandedShellArg[]): boolean {
	for (const a of args.slice(1)) {
		if (a.unresolved || a.value === "-s" || a.value === "--") return false;
		if (/^(?:--version|--help)$/u.test(a.value)) return true;
	}
	return false;
}

export function isUnsafeUnjudgedShellExecution(
	unjudged: readonly string[],
	args: readonly ExpandedShellArg[],
): boolean {
	return unjudged.some(
		(u) => UNSAFE_UNJUDGED_RE.test(u) || (u.includes("runs commands from its input") && !isShellQueryOnly(args)),
	);
}
