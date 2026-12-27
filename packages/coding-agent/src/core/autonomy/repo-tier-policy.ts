/** Repo-aware Tier 1 / Tier 2 approval policy from `<agentDir>/repo-tiers.json` or explicit `edge.repoTier`. */
import { readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import nodePath from "node:path";
import { lexShellCommand } from "../../kernel/git-shell-lexer.ts";
import type { BeforeToolCallResult } from "../../kernel/index.ts";
import type { RepoTier, RepoTierOverride, RepoTierRule, RepoTiersManifest } from "../../kernel/l2a-policy-ports.ts";
import { getL2bRuntimePort } from "../../kernel/l2b-runtime-ports.ts";
import {
	findRepositoryGitDirectory,
	physicalPathSync,
	readCommonGitDir,
	safeRealpathSync,
} from "../../kernel/path-scope.ts";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import { argvExecutions, parseGitInlineAlias } from "../../kernel/tool-contracts/read-only-shell-policy.ts";
import {
	parseShellCompound,
	type ShellCompoundNode,
	type ShellToken,
	stripPosixHereDocumentBodies,
	tokenizeShellCommand,
} from "../../kernel/tool-contracts/shell-command-parser.ts";
import { normalizeSlashes, pathContains } from "../../kernel/utils/paths.ts";
import type { OwnerRulePolicy } from "../project-rules/durable-owner-rules.ts";
import { configFile, REPO_TIERS_FILE_NAME } from "../storage/agent-paths.ts";
import { expandPath } from "../util/path-utils.ts";
import {
	commandBasename,
	type EdgeGrantView,
	type EdgeOperation,
	edgeGrantGuidance,
	extractToolShellArgvs,
	GH_READ_ONLY,
	githubOperands,
	gitInvocation,
	isEdgeOperationGranted,
	isPackagePublication,
	type ProtectedWritePaths,
} from "./edge-policy.ts";
import { thirdPartyProtectedWritePaths } from "./lane-private-paths.ts";
import type { LocalTestPermission, WorkerTestCaller } from "./local-test-permission.ts";
import {
	applyArithAssignMutations,
	applyPwdChange,
	applyShellDeclBuiltin,
	applyShellPrefixes,
	applyWordExpansionsInOrder,
	assignShellWalkState,
	cloneShellWalkState,
	copyShellWalkSetsInto,
	dropTouchedVars,
	initInlineShellState,
	mergeNamerefs,
	mergeShellWalkStates,
	peelEnvPrefix,
	poisonShellWalkState,
	posixShellInlineScript,
	runMapfileCallback,
	type ShellWalkState,
	shellWalkSetsChanged,
	type WordExpansionHooks,
} from "./repo-tier-shell-decl.ts";
import {
	applyDirectoryChange,
	applySetOptions,
	buildCommandEnvVars,
	classifyUnresolvedSecurityArgs,
	detectGitEnvHookBypass,
	type ExpandedShellArg,
	expandCallerPosixWords,
	expandTildeRaw,
	findDeleteRoots,
	GIT_GLOBAL_SKIP_OPTS,
	isDriveRelativePath,
	isFullyAbsolutePath,
	isTempOrScratchPath,
	peelInProcessBuiltinWrappers,
	quotePosixArg,
	type ReadonlyShellVarMap,
	resolveEnvDir,
	splitShellPrefixTokens,
	toExpandedArg,
	UNKNOWN_CWD,
} from "./repo-tier-shell-vars.ts";
import { createLocalTestExecutionChecker } from "./test-execution-guard.ts";

export type { RepoTier, RepoTierOverride, RepoTierRule, RepoTiersManifest };

const REPO_TIERS = new Set<RepoTier>(["personal", "shared", "client"]);
export const isRepoTier = (v: unknown): v is RepoTier => typeof v === "string" && REPO_TIERS.has(v as RepoTier);
let cachedManifest:
	| { path: string; mtimeMs: number; size: number; manifest: RepoTiersManifest | undefined }
	| undefined;
function expandRepoPatternPath(pattern: string): string {
	const t = pattern.trim();
	if (t === "~") return normalizeSlashes(homedir());
	return normalizeSlashes(t.startsWith("~/") || t.startsWith("~\\") ? nodePath.join(homedir(), t.slice(2)) : t);
}
function compilePatternRegex(pattern: string, isPath: boolean): RegExp {
	let normalized = isPath ? expandRepoPatternPath(pattern) : pattern.trim();
	const coversBase = normalized.endsWith("/**");
	if (coversBase) normalized = normalized.slice(0, -3);
	let regex = "^";
	for (let i = 0; i < normalized.length; i++) {
		const ch = normalized[i]!;
		if (ch === "*") {
			if (normalized[i + 1] === "*") {
				regex += normalized[i + 2] === "/" ? "(?:.*/)?" : ".*";
				i += normalized[i + 2] === "/" ? 2 : 1;
			} else regex += isPath ? "[^/]*" : ".*";
		} else if (ch === "?") regex += isPath ? "[^/]" : ".";
		else if (ch === "[" && normalized.indexOf("]", i + 1) > i) {
			const end = normalized.indexOf("]", i + 1);
			regex += normalized.slice(i, end + 1);
			i = end;
		} else regex += ch.replace(/[.+^${}()|\\]/g, "\\$&");
	}
	return new RegExp(`${regex}${coversBase ? "(?:/.*)?$" : "$"}`, "i");
}
function globMatches(pattern: string, candidate: string, isPath: boolean): boolean {
	return compilePatternRegex(pattern, isPath).test(isPath ? normalizeSlashes(candidate) : candidate);
}
function pathPrefixMatches(basePath: string, candidatePath: string): boolean {
	const exp = expandRepoPatternPath(basePath).replace(/\/+$/, "").toLowerCase();
	const norm = normalizeSlashes(candidatePath).replace(/\/+$/, "").toLowerCase();
	return norm === exp || norm.startsWith(`${exp}/`);
}
function isValidManifest(raw: unknown): raw is RepoTiersManifest {
	if (!raw || typeof raw !== "object") return false;
	const c = raw as Record<string, unknown>;
	return c.schemaVersion === 1 && isRepoTier(c.defaultTier) && Array.isArray(c.rules) && Array.isArray(c.overrides);
}
/** Load and stat-cache `<agentDir>/repo-tiers.json`; returns undefined when absent or malformed. */
export function loadRepoTiersManifest(agentDir: string): RepoTiersManifest | undefined {
	const filePath = configFile(agentDir, REPO_TIERS_FILE_NAME);
	try {
		const stat = statSync(filePath);
		const c = cachedManifest;
		if (c && c.path === filePath && c.mtimeMs === stat.mtimeMs && c.size === stat.size) return c.manifest;
		const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
		const manifest = isValidManifest(parsed) ? parsed : undefined;
		cachedManifest = { path: filePath, mtimeMs: stat.mtimeMs, size: stat.size, manifest };
		return manifest;
	} catch {
		return undefined;
	}
}
function parseRemoteUrlsFromGitConfig(configText: string): string[] {
	const urls: string[] = [];
	let inRemote = false;
	for (const rawLine of configText.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#") || line.startsWith(";")) continue;
		if (line.startsWith("[")) {
			inRemote = /^\[remote\s+"[^"]+"\]$/i.test(line);
			continue;
		}
		if (!inRemote) continue;
		const match = /^url\s*=\s*(.+)$/i.exec(line);
		if (match?.[1]) urls.push(match[1].trim());
	}
	return urls;
}
/** Read git remote URLs via pure filesystem walk (supports standard repos and git worktrees). */
export function readGitRemoteUrls(cwd: string): string[] {
	const gitDir = findRepositoryGitDirectory(cwd, "readable")?.gitDir;
	if (!gitDir) return [];
	const candidates = [gitDir];
	try {
		const common = readCommonGitDir(gitDir);
		if (common && common !== gitDir) candidates.push(common);
	} catch {}
	const urls = new Set<string>();
	for (const dir of candidates) {
		try {
			for (const url of parseRemoteUrlsFromGitConfig(readFileSync(nodePath.join(dir, "config"), "utf8")))
				urls.add(url);
		} catch {}
	}
	return [...urls];
}
function ruleMatches(rule: RepoTierRule, cwd: string, remotes: readonly string[]): boolean {
	return (
		rule.matchPaths?.some((p) => globMatches(p, cwd, true)) === true ||
		rule.matchRemotes?.some((p) => remotes.some((r) => globMatches(p, r, false))) === true
	);
}
/** Resolve effective repo trust tier for `cwd`, or `undefined` when unconfigured. */
export function resolveRepoTier(input: {
	cwd: string;
	agentDir: string;
	explicitTier?: RepoTier;
	remotes?: readonly string[];
}): RepoTier | undefined {
	if (input.explicitTier) return input.explicitTier;
	const manifest = loadRepoTiersManifest(input.agentDir);
	if (!manifest) return undefined;
	const resolvedCwd = nodePath.resolve(input.cwd);
	const remotes = input.remotes ?? readGitRemoteUrls(resolvedCwd);
	const order =
		manifest.precedence.length > 0
			? manifest.precedence
			: ["overrides", "client", "shared", "personal", "defaultTier"];
	for (const slot of order) {
		if (slot === "overrides") {
			let bestMatch: { tier: RepoTier; length: number } | undefined;
			for (const override of manifest.overrides) {
				if (!pathPrefixMatches(override.path, resolvedCwd)) continue;
				const len = expandRepoPatternPath(override.path).length;
				if (!bestMatch || len > bestMatch.length) bestMatch = { tier: override.tier, length: len };
			}
			if (bestMatch) return bestMatch.tier;
			continue;
		}
		if (slot === "defaultTier") return manifest.defaultTier;
		for (const rule of manifest.rules) if (rule.tier === slot && ruleMatches(rule, resolvedCwd, remotes)) return slot;
	}
	return manifest.defaultTier;
}
const SECRET_FILE_BASENAMES = new Set([".npmrc", ".pypirc", "auth.json", "id_rsa", "id_ed25519", "id_ecdsa"]);
const AUTHORITY_FILENAMES = new Set(["settings.json", REPO_TIERS_FILE_NAME, "auth.json"]);
const DEPLOY_SUBCOMMANDS_RE =
	/^(?:wrangler:(?:deploy|publish)|fly(?:ctl)?:deploy|terraform:(?:apply|destroy)|kubectl:(?:apply|delete)|helm:(?:install|upgrade|uninstall))$/;
const EXTRA_GH_RO_RE =
	/^(?:extension:browse|(?:gpg-key|org|secret|ssh-key):list|project:(?:field-list|item-list|list|view)|release:verify(?:-asset)?|ruleset:(?:check|list|view))$/;
const GIT_TAG_READ_ONLY_RE = /^-(?:l|v|-(?:list|verify|(?:no-)?(?:contains|merged)|points-at))$/;
const GIT_NO_VERIFY_LONG_RE = /^--no-v(?:e(?:r(?:i(?:f(?:y)?)?)?)?)?$/i;
const GIT_HOOKS_PATH_CFG_RE = /^core\.hookspath\s*(?:=|$)/i;
const GIT_WORKTREE_DISCARD_SUBCMDS = new Set(["reset", "clean", "checkout", "restore", "stash"]);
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
const UNSAFE_UNJUDGED_RE =
	/program named by an expansion|nests (?:wrappers|command lines) deeper|eval runs text|runs an encoded command/;
const normalizeArgs = (seg: readonly (ExpandedShellArg | string)[]): ExpandedShellArg[] =>
	seg.map((a) => (typeof a === "string" ? toExpandedArg(a) : a));
const DELETE_TOOLS = new Set(["rm", "unlink", "shred", "remove-item", "ri", "del", "erase", "rd", "rmdir"]);
function detectGitHookBypass(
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
		if (!cfg && GIT_GLOBAL_SKIP_OPTS.has(arg)) {
			if (args[++i]?.maySplit) return `passes splitting argument to ${arg}`;
		}
		if (cfg && GIT_HOOKS_PATH_CFG_RE.test(cfg.trim())) return "overrides core.hooksPath via git config flag";
	}
	const envBypass = detectGitEnvHookBypass(shellVars, envCleared);
	if (envBypass) return envBypass;
	const spec = Object.hasOwn(GIT_HOOK_SPECS, parsed.subcommand) ? GIT_HOOK_SPECS[parsed.subcommand] : undefined;
	if (!spec) return undefined;
	const [shortN, shortReq, shortOpt, longList, boolLongList] = spec;
	const restArgs = args.slice(subIdx + 1);
	for (let i = 0; i < restArgs.length; i++) {
		const argObj = restArgs[i]!;
		const arg = argObj.value;
		if (arg === "--" && !argObj.unresolved) break;
		if (argObj.unresolved) {
			if (!argObj.maySplit && arg.startsWith("--")) {
				const eq = arg.indexOf("=");
				const name = eq > 2 ? arg.slice(2, eq) : "";
				const valueLongs = longList.split(" ");
				const matches = name ? [...valueLongs, ...boolLongList.split(" ")].filter((o) => o.startsWith(name)) : [];
				if (
					name &&
					!name.includes("$?") &&
					(valueLongs.includes(name) || (matches.length === 1 && valueLongs.includes(matches[0]!)))
				)
					continue;
			}
			return "runs git hook-bearing command with unresolved option argument";
		}
		if (GIT_NO_VERIFY_LONG_RE.test(arg)) return `bypasses git hooks via ${arg}`;
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
			if (name && eq < 0) {
				const valueLongs = longList.split(" ");
				const matches = [...valueLongs, ...boolLongList.split(" ")].filter((o) => o.startsWith(name));
				if (valueLongs.includes(name) || (matches.length === 1 && valueLongs.includes(matches[0]!))) {
					if (restArgs[i + 1]?.maySplit) return `passes splitting argument to ${arg}`;
					i++;
				}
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
function positionalArgs(argv: readonly string[]): string[] {
	return argv.filter((token) => !token.startsWith("-"));
}
function isSecretPath(candidate: string): boolean {
	const norm = normalizeSlashes(expandPath(candidate)).toLowerCase();
	const base = nodePath.posix.basename(norm);
	return (
		base === ".env" ||
		base.startsWith(".env.") ||
		SECRET_FILE_BASENAMES.has(base) ||
		/\.(?:pem|key)$|credentials|secrets/.test(base) ||
		/\/\.(?:ssh|aws|gnupg)\//.test(norm)
	);
}
function isAuthorityPath(candidate: string, protectedWrites?: ProtectedWritePaths): boolean {
	const norm = normalizeSlashes(expandPath(candidate));
	return (
		AUTHORITY_FILENAMES.has(nodePath.posix.basename(norm).toLowerCase()) ||
		protectedWrites?.harness.some((p) => normalizeSlashes(p) === norm) === true
	);
}
function isGitWorktreeDiscard(subcommand: string, rest: readonly string[]): boolean {
	const options = rest.filter((token) => token.startsWith("-")).map((token) => token.toLowerCase());
	const args = positionalArgs(rest);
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
function tryRealpath(p: string): string | undefined {
	try {
		return safeRealpathSync(p);
	} catch {
		return undefined;
	}
}
const REBUILDABLE_CACHE_RE = /^(?:__pycache__|\.(?:pytest_cache|mypy_cache|ruff_cache|vitest|turbo|next|nuxt))$/;
const [MAX_SHELL_COMPOUND_DEPTH, MAX_COMPOUND_VISITS] = [6, 256];
type WalkCtx = { scopeCwd: string; repoTier: RepoTier; scratchDirs: readonly string[]; budget: { visits: number } };
const ungrantable = (operation: string, reason: string): EdgeOperation => ({
	class: "settings.authority",
	operation,
	reason,
	ungrantable: true,
});
const spendBudget = (budget: { visits: number }, ops: EdgeOperation[]): boolean => {
	if (++budget.visits <= MAX_COMPOUND_VISITS) return true;
	if (budget.visits === MAX_COMPOUND_VISITS + 1) ops.push(ungrantable("shell", "compound limit (Tier 1)"));
	return false;
};
const hasBashEnvStartup = (v: ReadonlyShellVarMap, b = v.get("BASH_ENV")): boolean =>
	b?.kind === "unknown" || (b?.kind === "set" && b.value !== "");
const GIT_SHELL_POS_PARAM_RE = /\$(?:\d+|[@*#]|\{(?:\d+|[@*#]))/;
function classifyShellArgv(
	args: readonly ExpandedShellArg[],
	cwd: string,
	scopeCwd: string,
	repoTier: RepoTier,
	scratchDirs: readonly string[] = [],
	shellVars: ReadonlyShellVarMap = new Map(),
	envCleared = false,
): EdgeOperation[] {
	if (args.length === 0) return [];
	const argv = args.map((a) => a.value);
	const tool = commandBasename(argv[0]!);
	const joined = argv.join(" ");
	const rest = argv.slice(1);
	const ops: EdgeOperation[] = [];
	const add = (cls: EdgeOperation["class"], reason: string) =>
		ops.push({ class: cls, operation: joined, reason: `${reason} (Tier 1)` });
	if (args[0]!.unresolved) {
		add("settings.authority", "executes command with unresolved executable name");
		return ops;
	}
	for (const u of classifyUnresolvedSecurityArgs(tool, args, repoTier, DELETE_TOOLS, GIT_WORKTREE_DISCARD_SUBCMDS))
		add(u.class, u.reason);
	const pos = positionalArgs(rest);
	if (tool === "bash" && hasBashEnvStartup(shellVars))
		add("settings.authority", "runs bash with BASH_ENV startup file");
	if (tool === "sudo" || (tool === "chmod" && rest.some((t) => /[augo]*\+.*s/i.test(t))))
		add("settings.authority", "elevates OS privileges");
	if (isPackagePublication(tool, argv, pos)) add("package.publish", "publishes a public package or image");
	if (pos.some((a) => DEPLOY_SUBCOMMANDS_RE.test(`${tool}:${a.toLowerCase()}`)))
		add("operation.irreversible", "runs a production/infrastructure deploy");
	if ((tool === "vercel" || tool === "netlify") && rest.includes("--prod"))
		add("operation.irreversible", "deploys to production");
	if (tool === "wrangler" && rest[0] === "pages" && rest[1] === "deploy")
		add("operation.irreversible", "deploys Cloudflare Pages");
	if (tool === "gh") {
		const [topic = "", verb = ""] = githubOperands(argv);
		if (topic === "release" && ["create", "edit", "delete", "upload"].includes(verb))
			add("package.publish", "publishes or alters a GitHub release");
		else if (repoTier !== "personal") {
			const readOnly = GH_READ_ONLY.get(topic);
			const isRead =
				readOnly === "every" ||
				readOnly?.has(verb) ||
				EXTRA_GH_RO_RE.test(`${topic}:${verb}`) ||
				(topic === "api" && !rest.some((t) => ["POST", "PUT", "PATCH", "DELETE"].includes(t.toUpperCase())));
			if (!isRead) add("forge.write", `modifies forge state in a ${repoTier} repository`);
		}
	}
	if (tool === "git") {
		const parsed = gitInvocation(argv);
		if (parsed) {
			const hookBypass = detectGitHookBypass(args, parsed, shellVars, envCleared);
			if (hookBypass) add("settings.authority", hookBypass);
			const { subcommand, rest: gitRest } = parsed;
			const opts = gitRest.filter((t) => t.startsWith("-")).map((t) => t.toLowerCase());
			const gitPos = positionalArgs(gitRest);
			if (subcommand === "filter-branch" || subcommand === "filter-repo") add("git.publish", "rewrites git history");
			else if (subcommand === "push") {
				const forceOpts = ["-f", "--force", "--force-with-lease", "--force-if-includes", "--mirror", "--delete"];
				const forceOrDelete =
					opts.some((o) => forceOpts.includes(o)) || gitPos.some((a) => a.startsWith("+") || a.startsWith(":"));
				const pushesTags =
					opts.includes("--tags") ||
					opts.includes("--follow-tags") ||
					gitPos.some((a) => a === "tag" || a.includes("refs/tags/"));
				if (forceOrDelete || pushesTags)
					add("git.publish", pushesTags ? "pushes git tags" : "force-pushes or deletes remote refs");
				else if (repoTier !== "personal") add("git.publish", `pushes to remote in a ${repoTier} repository`);
			} else if (subcommand === "tag") {
				const mutatesTag =
					opts.some((o) => ["-d", "--delete", "-a", "-s", "-f", "--force"].includes(o)) ||
					(gitPos.length > 0 && !opts.some((o) => GIT_TAG_READ_ONLY_RE.test(o)));
				if (mutatesTag) add("git.publish", "creates or deletes a git tag");
			} else if (repoTier !== "personal" && isGitWorktreeDiscard(subcommand, gitRest))
				add("destructive.fs", `discards uncommitted changes in a ${repoTier} repository`);
		}
	}
	const isFindDelete = tool === "find" && rest.includes("-delete");
	if (DELETE_TOOLS.has(tool) || isFindDelete) {
		if (isFindDelete && rest.some((a) => a === "-L" || a === "-follow"))
			add("destructive.fs", "deletes via link-following find");
		else {
			const findFollowsCli = isFindDelete && rest.includes("-H");
			const realScope = tryRealpath(nodePath.resolve(scopeCwd));
			const realTmp = tryRealpath(tmpdir());
			const realScratchDirs = [
				...scratchDirs.map((d) => tryRealpath(nodePath.resolve(d)) ?? nodePath.resolve(d)),
				...(realTmp ? [realTmp] : []),
			];
			const isExempt = (entry: string, parent: string, leaf: string) =>
				isTempOrScratchPath(entry, realScratchDirs) ||
				(leaf !== ".git" && Boolean(findRepositoryGitDirectory(parent, "readable"))) ||
				(Boolean(realScope) &&
					repoTier === "personal" &&
					REBUILDABLE_CACHE_RE.test(leaf) &&
					pathContains(realScope!, entry));
			const targets = isFindDelete ? findDeleteRoots(rest) : pos;
			if (!targets) add("destructive.fs", "deletes via indirect find root list");
			else
				for (const target of targets) {
					if (target !== "" && !/[$`\0]/.test(target)) {
						const rawExpanded = expandTildeRaw(target);
						if (isDriveRelativePath(rawExpanded) || (cwd === UNKNOWN_CWD && !isFullyAbsolutePath(rawExpanded))) {
							add("destructive.fs", `deletes non-git path ${target}`);
							break;
						}
						const root = nodePath.parse(rawExpanded).root;
						const hasTrailingSep = rawExpanded.length > root.length && /[\\/]+$/.test(rawExpanded);
						const expandedPath = hasTrailingSep ? rawExpanded.replace(/[\\/]+$/, "") || root : rawExpanded;
						const leaf = nodePath.basename(expandedPath);
						const baseCwd = cwd === UNKNOWN_CWD ? "/" : cwd;
						try {
							const whole = leaf === "." || leaf === ".." || expandedPath === root;
							const affected = whole
								? physicalPathSync(baseCwd, expandedPath)
								: nodePath.join(physicalPathSync(baseCwd, nodePath.dirname(expandedPath)), leaf);
							if (isExempt(affected, nodePath.dirname(affected), nodePath.basename(affected))) {
								if (!findFollowsCli && !hasTrailingSep) continue;
								const res = physicalPathSync(baseCwd, expandedPath);
								if (isExempt(res, nodePath.dirname(res), nodePath.basename(res))) continue;
							}
						} catch {
							// Fail closed to destructive.fs on symlink cycles or unresolvable paths.
						}
					}
					add("destructive.fs", `deletes non-git path ${target}`);
					break;
				}
		}
	}
	return ops;
}
function resolveGitShellAliasCwd(argv: readonly string[], curCwd: string, vars: ReadonlyShellVarMap): string {
	if (vars.has("GIT_DIR") || vars.has("GIT_WORK_TREE")) return UNKNOWN_CWD;
	let effDir = curCwd;
	for (let i = 1; i < argv.length && argv[i]!.startsWith("-") && argv[i] !== "--"; i++) {
		const a = argv[i]!;
		if (a === "-C") effDir = resolveEnvDir(effDir, argv[++i]);
		else if (a.startsWith("-C") && a.length > 2) effDir = resolveEnvDir(effDir, a.slice(2));
		else if (/^--(?:git-dir|work-tree)(?:=|$)/.test(a)) return UNKNOWN_CWD;
		else if (
			a === "-c" ||
			a === "--config-env" ||
			a === "--namespace" ||
			a === "--exec-path" ||
			a === "--attr-source"
		)
			i++;
	}
	return effDir === UNKNOWN_CWD ? UNKNOWN_CWD : (findRepositoryGitDirectory(effDir, "readable")?.root ?? effDir);
}
const SINGLE_CHILD_WRAPPER_RE =
	/^(?:command|sudo|doas|nice|nohup|timeout|stdbuf|time|exec|ionice|chrt|taskset|setsid|strace|ltrace|xargs)$/;
const withQuotedTail = (body: string, tail: readonly ExpandedShellArg[]): string =>
	tail.length > 0
		? `${body} ${tail.map((a) => (a.unresolved ? (a.maySplit ? "$?" : '"$?"') : quotePosixArg(a.value))).join(" ")}`
		: body;
function classifyEffectiveCommand(
	seg: readonly (ExpandedShellArg | string)[],
	cwd: string,
	ctx: WalkCtx,
	baseVars: ReadonlyShellVarMap,
	depth = 0,
	baseCleared = false,
): EdgeOperation[] {
	const { scopeCwd, repoTier, scratchDirs, budget } = ctx;
	if (budget.visits > MAX_COMPOUND_VISITS) return [];
	let cur = normalizeArgs(seg);
	if (depth > MAX_SHELL_COMPOUND_DEPTH)
		return [ungrantable(cur.map((a) => a.value).join(" "), "nested depth exceeded (Tier 1)")];
	const [ops, seen] = [[] as EdgeOperation[], new Set<string>()];
	let [curCwd, curVars, curCleared] = [cwd, baseVars, baseCleared];
	const curStrs = () => cur.map((a) => a.value);
	const failUnclassified = (reason = "nested command could not be classified", op = curStrs().join(" ")) =>
		ops.push({ class: "settings.authority", operation: op, reason: `${reason} (Tier 1)` });
	const evalInline = (
		s: string,
		inlineCwd = curCwd,
		inlineVars = curVars,
		inlineCleared = curCleared,
		shell = "sh",
		shellOpts?: { readonly allexport?: boolean | "unknown"; readonly physical?: boolean | "unknown" },
	) => {
		const st = initInlineShellState(inlineCwd, inlineVars, inlineCleared, shell, shellOpts);
		const prefixOps: EdgeOperation[] = [];
		if (shell === "bash" && hasBashEnvStartup(inlineVars)) {
			poisonShellWalkState(st);
			[st.cwd, st.physical, st.allexport] = [UNKNOWN_CWD, "unknown", "unknown"];
			prefixOps.push({
				class: "settings.authority",
				operation: s,
				reason: "runs bash with BASH_ENV startup file (Tier 1)",
			});
		}
		const parsed = classifyPosixCommand(s, st, ctx, depth + 1);
		if (parsed !== undefined) return [...prefixOps, ...parsed];
		const lexed = depth + 1 > MAX_SHELL_COMPOUND_DEPTH ? undefined : lexShellCommand(s);
		if (!lexed?.ok)
			return [
				...prefixOps,
				{
					class: "settings.authority" as const,
					operation: s,
					reason: "nested command could not be classified (Tier 1)",
				},
			];
		return [...prefixOps, ...applySimpleLexedSegments(lexed.segments, st, ctx, depth + 1)];
	};
	let hop = 0;
	for (; hop < 16 && cur.length > 0; hop++) {
		const p = peelEnvPrefix(cur, curVars, curCwd, curCleared);
		if (p && "unreadable" in p) {
			failUnclassified("unrecognized env option");
			break;
		}
		if (p) [cur, curVars, curCwd, curCleared] = [p.argv, p.vars, p.cwd, p.envCleared];
		if (cur.length === 0) break;
		if (cur[0]!.unresolved) {
			failUnclassified("executes command with unresolved executable name");
			break;
		}
		const sub = posixShellInlineScript(cur);
		if (sub) {
			if ("script" in sub) ops.push(...evalInline(sub.script, curCwd, curVars, curCleared, sub.shell, sub));
			if (sub.unresolved) failUnclassified("runs shell inline script with unresolved expansion");
			break;
		}
		const argv = curStrs();
		const key = `${curCwd}\0${argv.join("\0")}`;
		if (seen.has(key)) break;
		seen.add(key);
		ops.push(...classifyShellArgv(cur, curCwd, scopeCwd, repoTier, scratchDirs, curVars, curCleared));
		const tool = commandBasename(argv[0]!);
		if (tool === "git") {
			const alias = parseGitInlineAlias(argv);
			if (alias?.kind === "shell") {
				if (alias.rest.length > 0 && GIT_SHELL_POS_PARAM_RE.test(alias.body))
					failUnclassified("git shell alias with positional parameter expansion");
				else
					ops.push(
						...evalInline(
							withQuotedTail(alias.body, cur.slice(cur.length - alias.rest.length)),
							resolveGitShellAliasCwd(argv, curCwd, curVars),
						),
					);
				break;
			}
			if (alias?.kind === "unreadable") {
				failUnclassified(alias.reason);
				break;
			}
			if (alias?.kind === "git") {
				cur = [
					cur[0]!,
					...cur.slice(1, 1 + alias.globals.length),
					...alias.words.map(toExpandedArg),
					...cur.slice(2 + alias.globals.length),
				];
				if (!seen.has(`${curCwd}\0${curStrs().join("\0")}`)) continue;
				failUnclassified("cyclic git alias");
			}
			break;
		}
		const execRes = argvExecutions(argv);
		const invs = execRes.invocations;
		if (
			(tool === "xargs" && invs.length === 1 && execRes.unjudged.length > 0) ||
			execRes.unjudged.some((u) => UNSAFE_UNJUDGED_RE.test(u))
		) {
			failUnclassified(execRes.unjudged[0] ?? "unclassified wrapper invocation");
			break;
		}
		const sameHead = invs[0]?.length === argv.length && invs[0].every((a, idx) => a === argv[idx]);
		if (sameHead && invs.length > 1 && SINGLE_CHILD_WRAPPER_RE.test(tool)) {
			const next = invs[1]!;
			const offset = cur.length - next.length;
			const suffixMatch = offset > 0 && next.every((a, idx) => a === cur[offset + idx]?.value);
			if (suffixMatch && cur.slice(0, offset).some((a) => a.maySplit)) {
				failUnclassified("wrapper option may split into executable arguments");
				break;
			}
			cur = suffixMatch ? cur.slice(offset) : next.map(toExpandedArg);
			continue;
		}
		const skipCounts = new Map<string, number>();
		const skipChildren = (list: readonly (readonly string[])[]) => {
			for (const c of list) skipCounts.set(c.join("\0"), (skipCounts.get(c.join("\0")) ?? 0) + 1);
		};
		for (const inv of sameHead ? invs.slice(1) : invs) {
			if (!inv.length) continue;
			if (budget.visits > MAX_COMPOUND_VISITS) break;
			const rawKey = inv.join("\0");
			const skipped = skipCounts.get(rawKey) ?? 0;
			if (skipped > 0) {
				skipCounts.set(rawKey, skipped - 1);
				continue;
			}
			const off = cur.length - inv.length;
			const match = sameHead && off > 0 && inv.every((a, idx) => a === cur[off + idx]?.value);
			if (match && cur.slice(0, off).some((a) => a.maySplit)) {
				failUnclassified("wrapper option may split into executable arguments", inv.join(" "));
				continue;
			}
			const invArgs = match ? cur.slice(off) : inv.map(toExpandedArg);
			const ep = peelEnvPrefix(invArgs, curVars, curCwd, curCleared);
			if (ep && "unreadable" in ep) {
				skipChildren(argvExecutions(inv).invocations.slice(1));
				failUnclassified("unrecognized env option", inv.join(" "));
				continue;
			}
			const [eff, effVars, effCwd, effCleared] = [
				ep?.argv ?? invArgs,
				ep?.vars ?? curVars,
				ep?.cwd ?? curCwd,
				ep?.envCleared ?? curCleared,
			];
			const effTool = commandBasename(eff[0]?.value ?? "");
			const childSub = posixShellInlineScript(eff);
			const recurse = Boolean(ep) || effTool === "git" || SINGLE_CHILD_WRAPPER_RE.test(effTool);
			if (childSub) {
				skipChildren(argvExecutions(inv).invocations.slice(1));
				if ("script" in childSub)
					ops.push(...evalInline(childSub.script, effCwd, effVars, effCleared, childSub.shell, childSub));
				if (childSub.unresolved)
					failUnclassified("runs shell inline script with unresolved expansion", inv.join(" "));
			} else if (recurse) {
				skipChildren(argvExecutions(inv).invocations.slice(1));
				ops.push(...classifyEffectiveCommand(eff, effCwd, ctx, effVars, depth + 1, effCleared));
			} else {
				const ck = `${effCwd}\0${eff.map((a) => a.value).join("\0")}`;
				if (seen.has(ck)) continue;
				seen.add(ck);
				ops.push(...classifyShellArgv(eff, effCwd, scopeCwd, repoTier, scratchDirs, effVars, effCleared));
			}
		}
		break;
	}
	if (hop === 16 && cur.length > 0) failUnclassified();
	return ops;
}
function classifyPosixCommand(cmd: string, st: ShellWalkState, ctx: WalkCtx, d: number): EdgeOperation[] | undefined {
	if (d > MAX_SHELL_COMPOUND_DEPTH) return [ungrantable(cmd, "nested depth exceeded (Tier 1)")];
	const { scratchDirs, budget } = ctx;
	const stripped = stripPosixHereDocumentBodies(cmd);
	const tokens = tokenizeShellCommand(stripped.text, "posix", { compound: true });
	if (!tokens) return undefined;
	const ops: EdgeOperation[] = [];
	const wordHooks = (localState: ShellWalkState, mutate = true): WordExpansionHooks => ({
		mutate,
		onNestedScript: (script) => {
			if (budget.visits > MAX_COMPOUND_VISITS) return;
			const ns = cloneShellWalkState(localState);
			const nestedOps = classifyPosixCommand(script, ns, ctx, d + 1);
			if (nestedOps) ops.push(...nestedOps);
			else {
				const lexed = lexShellCommand(script);
				if (lexed.ok) ops.push(...applySimpleLexedSegments(lexed.segments, ns, ctx, d + 1));
			}
		},
		onUnresolved: (reason) => ops.push({ class: "settings.authority", operation: cmd, reason: `${reason} (Tier 1)` }),
	});
	const visitWord = (w: ShellToken | string, s: ShellWalkState, t?: Set<string>, mutate = true) =>
		applyWordExpansionsInOrder(w, s, t, wordHooks(s, mutate));
	const execRedirs = (redirs: ShellCompoundNode["redirections"], cur: ShellWalkState, touched?: Set<string>) => {
		for (const redir of redirs)
			if (redir.target && !/^\d*<<-?$/u.test(redir.operator)) visitWord(redir.target, cur, touched);
	};
	type ShellOutcome = { ok: ShellWalkState; fail: ShellWalkState };
	const sameOf = (s: ShellWalkState): ShellOutcome => ({ ok: s, fail: s });
	const join = (a: ShellWalkState, b: ShellWalkState, t?: Set<string>) =>
		a === b ? a : mergeShellWalkStates(a, b, t);
	const handleSimple = (
		rawWords: readonly (ShellToken | string)[],
		ts: ShellWalkState,
		touched?: Set<string>,
		allowUnset = false,
		redirs?: ShellCompoundNode["redirections"],
	): ShellOutcome => {
		const { prefix, seg: rawSeg } = splitShellPrefixTokens(rawWords);
		const expandedSeg =
			rawSeg.length > 0
				? expandCallerPosixWords(rawSeg, ts.vars, ts.envCleared, (tok) => visitWord(tok, ts, touched))
				: [];
		if (rawSeg.length === 0 || expandedSeg.length === 0) {
			const preAssign = redirs?.length ? cloneShellWalkState(ts) : undefined;
			applyShellPrefixes(prefix, ts, scratchDirs, touched, true, wordHooks(ts));
			if (redirs) execRedirs(redirs, ts, touched);
			return preAssign ? { ok: ts, fail: join(preAssign, ts, touched) } : sameOf(ts);
		}
		applyShellPrefixes(prefix, ts, scratchDirs, touched, false, wordHooks(ts));
		const preRedirVars = redirs?.length && prefix.length > 0 ? new Map(ts.vars) : undefined;
		if (redirs) execRedirs(redirs, ts, touched);
		const preDispatch = redirs?.length ? cloneShellWalkState(ts) : undefined;
		const withRedirFail = (out: ShellOutcome): ShellOutcome =>
			preDispatch ? { ok: out.ok, fail: join(preDispatch, out.fail, touched) } : out;
		const peeled = peelInProcessBuiltinWrappers(expandedSeg);
		if (peeled.kind === "noop") return sameOf(ts);
		if (peeled.kind === "unresolved") {
			poisonShellWalkState(ts, touched);
			ops.push({
				class: "settings.authority",
				operation: expandedSeg.map((a) => a.value).join(" "),
				reason: `${peeled.reason} (Tier 1)`,
			});
			return sameOf(ts);
		}
		const args = peeled.args;
		const cmdName = commandBasename(args[0]!.value);
		if (cmdName === "eval" || cmdName === "." || cmdName === "source") {
			poisonShellWalkState(ts, touched);
			[ts.cwd, ts.physical, ts.allexport] = [UNKNOWN_CWD, "unknown", "unknown"];
		}
		if (
			/^(?:export|declare|typeset|local|readonly|unset|read|printf|let|mapfile|readarray|getopts)$/u.test(cmdName)
		) {
			applyShellDeclBuiltin(cmdName, args, ts, scratchDirs, touched, allowUnset, {
				...wordHooks(ts),
				onMapfileCallback: (cb, reason) =>
					runMapfileCallback(
						cb,
						ts,
						touched,
						reason,
						(c, ns) => classifyPosixCommand(c, ns, ctx, d + 1),
						ops,
						() => budget.visits <= MAX_COMPOUND_VISITS,
					),
			});
			return withRedirFail(sameOf(ts));
		}
		if (applySetOptions(args, ts)) return withRedirFail(sameOf(ts));
		const envOpts = (exportedOnly: boolean) => ({
			exportedOnly,
			envCleared: ts.envCleared,
			namerefs: ts.namerefs,
			transformed: ts.transformed,
			...(preRedirVars ? { readVars: preRedirVars } : {}),
		});
		const inProcVars = buildCommandEnvVars(prefix, ts.cwd, ts.vars, scratchDirs, envOpts(false));
		const nextDir = applyDirectoryChange(args, ts.cwd, inProcVars, ts.physical ?? false, ts.envCleared);
		if (nextDir !== undefined) {
			const fail = cloneShellWalkState(ts);
			applyPwdChange(ts, nextDir, touched);
			return { ok: ts, fail };
		}
		const childVars = buildCommandEnvVars(prefix, ts.cwd, ts.vars, scratchDirs, envOpts(true));
		ops.push(...classifyEffectiveCommand(args, ts.cwd, ctx, childVars, d, ts.envCleared));
		return sameOf(ts);
	};
	const parsed = parseShellCompound(tokens, { allowHereDocuments: true });
	if (typeof parsed === "string") {
		const fb = cloneShellWalkState(st);
		poisonShellWalkState(fb);
		[fb.cwd, fb.physical, fb.allexport] = [UNKNOWN_CWD, "unknown", "unknown"];
		for (const token of tokens) {
			if (budget.visits > MAX_COMPOUND_VISITS) break;
			visitWord(token, fb, undefined, false);
		}
		const lexed = lexShellCommand(cmd);
		if (!lexed.ok) return ops.length > 0 ? ops : undefined;
		for (const rawSeg of lexed.segments) {
			if (!spendBudget(budget, ops)) break;
			let seg = rawSeg;
			while (seg.length > 0 && /^(?:if|then|elif|else|do|while|until|!|\{)$/.test(seg[0]!)) seg = seg.slice(1);
			if (seg.length > 0) {
				const out = handleSimple(seg, fb, undefined, false);
				if (out.ok !== out.fail) assignShellWalkState(fb, join(out.ok, out.fail));
			}
		}
		return ops;
	}
	const execNode = (node: ShellCompoundNode, cur: ShellWalkState, t?: Set<string>): ShellOutcome | undefined => {
		if (!spendBudget(budget, ops)) {
			[cur.cwd, cur.physical, cur.allexport] = [UNKNOWN_CWD, "unknown", "unknown"];
			return undefined;
		}
		if (node.kind === "simple") return handleSimple(node.words, cur, t, true, node.redirections);
		execRedirs(node.redirections, cur, t);
		if (node.kind === "group") {
			if (node.subshell) {
				walkNodes(node.body, cloneShellWalkState(cur));
				return sameOf(cur);
			}
			const pre = node.redirections.length > 0 ? cloneShellWalkState(cur) : undefined;
			const out = walkNodes(node.body, cur, t);
			return out && pre ? { ok: out.ok, fail: join(pre, out.fail, t) } : out;
		}
		if (node.kind === "if" || node.kind === "case" || node.kind === "loop") {
			const bt = new Set<string>(node.kind === "loop" && node.variable ? [node.variable.value] : []);
			let patState = cur;
			if (node.kind === "loop") {
				const vn = node.variable?.value;
				const intLoop = vn !== undefined && (cur.integerVars.has(vn) || cur.integerVars.has("*"));
				for (const w of node.words) {
					visitWord(w, cur, bt);
					if (intLoop) applyArithAssignMutations(w.value, cur, bt, wordHooks(cur));
				}
			} else if (node.kind === "case") {
				visitWord(node.word, cur, t);
				patState = cloneShellWalkState(cur);
				for (const p of node.patterns) visitWord(p, patState, bt);
			}
			let [nextCwd, nextPhysical, nextAllexport] = [cur.cwd, cur.physical, cur.allexport];
			let nextNamerefs = new Map(cur.namerefs);
			const [nextTransformed, nextIntegerVars] = [new Set(cur.transformed), new Set(cur.integerVars)];
			const run = (list: readonly ShellCompoundNode[], base: ShellWalkState): ShellOutcome => {
				const st = cloneShellWalkState(base);
				const out = walkNodes(list, st, bt) ?? sameOf(st);
				if (st.cwd !== cur.cwd) nextCwd = UNKNOWN_CWD;
				if (st.physical !== cur.physical) nextPhysical = "unknown";
				if (st.allexport !== cur.allexport) nextAllexport = "unknown";
				nextNamerefs = mergeNamerefs(nextNamerefs, st.namerefs);
				for (const k of st.transformed) nextTransformed.add(k);
				for (const k of st.integerVars) nextIntegerVars.add(k);
				return out;
			};
			if (node.kind === "if")
				for (let i = 0, b = cur; i < node.lists.length; i += 2) {
					const cond = run(node.lists[i]!, b);
					if (i + 1 < node.lists.length) run(node.lists[i + 1]!, cond.ok);
					b = cond.fail;
				}
			else if (node.kind === "loop") {
				const step = (base: ShellWalkState) => {
					const c = run(node.condition, base);
					run(node.body, join(c.ok, c.fail, bt));
				};
				step(cur);
				const changed =
					nextCwd !== cur.cwd ||
					nextPhysical !== cur.physical ||
					nextAllexport !== cur.allexport ||
					shellWalkSetsChanged(cur, nextNamerefs, nextTransformed, nextIntegerVars);
				const newTaint =
					changed || [...bt].some((n) => n === "*" || cur.vars.get(n)?.kind !== "unknown" || cur.namerefs.has(n));
				if (budget.visits <= MAX_COMPOUND_VISITS && newTaint) {
					const it: ShellWalkState = {
						cwd: nextCwd,
						vars: new Map(cur.vars),
						namerefs: new Map(nextNamerefs),
						transformed: new Set(nextTransformed),
						integerVars: new Set(nextIntegerVars),
						physical: nextPhysical,
						envCleared: cur.envCleared,
						allexport: nextAllexport,
					};
					dropTouchedVars(it, bt);
					step(it);
				}
			} else for (const list of node.lists) run(list, patState);
			[cur.cwd, cur.physical, cur.allexport] = [nextCwd, nextPhysical, nextAllexport];
			copyShellWalkSetsInto(cur, nextNamerefs, nextTransformed, nextIntegerVars);
			dropTouchedVars(cur, bt);
			for (const name of bt) t?.add(name);
		}
		return sameOf(cur);
	};
	const execPipeline = (stages: readonly ShellCompoundNode[], entry: ShellWalkState, t?: Set<string>) => {
		let out: ShellOutcome | undefined;
		for (let i = 0; i < stages.length; i++) {
			out = execNode(stages[i]!, cloneShellWalkState(entry), i === stages.length - 1 ? t : undefined);
			if (!out) return undefined;
		}
		if (!out) return undefined;
		if (stages.length > 1) out = { ok: join(entry, out.ok, t), fail: join(entry, join(out.ok, out.fail, t), t) };
		return stages[0]!.negated ? { ok: out.fail, fail: out.ok } : out;
	};
	const walkNodes = (nodes: readonly ShellCompoundNode[], cur: ShellWalkState, t?: Set<string>) => {
		if (nodes.length === 0) return sameOf(cur);
		const pipes: Array<{ listOp?: "&&" | "||"; stages: ShellCompoundNode[] }> = [];
		for (const n of nodes)
			if (n.piped && pipes.length > 0) pipes[pipes.length - 1]!.stages.push(n);
			else pipes.push({ listOp: n.listOp, stages: [n] });
		let out: ShellOutcome | undefined;
		for (const { listOp, stages } of pipes) {
			const base = out ?? sameOf(cur);
			const entry =
				listOp === "&&" ? base.ok : listOp === "||" ? base.fail : out ? join(base.ok, base.fail, t) : cur;
			const next = execPipeline(stages, entry, t);
			if (!next) {
				[cur.cwd, cur.physical, cur.allexport] = [UNKNOWN_CWD, "unknown", "unknown"];
				return undefined;
			}
			out =
				listOp === "&&"
					? { ok: next.ok, fail: join(base.fail, next.fail, t) }
					: listOp === "||"
						? { ok: join(base.ok, next.ok, t), fail: next.fail }
						: next;
		}
		const final = out ?? sameOf(cur);
		assignShellWalkState(cur, join(final.ok, final.fail, t));
		return final;
	};
	walkNodes(parsed, st);
	return ops;
}
function applySimpleLexedSegments(segs: readonly (readonly string[])[], st: ShellWalkState, ctx: WalkCtx, depth = 0) {
	const ops: EdgeOperation[] = [];
	const lexState = cloneShellWalkState(st);
	for (const rawSeg of segs) {
		if (!spendBudget(ctx.budget, ops)) break;
		const { prefix, seg: rawTail } = splitShellPrefixTokens(rawSeg);
		const runPrefixes = (commitVars: boolean) =>
			applyShellPrefixes(prefix, lexState, ctx.scratchDirs, undefined, commitVars);
		if (rawTail.length === 0) {
			runPrefixes(true);
			continue;
		}
		const expanded = expandCallerPosixWords(rawTail, lexState.vars, lexState.envCleared, (tok) =>
			applyWordExpansionsInOrder(tok, lexState),
		);
		if (expanded.length === 0) {
			runPrefixes(true);
			continue;
		}
		runPrefixes(false);
		const peeled = peelInProcessBuiltinWrappers(expanded);
		if (peeled.kind === "noop") continue;
		if (peeled.kind === "unresolved") {
			ops.push({
				class: "settings.authority",
				operation: expanded.map((a) => a.value).join(" "),
				reason: `${peeled.reason} (Tier 1)`,
			});
			continue;
		}
		const args = peeled.args;
		const cmdName = commandBasename(args[0]!.value);
		if (cmdName === "eval" || cmdName === "." || cmdName === "source") {
			poisonShellWalkState(lexState);
			[lexState.cwd, lexState.physical, lexState.allexport] = [UNKNOWN_CWD, "unknown", "unknown"];
		}
		if (applySetOptions(args, lexState)) continue;
		const envOpts = (exportedOnly: boolean) => ({
			exportedOnly,
			envCleared: lexState.envCleared,
			namerefs: lexState.namerefs,
			transformed: lexState.transformed,
		});
		const inProcVars = buildCommandEnvVars(prefix, lexState.cwd, lexState.vars, ctx.scratchDirs, envOpts(false));
		const nextDir = applyDirectoryChange(
			args,
			lexState.cwd,
			inProcVars,
			lexState.physical ?? false,
			lexState.envCleared,
		);
		if (nextDir !== undefined) {
			const fail = cloneShellWalkState(lexState);
			applyPwdChange(lexState, nextDir);
			assignShellWalkState(lexState, mergeShellWalkStates(lexState, fail));
		} else {
			const childVars = buildCommandEnvVars(prefix, lexState.cwd, lexState.vars, ctx.scratchDirs, envOpts(true));
			ops.push(...classifyEffectiveCommand(args, lexState.cwd, ctx, childVars, depth, lexState.envCleared));
		}
	}
	return ops;
}
/** Classify Tier 1 operations for a tool call under `repoTier` (`[]` for personal Tier 2 work). */
export function classifyTier1BoundaryOperations(input: {
	toolName: string;
	args: unknown;
	cwd: string;
	scopeCwd: string;
	repoTier: RepoTier;
	protectedWrites?: ProtectedWritePaths;
	scratchDirs?: readonly string[];
}): EdgeOperation[] {
	const name = input.toolName.toLowerCase();
	const args = input.args && typeof input.args === "object" ? (input.args as Record<string, unknown>) : {};
	const ops: EdgeOperation[] = [];
	if (name === "write" || name === "edit" || name === "edit-diff") {
		for (const pathArg of getL2bRuntimePort().collectMutatedPaths(name, args)) {
			const secret = isSecretPath(pathArg);
			if (secret || isAuthorityPath(pathArg, input.protectedWrites))
				ops.push({
					class: "settings.authority",
					operation: `${name} ${pathArg}`,
					reason: `modifies ${secret ? "credential/secret path" : "settings/authority file"} ${pathArg} (Tier 1)`,
				});
		}
		return ops;
	}
	const scratchDirs = input.scratchDirs ?? [];
	const ctx: WalkCtx = { scopeCwd: input.scopeCwd, repoTier: input.repoTier, scratchDirs, budget: { visits: 0 } };
	const cmd = typeof args.command === "string" ? args.command : undefined;
	const init: ShellWalkState = {
		cwd: input.cwd,
		vars: new Map(),
		namerefs: new Map(),
		transformed: new Set(),
		integerVars: new Set(),
	};
	if ((name === "bash" || name === "shell") && cmd !== undefined) {
		const compoundOps = classifyPosixCommand(cmd, init, ctx, 0);
		if (compoundOps !== undefined) return compoundOps;
	}
	if ((name === "bash" || name === "shell" || name === "powershell") && cmd !== undefined) {
		const lexed = lexShellCommand(cmd);
		if (lexed.ok) return applySimpleLexedSegments(lexed.segments, init, ctx);
		if (name === "bash" || name === "shell")
			return [{ class: "settings.authority", operation: cmd, reason: "shell command could not be parsed (Tier 1)" }];
	}
	for (const argv of extractToolShellArgvs(name, args))
		ops.push(...classifyEffectiveCommand(argv, input.cwd, ctx, new Map()));
	return ops;
}
export interface RepoTierBoundaryDeps {
	getRepoTier?(): RepoTier | undefined;
	getCwd(): string;
	getAgentDir?(): string;
	getProtectedWritePaths?(): ProtectedWritePaths;
}
export function enforceRepoTierBoundary(
	deps: RepoTierBoundaryDeps,
	toolName: string,
	args: unknown,
	executionCwd: string | undefined,
	getGrants: () => readonly EdgeGrantView[],
): BeforeToolCallResult | undefined {
	const repoTier = deps.getRepoTier?.();
	if (!repoTier) return undefined;
	const scopeCwd = deps.getCwd();
	const agentDir = deps.getAgentDir?.();
	const ops = classifyTier1BoundaryOperations({
		toolName,
		args,
		cwd: executionCwd ?? scopeCwd,
		scopeCwd,
		repoTier,
		protectedWrites: deps.getProtectedWritePaths?.(),
		scratchDirs: agentDir ? [nodePath.join(agentDir, "work", "scratch")] : [],
	});
	if (ops.length === 0) return undefined;
	const grants = getGrants();
	const ungranted = ops.find((op) => !isEdgeOperationGranted(op, grants));
	if (!ungranted) return undefined;
	return {
		block: true,
		failureCode: "owner_authorization_required",
		reason: `${edgeGrantGuidance(ungranted.class)} Tier 1 gate (${repoTier} repo). Not run: ${ungranted.operation} — ${ungranted.reason} [edgeClass: ${ungranted.class}].`,
	};
}
/** Build root + worker repo-tier and local-test-on-demand boundary gates for `SessionEdgeIntentController`. */
export function createSessionBoundaryGates(
	deps: {
		getCwd: () => string;
		getAgentDir: () => string;
		getSettingsManager: () => { getEdgeSettings(): { readonly repoTier?: RepoTier } };
		getOwnerRulePolicies: () => readonly OwnerRulePolicy[];
		getSessionManager: () => SessionManager;
	},
	localTests: LocalTestPermission,
) {
	const { getAgentDir, getCwd, getSessionManager, getSettingsManager } = deps;
	const tier = (cwd: string) =>
		resolveRepoTier({ cwd, agentDir: getAgentDir(), explicitTier: getSettingsManager().getEdgeSettings().repoTier });
	const prot = (cwd: string) => thirdPartyProtectedWritePaths(cwd, getAgentDir(), getSessionManager());
	const edgeFor = (cwd: string) => ({
		getRepoTier: () => tier(cwd),
		getCwd: () => cwd,
		getAgentDir,
		getProtectedWritePaths: () => prot(cwd),
	});
	const checkLocalTestExecution = createLocalTestExecutionChecker(deps, localTests);
	return {
		edgeDeps: { getRepoTier: () => tier(getCwd()), getAgentDir, getProtectedWritePaths: () => prot(getCwd()) },
		checkLocalTestExecution,
		checkWorkerBoundary: (
			toolName: string,
			args: unknown,
			executionCwd: string,
			getGrants: () => readonly EdgeGrantView[],
			worker: WorkerTestCaller,
		): BeforeToolCallResult | undefined =>
			checkLocalTestExecution(toolName, args, executionCwd, worker) ??
			enforceRepoTierBoundary(edgeFor(executionCwd), toolName, args, executionCwd, getGrants),
	};
}
