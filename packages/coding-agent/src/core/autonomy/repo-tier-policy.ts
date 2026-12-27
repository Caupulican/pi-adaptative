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
	extractNestedExpansionScripts,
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
	applyShellAssignment,
	expandPosixShellWord,
	expandShellVars,
	expandTildeRaw,
	findDeleteRoots,
	isDriveRelativePath,
	isFullyAbsolutePath,
	isTempOrScratchPath,
	lookupShellVar,
	quotePosixArg,
	SHELL_VAR_ASSIGN_RE,
	splitShellPrefixTokens,
	UNKNOWN_CWD,
	UNKNOWN_VAR,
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
const GIT_CONFIG_KEY_INDEX_RE = /^GIT_CONFIG_KEY_(0|[1-9]\d*)$/;
const GIT_GLOBAL_SKIP_OPTS = new Set(["-C", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);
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
const DELETE_TOOLS = new Set(["rm", "unlink", "shred", "remove-item", "ri", "del", "erase", "rd", "rmdir"]);
function hasHooksPathConfigParam(raw: string): boolean {
	for (let i = 0; i < raw.length; ) {
		while (i < raw.length && /\s/.test(raw[i]!)) i++;
		let entry = "";
		while (i < raw.length && !/\s/.test(raw[i]!)) {
			if (raw[i] === "'") {
				const end = raw.indexOf("'", i + 1);
				entry += raw.slice(i + 1, end === -1 ? raw.length : end);
				i = end === -1 ? raw.length : end + 1;
			} else if (raw[i] === "\\" && i + 1 < raw.length) {
				entry += raw[i + 1]!;
				i += 2;
			} else entry += raw[i++]!;
		}
		if (entry.split("=", 1)[0]!.trim().toLowerCase() === "core.hookspath") return true;
	}
	return false;
}
function detectGitHookBypass(
	argv: readonly string[],
	parsed: { subcommand: string; rest: string[] },
	shellVars: ReadonlyMap<string, string>,
): string | undefined {
	const subIdx = argv.length - 1 - parsed.rest.length;
	for (let i = 1; i < subIdx; i++) {
		const arg = argv[i]!;
		let cfg: string | undefined;
		if (arg === "-c" || arg === "--config-env") cfg = argv[++i];
		else if (arg.startsWith("-c") && arg.length > 2) cfg = arg.slice(2);
		else if (arg.startsWith("--config-env=")) cfg = arg.slice(13);
		else if (GIT_GLOBAL_SKIP_OPTS.has(arg)) i++;
		if (cfg && GIT_HOOKS_PATH_CFG_RE.test(cfg.trim())) return "overrides core.hooksPath via git config flag";
	}
	if (hasHooksPathConfigParam(shellVars.get("GIT_CONFIG_PARAMETERS") ?? ""))
		return "overrides core.hooksPath via GIT_CONFIG_PARAMETERS";
	const cfgCountRaw = shellVars.get("GIT_CONFIG_COUNT");
	if (cfgCountRaw && /^\d+$/.test(cfgCountRaw)) {
		const count = Number(cfgCountRaw);
		for (const [k, v] of shellVars) {
			const m = GIT_CONFIG_KEY_INDEX_RE.exec(k);
			if (m && Number(m[1]) < count && shellVars.has(`GIT_CONFIG_VALUE_${m[1]}`) && /^core\.hookspath$/i.test(v))
				return `overrides core.hooksPath via ${k}`;
		}
	}
	const spec = Object.hasOwn(GIT_HOOK_SPECS, parsed.subcommand) ? GIT_HOOK_SPECS[parsed.subcommand] : undefined;
	if (!spec) return undefined;
	const [shortN, shortReq, shortOpt, longList, boolLongList] = spec;
	const { rest } = parsed;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (arg === "--") break;
		if (GIT_NO_VERIFY_LONG_RE.test(arg)) return `bypasses git hooks via ${arg}`;
		if (arg.startsWith("--")) {
			const name = arg.slice(2);
			if (name && !name.includes("=")) {
				const valueLongs = longList.split(" ");
				const allLongs = [...valueLongs, ...boolLongList.split(" ")];
				const matches = allLongs.filter((o) => o.startsWith(name));
				if (valueLongs.includes(name) || (matches.length === 1 && valueLongs.includes(matches[0]!))) i++;
			}
			continue;
		}
		if (!arg.startsWith("-") || arg.length < 2) continue;
		for (let j = 1; j < arg.length; j++) {
			const ch = arg[j]!;
			if (shortN && ch === "n") return "bypasses git hooks via -n";
			if (shortReq.includes(ch)) {
				if (j === arg.length - 1) i++;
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
const GIT_SHELL_POS_PARAM_RE = /\$(?:\d+|[@*#]|\{(?:\d+|[@*#]))/;
function classifyShellArgv(
	argv: readonly string[],
	cwd: string,
	scopeCwd: string,
	repoTier: RepoTier,
	scratchDirs: readonly string[] = [],
	shellVars: ReadonlyMap<string, string> = new Map(),
	argVars: ReadonlyMap<string, string> = shellVars,
): EdgeOperation[] {
	if (argv.length === 0) return [];
	const tool = commandBasename(argv[0]!);
	const joined = argv.join(" ");
	const rest = argv.slice(1);
	const ops: EdgeOperation[] = [];
	const add = (cls: EdgeOperation["class"], reason: string) =>
		ops.push({ class: cls, operation: joined, reason: `${reason} (Tier 1)` });
	const pos = positionalArgs(rest);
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
			const hookBypass = detectGitHookBypass(argv, parsed, shellVars);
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
					const expanded = expandShellVars(target, argVars);
					if (!/[$`\0]/.test(expanded)) {
						const rawExpanded = expandTildeRaw(expanded);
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
type ShellWalkState = { cwd: string; readonly vars: Map<string, string>; physical?: boolean | "unknown" };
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
function resolveCdTarget(curCwd: string, raw: string, vars: ReadonlyMap<string, string>, physical = false): string {
	if (physical) return resolveEnvDir(curCwd, raw, vars);
	const target = expandShellVars(raw, vars),
		rawTarget = expandTildeRaw(target);
	return /[$`\0]/.test(target) ||
		isDriveRelativePath(rawTarget) ||
		(curCwd === UNKNOWN_CWD && !isFullyAbsolutePath(rawTarget))
		? UNKNOWN_CWD
		: nodePath.resolve(curCwd === UNKNOWN_CWD ? "/" : curCwd, rawTarget);
}
function applySetOptions(seg: readonly string[], state: { physical?: boolean | "unknown" }): boolean {
	if (commandBasename(seg[0]!) !== "set") return false;
	for (let j = 1; j < seg.length; j++) {
		const a = seg[j]!;
		if (a === "--" || a === "-" || !/^[+-][A-Za-z]+$/.test(a)) break;
		const on = a[0] === "-";
		for (let k = 1; k < a.length; k++) {
			if (a[k] === "P") state.physical = on;
			else if (a[k] === "o") {
				if ((a.slice(k + 1) || seg[++j]) === "physical") state.physical = on;
				break;
			}
		}
	}
	return true;
}
function applyDirectoryChange(
	seg: readonly string[],
	curCwd: string,
	envVars: ReadonlyMap<string, string>,
	defaultPhysical: boolean | "unknown" = false,
	argVars: ReadonlyMap<string, string> = envVars,
) {
	const cmd = commandBasename(seg[0]!);
	if (cmd === "popd") return UNKNOWN_CWD;
	if (cmd !== "cd" && cmd !== "pushd" && cmd !== "chdir") return undefined;
	let [j, physical] = [1, defaultPhysical];
	for (; j < seg.length; j++) {
		const a = seg[j]!;
		if (a === "--" && ++j) break;
		if (cmd === "pushd" ? /^[+-]/.test(a) : a.startsWith("-") && a !== "-" && !/^-[LPpe@]+$/.test(a))
			return UNKNOWN_CWD;
		if (cmd === "pushd" || !/^-[LPpe@]+$/.test(a)) break;
		for (const ch of a.slice(1)) if (ch === "L" || ch === "P") physical = ch === "P";
	}
	if ((j === seg.length && cmd === "pushd") || (j < seg.length && (seg.length - j > 1 || seg[j] === "-")))
		return UNKNOWN_CWD;
	const homeVar = lookupShellVar(envVars, "HOME");
	const cdpathVar = lookupShellVar(envVars, "CDPATH");
	if (homeVar === UNKNOWN_VAR && (j === seg.length || /^~(?:[\\/]|$)/.test(seg[j]!))) return UNKNOWN_CWD;
	const raw = j === seg.length ? (homeVar !== undefined ? homeVar || "$UNSET_HOME" : homedir()) : seg[j]!;
	const cdpath = cmd === "pushd" || j === seg.length ? "" : cdpathVar !== undefined ? cdpathVar : process.env.CDPATH;
	if ((cdpath === UNKNOWN_VAR || cdpath) && !/^(?:[\\/]|~(?:[\\/]|$)|\.\.?(?:[\\/]|$)|[a-zA-Z]:)/.test(raw))
		return UNKNOWN_CWD;
	return physical === "unknown"
		? UNKNOWN_CWD
		: resolveCdTarget(curCwd, raw, j === seg.length ? envVars : argVars, physical);
}
function resolveEnvDir(curCwd: string, raw: string | undefined, vars: ReadonlyMap<string, string>): string {
	const exp = raw ? expandShellVars(raw, vars) : "";
	if (!exp || /[$`\0]/.test(exp)) return UNKNOWN_CWD;
	const rawExp = expandTildeRaw(exp);
	if (isDriveRelativePath(rawExp) || (curCwd === UNKNOWN_CWD && !isFullyAbsolutePath(rawExp))) return UNKNOWN_CWD;
	try {
		return physicalPathSync(curCwd === UNKNOWN_CWD ? "/" : curCwd, rawExp);
	} catch {
		return UNKNOWN_CWD;
	}
}
function resolveGitShellAliasCwd(argv: readonly string[], curCwd: string, vars: ReadonlyMap<string, string>): string {
	if (vars.has("GIT_DIR") || vars.has("GIT_WORK_TREE")) return UNKNOWN_CWD;
	let effDir = curCwd;
	for (let i = 1; i < argv.length && argv[i]!.startsWith("-") && argv[i] !== "--"; i++) {
		const a = argv[i]!;
		if (a === "-C") effDir = resolveEnvDir(effDir, argv[++i], vars);
		else if (a.startsWith("-C") && a.length > 2) effDir = resolveEnvDir(effDir, a.slice(2), vars);
		else if (/^--(?:git-dir|work-tree)(?:=|$)/.test(a)) return UNKNOWN_CWD;
		else if (a === "-c" || a === "--config-env" || a === "--namespace") i++;
	}
	return effDir === UNKNOWN_CWD ? UNKNOWN_CWD : (findRepositoryGitDirectory(effDir, "readable")?.root ?? effDir);
}
type PeeledEnv = { argv: readonly string[]; vars: Map<string, string>; cwd: string } | { unreadable: true };
function peelEnvPrefix(
	argv: readonly string[],
	baseVars: ReadonlyMap<string, string>,
	baseCwd: string,
): PeeledEnv | undefined {
	let [cur, vars, cwd, splitCount] = [argv, undefined as Map<string, string> | undefined, baseCwd, 0];
	while (cur.length > 0 && commandBasename(cur[0]!) === "env") {
		const next = new Map(vars ?? baseVars);
		let [nextCwd, i, optsDone] = [cwd, 1, false];
		for (; i < cur.length; i++) {
			const a = cur[i]!;
			if (!optsDone) {
				if (a === "--") optsDone = true;
				else if (a === "-" || a === "-i" || a === "--ignore-environment") next.clear();
				else if (a === "-C" || a === "--chdir" || a.startsWith("--chdir="))
					nextCwd = resolveEnvDir(nextCwd, a.startsWith("--chdir=") ? a.slice(8) : cur[++i], baseVars);
				else if (a === "-u" || a === "--unset" || a.startsWith("--unset="))
					next.delete((a.startsWith("--unset=") ? a.slice(8) : cur[++i]) ?? "");
				else if (a === "-S" || a === "--split-string" || a.startsWith("-S") || a.startsWith("--split-string=")) {
					if (++splitCount > 4) return { unreadable: true };
					const separate = a === "-S" || a === "--split-string";
					const rawSplit = separate ? cur[i + 1] : a.startsWith("-S") ? a.slice(2) : a.slice(15);
					const splitWords = rawSplit === undefined ? undefined : splitEnvSplitString(rawSplit);
					if (!splitWords) return { unreadable: true };
					cur = [...cur.slice(0, i), ...splitWords, ...cur.slice(i + (separate ? 2 : 1))];
					i--;
				} else if (a.startsWith("-")) return { unreadable: true };
				else optsDone = true;
				if (!optsDone || a === "--") continue;
			}
			const m = SHELL_VAR_ASSIGN_RE.exec(a);
			if (!m) break;
			next.set(m[1]!, m[2]!);
		}
		if (i >= cur.length) return undefined;
		cur = cur.slice(i);
		vars = next;
		cwd = nextCwd;
	}
	return vars ? { argv: cur, vars, cwd } : undefined;
}
function posixShellInlineScript(argv: readonly string[]): string | undefined {
	if (!/^(?:sh|bash|dash|ash|zsh|ksh|mksh)$/.test(commandBasename(argv[0] ?? ""))) return undefined;
	for (let i = 1; i < argv.length; i++) {
		const a = argv[i]!;
		if (a === "-o" || a === "+o") i++;
		else if (/^-[a-z]*c[a-z]*$/i.test(a)) return argv[i + 1] ?? "";
		else if (a === "-s" || a === "--" || (!a.startsWith("-") && !a.startsWith("+"))) return undefined;
	}
	return undefined;
}
const SINGLE_CHILD_WRAPPER_RE =
	/^(?:command|sudo|doas|nice|nohup|timeout|stdbuf|time|exec|ionice|chrt|taskset|setsid|strace|ltrace|xargs)$/;
const withQuotedTail = (body: string, tail: readonly string[]): string =>
	tail.length > 0 ? `${body} ${tail.map(quotePosixArg).join(" ")}` : body;
function classifyEffectiveCommand(
	seg: readonly string[],
	cwd: string,
	ctx: WalkCtx,
	baseVars: ReadonlyMap<string, string>,
	depth = 0,
	argVars: ReadonlyMap<string, string> = baseVars,
): EdgeOperation[] {
	const { scopeCwd, repoTier, scratchDirs, budget } = ctx;
	if (budget.visits > MAX_COMPOUND_VISITS) return [];
	if (depth > MAX_SHELL_COMPOUND_DEPTH) return [ungrantable(seg.join(" "), "nested depth exceeded (Tier 1)")];
	const [ops, seen] = [[] as EdgeOperation[], new Set<string>()];
	let [cur, curCwd, curVars] = [seg, cwd, baseVars];
	const failUnclassified = (reason = "nested command could not be classified", op = cur.join(" ")) =>
		ops.push({ class: "settings.authority", operation: op, reason: `${reason} (Tier 1)` });
	const evalInline = (s: string, inlineCwd = curCwd, inlineVars = curVars): EdgeOperation[] => {
		const st = { cwd: inlineCwd, vars: new Map(inlineVars) };
		const parsed = classifyPosixCommand(s, st, ctx, depth + 1);
		if (parsed !== undefined) return parsed;
		const lexed = depth + 1 > MAX_SHELL_COMPOUND_DEPTH ? undefined : lexShellCommand(s);
		if (!lexed?.ok)
			return [
				{ class: "settings.authority", operation: s, reason: "nested command could not be classified (Tier 1)" },
			];
		return applySimpleLexedSegments(lexed.segments, st, ctx, depth + 1);
	};
	let hop = 0;
	for (; hop < 16 && cur.length > 0; hop++) {
		const p = peelEnvPrefix(cur, curVars, curCwd);
		if (p && "unreadable" in p) {
			failUnclassified("unrecognized env option");
			break;
		}
		if (p) [cur, curVars, curCwd] = [p.argv, p.vars, p.cwd];
		if (cur.length === 0) break;
		const script = posixShellInlineScript(cur);
		if (script !== undefined) {
			ops.push(...evalInline(script));
			break;
		}
		const key = `${curCwd}\0${cur.join("\0")}`;
		if (seen.has(key)) break;
		seen.add(key);
		ops.push(...classifyShellArgv(cur, curCwd, scopeCwd, repoTier, scratchDirs, curVars, argVars));
		const tool = commandBasename(cur[0]!);
		if (tool === "git") {
			const alias = parseGitInlineAlias(cur);
			if (alias?.kind === "shell") {
				if (alias.rest.length > 0 && GIT_SHELL_POS_PARAM_RE.test(alias.body))
					failUnclassified("git shell alias with positional parameter expansion");
				else
					ops.push(
						...evalInline(withQuotedTail(alias.body, alias.rest), resolveGitShellAliasCwd(cur, curCwd, curVars)),
					);
				break;
			}
			if (alias?.kind === "unreadable") {
				failUnclassified(alias.reason);
				break;
			}
			if (alias?.kind === "git") {
				cur = ["git", ...alias.globals, ...alias.words, ...alias.rest];
				if (!seen.has(`${curCwd}\0${cur.join("\0")}`)) continue;
				failUnclassified("cyclic git alias");
			}
			break;
		}
		const invs = argvExecutions(cur).invocations;
		if (invs.length > 1 && SINGLE_CHILD_WRAPPER_RE.test(tool)) {
			cur = invs[1]!;
			continue;
		}
		const skipCounts = new Map<string, number>();
		const skipChildren = (list: readonly (readonly string[])[]) => {
			for (const c of list) skipCounts.set(c.join("\0"), (skipCounts.get(c.join("\0")) ?? 0) + 1);
		};
		for (const inv of invs.slice(1)) {
			if (!inv.length) continue;
			if (budget.visits > MAX_COMPOUND_VISITS) break;
			const rawKey = inv.join("\0");
			const skipped = skipCounts.get(rawKey) ?? 0;
			if (skipped > 0) {
				skipCounts.set(rawKey, skipped - 1);
				continue;
			}
			const ep = peelEnvPrefix(inv, curVars, curCwd);
			if (ep && "unreadable" in ep) {
				skipChildren(argvExecutions(inv).invocations.slice(1));
				failUnclassified("unrecognized env option", inv.join(" "));
				continue;
			}
			const [eff, effVars, effCwd] = [ep?.argv ?? inv, ep?.vars ?? curVars, ep?.cwd ?? curCwd];
			const effTool = commandBasename(eff[0] ?? "");
			const sub = posixShellInlineScript(eff);
			const recurse = Boolean(ep) || effTool === "git" || SINGLE_CHILD_WRAPPER_RE.test(effTool);
			if (sub !== undefined) {
				skipChildren(argvExecutions(inv).invocations.slice(1));
				ops.push(...evalInline(sub, effCwd, effVars));
			} else if (recurse) {
				skipChildren(argvExecutions(inv).invocations.slice(1));
				ops.push(...classifyEffectiveCommand(eff, effCwd, ctx, effVars, depth + 1));
			} else {
				const ck = `${effCwd}\0${eff.join("\0")}`;
				if (seen.has(ck)) continue;
				seen.add(ck);
				ops.push(...classifyShellArgv(eff, effCwd, scopeCwd, repoTier, scratchDirs, effVars));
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
	const clone = (c: ShellWalkState): ShellWalkState => ({ cwd: c.cwd, vars: new Map(c.vars), physical: c.physical });
	const inspectToken = (token: ShellToken | undefined, localState: ShellWalkState): void => {
		if (!token?.expansions?.length) return;
		for (const script of extractNestedExpansionScripts(token.expansions).scripts) {
			if (budget.visits > MAX_COMPOUND_VISITS) return;
			const ns = clone(localState);
			const nestedOps = classifyPosixCommand(script, ns, ctx, d + 1);
			if (nestedOps) ops.push(...nestedOps);
			else {
				const lexed = lexShellCommand(script);
				if (lexed.ok)
					for (const s of lexed.segments) {
						if (!spendBudget(budget, ops)) return;
						ops.push(...classifyEffectiveCommand(s, ns.cwd, ctx, ns.vars, d + 1));
					}
			}
		}
	};
	const handleSimple = (
		rawWords: readonly (ShellToken | string)[],
		ts: ShellWalkState,
		touched?: Set<string>,
		allowUnset = false,
	) => {
		const { prefix, seg: rawSeg } = splitShellPrefixTokens(rawWords);
		const seg = rawSeg.map((w) => (typeof w === "string" ? w : w.value));
		if (seg.length === 0) {
			for (const p of prefix) applyShellAssignment(p.name, p.value, ts, scratchDirs, touched, p.rawValue);
			return;
		}
		const cmdVars = new Map(ts.vars);
		for (const p of prefix)
			applyShellAssignment(p.name, p.value, { cwd: ts.cwd, vars: cmdVars }, scratchDirs, undefined, p.rawValue);
		const cmdName = commandBasename(seg[0]!);
		let [sawF, sawV, readVar] = [false, false, false];
		const poisonAll = () => {
			ts.vars.set("*", UNKNOWN_VAR);
			for (const k of ts.vars.keys()) [ts.vars.set(k, UNKNOWN_VAR), touched?.add(k)];
			touched?.add("*");
		};
		const drop = (tok: ShellToken | string, flagLen = 0) => {
			const exp = expandPosixShellWord(tok, ts.vars, { strictFallback: true });
			if (cmdName === "read") readVar = true;
			if (exp.unresolved) return poisonAll();
			const resolved = flagLen > 0 ? exp.value.slice(flagLen) : exp.value;
			if (!/^[A-Za-z_]\w*(?:\[[^\]]*\])?$/u.test(resolved)) {
				if (exp.expanded) poisonAll();
				return;
			}
			const name = resolved.replace(/\[.*$/u, "");
			if (cmdName !== "unset" || resolved.includes("[")) ts.vars.set(name, UNKNOWN_VAR);
			else if (name === "TMPDIR" || name === "CDPATH") ts.vars.set(name, "");
			else ts.vars.delete(name);
			touched?.add(name);
		};
		const isDecl = /^(?:export|declare|typeset|local|readonly)$/u.test(cmdName);
		if (isDecl || cmdName === "unset" || cmdName === "read" || cmdName === "printf") {
			const redecl = /^(?:declare|local|typeset)$/u.test(cmdName);
			for (let j = 1, end = false; j < seg.length; j++) {
				const a = seg[j]!;
				const pv = cmdName === "printf" && !end && a.startsWith("-v");
				if (!end && a === "--") end = true;
				else if (pv && a.length === 2 && rawSeg[j + 1]) drop(rawSeg[++j]!);
				else if (pv && a.length > 2) drop(rawSeg[j]!, 2);
				else if (cmdName === "printf") {
					if (end) break;
				} else if (!end && cmdName === "read" && a.startsWith("-") && a.length > 1) {
					for (let k = 1; k < a.length; k++) {
						const ch = a[k]!;
						if (ch === "a" || "dinNptu".includes(ch)) {
							if (ch === "a" && a.slice(k + 1)) drop(rawSeg[j]!, k + 1);
							else if (ch === "a" && rawSeg[j + 1]) drop(rawSeg[++j]!);
							else if (ch !== "a" && k + 1 === a.length) j++;
							break;
						}
					}
				} else if (!end && a.startsWith("-")) {
					if (cmdName === "unset") [sawF, sawV] = [sawF || a.includes("f"), sawV || a.includes("v")];
				} else if (isDecl) {
					const tok = rawSeg[j]!;
					const exp = expandPosixShellWord(tok, ts.vars, { strictFallback: true });
					if (exp.unresolved) poisonAll();
					else {
						const ea = exp.value;
						const m = SHELL_VAR_ASSIGN_RE.exec(ea);
						if (m && !exp.expanded && allowUnset) {
							const rawTok = typeof tok === "string" ? undefined : tok.raw;
							const rawAssign = rawTok ? SHELL_VAR_ASSIGN_RE.exec(rawTok) : undefined;
							if (rawTok !== undefined && !rawAssign) drop(m[1]!);
							else applyShellAssignment(m[1]!, m[2]!, ts, scratchDirs, touched, rawAssign?.[2]);
						} else if (m || /^[A-Za-z_]\w*\+=/u.test(ea)) {
							const target = ea.replace(/\+?=.*/su, "");
							if (/^[A-Za-z_]\w*(?:\[[^\]]*\])?$/u.test(target)) drop(target);
							else if (exp.expanded) poisonAll();
						} else if ((redecl || (cmdName === "export" && ea === "CDPATH")) && /^[A-Za-z_]\w*$/u.test(ea))
							drop(ea);
					}
				} else if (cmdName !== "unset" || (!(sawF && sawV) && !sawF)) drop(rawSeg[j]!);
			}
			if (cmdName === "read" && !readVar) drop("REPLY");
			return;
		}
		if (applySetOptions(seg, ts)) return;
		const nextDir = applyDirectoryChange(seg, ts.cwd, cmdVars, ts.physical ?? false, ts.vars);
		if (nextDir !== undefined) ts.cwd = nextDir;
		else ops.push(...classifyEffectiveCommand(seg, ts.cwd, ctx, cmdVars, d, ts.vars));
	};
	const parsed = parseShellCompound(tokens, { allowHereDocuments: true });
	if (typeof parsed === "string") {
		for (const token of tokens) {
			if (budget.visits > MAX_COMPOUND_VISITS) break;
			inspectToken(token, st);
		}
		const lexed = lexShellCommand(cmd);
		if (!lexed.ok) return ops.length > 0 ? ops : undefined;
		const fb = clone(st);
		for (const rawSeg of lexed.segments) {
			if (!spendBudget(budget, ops)) break;
			handleSimple(rawSeg, fb, undefined, false);
		}
		return ops;
	}
	const mergeStates = (a: ShellWalkState, b: ShellWalkState, touched?: Set<string>): ShellWalkState => {
		const vars = new Map<string, string>();
		for (const k of new Set([...a.vars.keys(), ...b.vars.keys()])) {
			if (k === "*") {
				vars.set("*", UNKNOWN_VAR);
				touched?.add("*");
			} else if (a.vars.get(k) === b.vars.get(k)) {
				const v = a.vars.get(k);
				if (v !== undefined) vars.set(k, v);
			} else {
				vars.set(k, UNKNOWN_VAR);
				touched?.add(k);
			}
		}
		return {
			cwd: a.cwd === b.cwd ? a.cwd : UNKNOWN_CWD,
			physical: a.physical === b.physical ? a.physical : "unknown",
			vars,
		};
	};
	const execNode = (node: ShellCompoundNode, cur: ShellWalkState, touched?: Set<string>): boolean => {
		if (!spendBudget(budget, ops)) {
			[cur.cwd, cur.physical] = [UNKNOWN_CWD, "unknown"];
			return false;
		}
		for (const redir of node.redirections) inspectToken(redir.target, cur);
		if (node.kind === "simple") {
			const ts = node.piped ? clone(cur) : cur;
			for (const w of node.words) inspectToken(w, ts);
			handleSimple(node.words, ts, node.piped ? undefined : touched, true);
		} else if (node.kind === "group") {
			const iso = node.subshell || node.piped;
			walkNodes(node.body, iso ? clone(cur) : cur, iso ? undefined : touched);
		} else if (node.kind === "if" || node.kind === "case" || node.kind === "loop") {
			const bt = new Set<string>(node.kind === "loop" && node.variable ? [node.variable.value] : []);
			let [nextCwd, nextPhysical] = [cur.cwd, cur.physical];
			const dropVars = (s: ShellWalkState) => {
				for (const n of bt) s.vars.set(n, UNKNOWN_VAR);
			};
			const run = (list: readonly ShellCompoundNode[], base: ShellWalkState) => {
				const st = clone(base);
				walkNodes(list, st, bt);
				if (st.cwd !== cur.cwd) nextCwd = UNKNOWN_CWD;
				if (st.physical !== cur.physical) nextPhysical = "unknown";
				return st;
			};
			if (node.kind === "if")
				for (let i = 0, b = cur; i < node.lists.length; i += 2) {
					b = run(node.lists[i]!, b);
					if (i + 1 < node.lists.length) run(node.lists[i + 1]!, b);
				}
			else if (node.kind === "loop") {
				run(node.body, run(node.condition, cur));
				const changed = nextCwd !== cur.cwd || nextPhysical !== cur.physical;
				const newTaint = changed || [...bt].some((n) => cur.vars.get(n) !== UNKNOWN_VAR);
				if (budget.visits <= MAX_COMPOUND_VISITS && newTaint) {
					const it: ShellWalkState = { cwd: nextCwd, vars: new Map(cur.vars), physical: nextPhysical };
					dropVars(it);
					run(node.body, run(node.condition, it));
				}
			} else for (const list of node.lists) run(list, cur);
			[cur.cwd, cur.physical] = [nextCwd, nextPhysical];
			dropVars(cur);
			for (const name of bt) touched?.add(name);
		}
		return true;
	};
	const assignState = (dst: ShellWalkState, src: ShellWalkState) => {
		[dst.cwd, dst.physical] = [src.cwd, src.physical];
		dst.vars.clear();
		for (const [k, v] of src.vars) dst.vars.set(k, v);
	};
	const execPipeline = (stages: readonly ShellCompoundNode[], target: ShellWalkState, touched?: Set<string>) => {
		if (stages.length === 1) return execNode(stages[0]!, target, touched);
		let last = target;
		for (const s of stages) {
			last = clone(target);
			if (!execNode(s, last)) return false;
		}
		assignState(target, mergeStates(target, last, touched));
		return true;
	};
	const walkNodes = (nodes: readonly ShellCompoundNode[], cur: ShellWalkState, touched?: Set<string>): void => {
		const pipes: Array<{ listOp?: "&&" | "||"; stages: ShellCompoundNode[] }> = [];
		for (const n of nodes) {
			if (n.piped && pipes.length > 0) pipes[pipes.length - 1]!.stages.push(n);
			else pipes.push({ listOp: n.listOp, stages: [n] });
		}
		let [andSt, orSt] = [undefined as ShellWalkState | undefined, undefined as ShellWalkState | undefined];
		const flush = () => {
			if (!andSt || !orSt) return;
			assignState(cur, mergeStates(andSt, orSt, touched));
			[andSt, orSt] = [undefined, undefined];
		};
		for (let i = 0; i < pipes.length; i++) {
			const pipe = pipes[i]!;
			if (pipe.listOp === "&&" || pipe.listOp === "||") {
				andSt ??= clone(cur);
				orSt ??= clone(cur);
				const isAnd = pipe.listOp === "&&";
				const target = isAnd ? andSt : orSt;
				const skipped = clone(target);
				if (!execPipeline(pipe.stages, target, touched)) {
					[cur.cwd, cur.physical] = [UNKNOWN_CWD, "unknown"];
					return;
				}
				const joined = mergeStates(skipped, target, touched);
				if (isAnd) orSt = mergeStates(orSt, joined, touched);
				else andSt = mergeStates(andSt, joined, touched);
			} else {
				flush();
				if (!execPipeline(pipe.stages, cur, touched)) return;
				if (pipes[i + 1]?.listOp) [andSt, orSt] = [clone(cur), clone(cur)];
			}
		}
		flush();
	};
	walkNodes(parsed, st);
	return ops;
}
function applySimpleLexedSegments(segs: readonly (readonly string[])[], st: ShellWalkState, ctx: WalkCtx, depth = 0) {
	const ops: EdgeOperation[] = [];
	const lexState: ShellWalkState = { cwd: st.cwd, vars: new Map(st.vars) };
	for (const rawSeg of segs) {
		if (!spendBudget(ctx.budget, ops)) break;
		const { prefix, seg: rawTail } = splitShellPrefixTokens(rawSeg);
		const seg = rawTail.map((w) => (typeof w === "string" ? w : w.value));
		if (seg.length === 0) {
			for (const p of prefix) lexState.vars.set(p.name, expandShellVars(p.value, lexState.vars));
			continue;
		}
		const cmdVars = new Map(lexState.vars);
		for (const p of prefix) cmdVars.set(p.name, expandShellVars(p.value, cmdVars));
		if (applySetOptions(seg, lexState)) continue;
		const nextDir = applyDirectoryChange(seg, lexState.cwd, cmdVars, lexState.physical ?? false, lexState.vars);
		if (nextDir !== undefined) lexState.cwd = nextDir;
		else ops.push(...classifyEffectiveCommand(seg, lexState.cwd, ctx, cmdVars, depth, lexState.vars));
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
	const init: ShellWalkState = { cwd: input.cwd, vars: new Map() };
	if ((name === "bash" || name === "shell") && cmd !== undefined) {
		const compoundOps = classifyPosixCommand(cmd, init, ctx, 0);
		if (compoundOps !== undefined) return compoundOps;
	}
	if ((name === "bash" || name === "shell" || name === "powershell") && cmd !== undefined) {
		const lexed = lexShellCommand(cmd);
		if (lexed.ok) return applySimpleLexedSegments(lexed.segments, init, ctx);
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
