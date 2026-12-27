/** POSIX env-prefix, inline-shell wrapper, and printf formatting helpers for repo-tier shell policy. */
import { classifyPosixShellInvocation, type ShellOptFlag } from "../../kernel/tool-contracts/posix-shell-options.ts";
import type { ShellToken, StrippedPosixHereDocuments } from "../../kernel/tool-contracts/shell-command-parser.ts";
import { commandBasename, type EdgeOperation } from "./edge-policy.ts";
import {
	detectGitEnvHookBypass,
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

export type OptFlag = ShellOptFlag;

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
	const mode = classifyPosixShellInvocation(args);
	if (!mode || mode.shell === "fish") return undefined;
	if (mode.kind !== "inline") return mode.kind !== "query" && mode.unresolved ? { unresolved: true } : undefined;
	return {
		script: mode.script,
		shell: mode.shell,
		unresolved: mode.unresolved || Boolean(mode.readsStdin),
		...(mode.allexport !== undefined ? { allexport: mode.allexport } : {}),
		...(mode.physical !== undefined ? { physical: mode.physical } : {}),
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
	/program named by an expansion|nests (?:wrappers|command lines) deeper|eval runs text|runs an encoded command|runs commands from its input/;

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

export function isUnsafeUnjudgedShellExecution(unjudged: readonly string[]): boolean {
	return unjudged.some((u) => UNSAFE_UNJUDGED_RE.test(u));
}

const GIT_NO_VERIFY_LONG_RE = /^--no-v(?:e(?:r(?:i(?:f(?:y)?)?)?)?)?$/i;
const GIT_HOOKS_PATH_CFG_RE = /^core\.hookspath\s*(?:=|$)/i;
const GIT_HOOK_SPECS: Record<string, readonly [boolean, string, string, string, string]> = {
	commit: [
		true,
		"mFCct",
		"Su",
		"message file reuse-message reedit-message template author date fixup squash trailer pathspec-from-file cleanup",
		"all amend allow-empty allow-empty-message branch dry-run edit gpg-sign include interactive long no-edit no-gpg-sign no-post-rewrite no-status no-verify null only patch porcelain quiet reedit reset-author short signoff staged status untracked-files verbose verify",
	],
	am: [
		true,
		"pC",
		"S",
		"directory exclude include whitespace patch-format quoted-cr empty",
		"3way abort allow-empty committer-date-is-author-date continue gpg-sign ignore-date ignore-space-change interactive keep keep-cr keep-non-patch message-id no-gpg-sign no-scissors no-verify quiet reject resolved scissors show-current-patch signoff skip utf8",
	],
	merge: [
		false,
		"mFsX",
		"S",
		"message file strategy strategy-option into-name cleanup",
		"abort allow-unrelated-histories autocommit commit continue edit ff ff-only gpg-sign log no-commit no-edit no-ff no-gpg-sign no-log no-overwrite-ignore no-progress no-rerere-autoupdate no-squash no-stat no-summary no-verify overwrite-ignore progress quiet quit rerere-autoupdate signoff squash stat summary verbose verify verify-signatures",
	],
	push: [
		false,
		"o",
		"",
		"repo receive-pack exec push-option",
		"all atomic delete dry-run follow-tags force force-if-includes force-with-lease ipv4 ipv6 mirror no-atomic no-force-if-includes no-force-with-lease no-recurse-submodules no-signed no-thin no-verify porcelain progress prune quiet set-upstream signed tags thin verbose verify",
	],
	rebase: [
		false,
		"sXCx",
		"S",
		"onto strategy strategy-option exec empty",
		"abort apply autostash committer-date-is-author-date continue edit-todo force-rebase fork-point gpg-sign ignore-date ignore-whitespace interactive keep-base keep-empty merge no-autostash no-ff no-fork-point no-gpg-sign no-keep-empty no-reapply-cherry-picks no-rerere-autoupdate no-stat no-verify quiet quit reapply-cherry-picks rebase-merges rerere-autoupdate reset-author-date root show-current-patch signoff skip stat update-refs verbose verify",
	],
	"cherry-pick": [
		false,
		"msX",
		"S",
		"mainline strategy strategy-option cleanup",
		"abort allow-empty allow-empty-message continue edit ff gpg-sign keep-redundant-commits no-commit no-gpg-sign no-rerere-autoupdate no-verify quit rerere-autoupdate signoff skip",
	],
};

export function detectGitHookBypass(
	args: readonly ExpandedShellArg[],
	parsed: { subcommand: string; rest: string[] },
	shellVars: ReadonlyShellVarMap,
	envCleared = false,
): string | undefined {
	const subIdx = args.length - 1 - parsed.rest.length;
	for (let i = 1; i < subIdx; i++) {
		const arg = args[i]!.value;
		const cfg =
			arg === "-c" || arg === "--config-env"
				? args[++i]?.value
				: arg.startsWith("-c") && arg.length > 2
					? arg.slice(2)
					: arg.startsWith("--config-env=")
						? arg.slice(13)
						: undefined;
		if (!cfg && GIT_GLOBAL_SKIP_OPTS.has(arg) && args[++i]?.maySplit) return `passes splitting argument to ${arg}`;
		if (cfg && GIT_HOOKS_PATH_CFG_RE.test(cfg.trim())) return "overrides core.hooksPath via git config flag";
	}
	const envBypass = detectGitEnvHookBypass(shellVars, envCleared);
	if (envBypass) return envBypass;
	const spec = Object.hasOwn(GIT_HOOK_SPECS, parsed.subcommand) ? GIT_HOOK_SPECS[parsed.subcommand] : undefined;
	if (!spec) return undefined;
	const [shortN, shortReq, shortOpt, longList, boolLongList] = spec;
	const valueLongs = longList.split(" ");
	const allLongs = [...valueLongs, ...boolLongList.split(" ")];
	const takesValue = (name: string) => {
		const matches = allLongs.filter((o) => o.startsWith(name));
		return valueLongs.includes(name) || (matches.length === 1 && valueLongs.includes(matches[0]!));
	};
	const restArgs = args.slice(subIdx + 1);
	for (let i = 0; i < restArgs.length; i++) {
		const argObj = restArgs[i]!;
		const arg = argObj.value;
		if (arg === "--" && !argObj.unresolved) break;
		if (argObj.unresolved) {
			if (!argObj.maySplit && arg.startsWith("--")) {
				const eq = arg.indexOf("=");
				const name = eq > 2 ? arg.slice(2, eq) : "";
				if (name && !name.includes("$?") && takesValue(name)) continue;
			}
			return "runs git hook-bearing command with unresolved option argument";
		}
		if (GIT_NO_VERIFY_LONG_RE.test(arg)) return `bypasses git hooks via ${arg}`;
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
			if (name && eq < 0 && takesValue(name)) {
				if (restArgs[i + 1]?.maySplit) return `passes splitting argument to ${arg}`;
				i++;
			}
			continue;
		}
		if (!arg.startsWith("-") || arg.length < 2) continue;
		for (let j = 1; j < arg.length; j++) {
			const ch = arg[j]!;
			if (shortN && ch === "n") return "bypasses git hooks via -n";
			if (shortReq.includes(ch)) {
				if (j === arg.length - 1) {
					if (restArgs[i + 1]?.maySplit) return `passes splitting argument to -${ch}`;
					i++;
				}
				break;
			}
			if (shortOpt.includes(ch)) break;
		}
	}
	return undefined;
}
