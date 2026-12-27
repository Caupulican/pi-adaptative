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
	applyPwdChange,
	applyShellDeclBuiltin,
	applyShellPrefixes,
	applyWordExpansionsInOrder,
	assignShellWalkState,
	bodyMayEarlyExit,
	cloneShellWalkState,
	copyShellWalkSetsInto,
	dropTouchedVars,
	initInlineShellState,
	initShellBranchAcc,
	mergeShellBranchInto,
	mergeShellWalkStates,
	poisonShellWalkState,
	type ShellWalkState,
	shellWalkStatesEqual,
	type WordExpansionHooks,
	walkShellLoop,
} from "./repo-tier-shell-decl.ts";
import {
	classifyUnresolvedSecurityArgs,
	detectGitHookBypass,
	hereDocPrepassIssue,
	isGitWorktreeDiscard,
	isUnsafeUnjudgedShellExecution,
	mapHereDocTargets,
	peelEnvPrefix,
	peelInProcessBuiltinWrappers,
	posixShellInlineScript,
} from "./repo-tier-shell-env.ts";
import {
	applyDirectoryChange,
	applySetOptions,
	buildCommandEnvVars,
	type ExpandedShellArg,
	expandCallerPosixWords,
	expandTildeRaw,
	findDeleteRoots,
	isDriveRelativePath,
	isFullyAbsolutePath,
	isTempOrScratchPath,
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
const fileStatSig = (s: { mtimeMs: number; ctimeMs: number; size: number; ino: number }) =>
	`${s.mtimeMs}\0${s.ctimeMs}\0${s.size}\0${s.ino}`;
type CachedManifest = {
	path: string;
	sig: string;
	manifest?: RepoTiersManifest;
	compiled: Array<{ tier: RepoTier; paths: RegExp[]; remotes: RegExp[] }>;
};
let cachedManifest: CachedManifest | undefined;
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
function loadCachedManifest(agentDir: string) {
	const filePath = configFile(agentDir, REPO_TIERS_FILE_NAME);
	try {
		const sig = fileStatSig(statSync(filePath));
		if (cachedManifest?.path === filePath && cachedManifest.sig === sig) return cachedManifest;
		const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
		const manifest = isValidManifest(parsed) ? parsed : undefined;
		const compiled = (manifest?.rules ?? []).map((r) => ({
			tier: r.tier,
			paths: (r.matchPaths ?? []).map((p) => compilePatternRegex(p, true)),
			remotes: (r.matchRemotes ?? []).map((p) => compilePatternRegex(p, false)),
		}));
		cachedManifest = { path: filePath, sig, manifest, compiled };
		return cachedManifest;
	} catch {
		cachedManifest = undefined;
		return undefined;
	}
}
/** Load and stat-cache `<agentDir>/repo-tiers.json`; returns undefined when absent or malformed. */
export function loadRepoTiersManifest(agentDir: string): RepoTiersManifest | undefined {
	return loadCachedManifest(agentDir)?.manifest;
}
function parseRemoteUrlsFromGitConfig(configText: string): string[] {
	const urls: string[] = [];
	let inRemote = false;
	for (const rawLine of configText.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || /^[#;]/.test(line)) continue;
		if (line.startsWith("[")) inRemote = /^\[remote\s+"[^"]+"\]$/i.test(line);
		else if (inRemote) {
			const match = /^url\s*=\s*(.+)$/i.exec(line);
			if (match?.[1]) urls.push(match[1].trim());
		}
	}
	return urls;
}
const gitRemoteCache = new Map<string, { sig: string; urls: string[] }>();
/** Read git remote URLs via pure filesystem walk (supports standard repos and git worktrees). */
export function readGitRemoteUrls(cwd: string): string[] {
	const resolvedCwd = nodePath.resolve(cwd);
	const gitDir = findRepositoryGitDirectory(resolvedCwd, "readable")?.gitDir;
	if (!gitDir) {
		gitRemoteCache.delete(resolvedCwd);
		return [];
	}
	let common: string | undefined;
	try {
		common = readCommonGitDir(gitDir);
	} catch {}
	const cfgs: Array<[string, boolean]> = [];
	let sig = "";
	for (const dir of common && common !== gitDir ? [gitDir, common] : [gitDir]) {
		const cfg = nodePath.join(dir, "config");
		try {
			sig += `${cfg}\0${fileStatSig(statSync(cfg))}\n`;
			cfgs.push([cfg, true]);
		} catch {
			sig += `${cfg}\0missing\n`;
			cfgs.push([cfg, false]);
		}
	}
	const hit = gitRemoteCache.get(resolvedCwd);
	if (hit?.sig === sig) {
		gitRemoteCache.delete(resolvedCwd);
		gitRemoteCache.set(resolvedCwd, hit);
		return [...hit.urls];
	}
	const urls = new Set<string>();
	let cacheable = true;
	for (const [cfg, ok] of cfgs) {
		if (!ok) continue;
		try {
			for (const url of parseRemoteUrlsFromGitConfig(readFileSync(cfg, "utf8"))) urls.add(url);
		} catch {
			cacheable = false;
		}
	}
	const list = [...urls];
	if (cacheable) {
		if (gitRemoteCache.size >= 64) gitRemoteCache.delete(gitRemoteCache.keys().next().value!);
		gitRemoteCache.set(resolvedCwd, { sig, urls: list });
	} else gitRemoteCache.delete(resolvedCwd);
	return [...list];
}
/** Resolve effective repo trust tier for `cwd`, or `undefined` when unconfigured. */
export function resolveRepoTier(input: {
	cwd: string;
	agentDir: string;
	explicitTier?: RepoTier;
	remotes?: readonly string[];
}): RepoTier | undefined {
	if (input.explicitTier) return input.explicitTier;
	const loaded = loadCachedManifest(input.agentDir);
	if (!loaded?.manifest) return undefined;
	const { manifest, compiled } = loaded;
	const resolvedCwd = nodePath.resolve(input.cwd);
	const normCwd = normalizeSlashes(resolvedCwd);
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
		for (const rule of compiled)
			if (
				rule.tier === slot &&
				(rule.paths.some((re) => re.test(normCwd)) || rule.remotes.some((re) => remotes.some((r) => re.test(r))))
			)
				return slot;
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
const GIT_WORKTREE_DISCARD_SUBCMDS = new Set(["reset", "clean", "checkout", "restore", "stash"]);
const normalizeArgs = (seg: readonly (ExpandedShellArg | string)[]): ExpandedShellArg[] =>
	seg.map((a) => (typeof a === "string" ? toExpandedArg(a) : a));
const DELETE_TOOLS = new Set(["rm", "unlink", "shred", "remove-item", "ri", "del", "erase", "rd", "rmdir"]);
const positionalArgs = (argv: readonly string[]): string[] => argv.filter((token) => !token.startsWith("-"));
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
		const reason = "nested command could not be classified (Tier 1)";
		return [...prefixOps, { class: "settings.authority" as const, operation: s, reason }];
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
			isUnsafeUnjudgedShellExecution(execRes.unjudged)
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
function runMapfileCallback(
	cb: ExpandedShellArg | undefined,
	ts: ShellWalkState,
	t: Set<string> | undefined,
	why: string | undefined,
	classify: (cmd: string, state: ShellWalkState) => EdgeOperation[] | undefined,
	ops: EdgeOperation[],
	canContinue: () => boolean,
): void {
	const cbCmd = cb && !cb.unresolved && !why ? `${cb.value} "$?" "$?"` : (cb?.value ?? "mapfile");
	let err = !cb || cb.unresolved || why ? (why ?? "mapfile callback is unresolved") : undefined;
	for (let pass = 0; !err && pass < 8; pass++) {
		const next = cloneShellWalkState(ts);
		const cbOps = canContinue() ? classify(cbCmd, next) : undefined;
		if (cbOps) ops.push(...cbOps);
		if (!canContinue()) err = "mapfile callback budget exceeded";
		else if (!cbOps) err = "mapfile callback could not be classified";
		else {
			const merged = mergeShellWalkStates(ts, next, t);
			if (shellWalkStatesEqual(ts, merged)) return;
			assignShellWalkState(ts, merged);
		}
	}
	poisonShellWalkState(ts, t);
	[ts.cwd, ts.physical, ts.allexport] = [UNKNOWN_CWD, "unknown", "unknown"];
	const reason = `${err ?? "mapfile callback did not converge"} (Tier 1)`;
	ops.push({ class: "settings.authority", operation: cbCmd, reason });
}
function classifyPosixCommand(cmd: string, st: ShellWalkState, ctx: WalkCtx, d: number): EdgeOperation[] | undefined {
	if (d > MAX_SHELL_COMPOUND_DEPTH) return [ungrantable(cmd, "nested depth exceeded (Tier 1)")];
	const { scratchDirs, budget } = ctx;
	const stripped = stripPosixHereDocumentBodies(cmd);
	const tokens = tokenizeShellCommand(stripped.text, "posix", { compound: true });
	if (!tokens) return undefined;
	const ops: EdgeOperation[] = [];
	const hdErr = hereDocPrepassIssue(stripped);
	if (hdErr) {
		poisonShellWalkState(st);
		ops.push({ class: "settings.authority", operation: cmd, reason: `${hdErr} (Tier 1)` });
	}
	let hereDocMap: Map<ShellToken, string> | "mismatch" | undefined;
	const wordHooks = (localState: ShellWalkState, mutate = true): WordExpansionHooks => ({
		mutate,
		onNestedScript: (script) => {
			if (budget.visits > MAX_COMPOUND_VISITS) return;
			const ns = cloneShellWalkState(localState);
			const reason = "nested command could not be parsed (Tier 1)";
			const nested = classifyPosixCommand(script, ns, ctx, d + 1);
			ops.push(...(nested ?? [{ class: "settings.authority", operation: script, reason }]));
		},
		onUnresolved: (reason) => ops.push({ class: "settings.authority", operation: cmd, reason: `${reason} (Tier 1)` }),
	});
	const visitWord = (w: ShellToken | string, s: ShellWalkState, t?: Set<string>, mutate = true, inHereDoc = false) =>
		applyWordExpansionsInOrder(w, s, t, wordHooks(s, mutate), inHereDoc);
	const execRedirs = (redirs: ShellCompoundNode["redirections"], cur: ShellWalkState, touched?: Set<string>) => {
		for (const redir of redirs) {
			if (!redir.target) continue;
			if (/^\d*<<-?$/u.test(redir.operator)) {
				const hdBody = hereDocMap instanceof Map ? hereDocMap.get(redir.target) : undefined;
				if (hdBody !== undefined) visitWord(hdBody, cur, touched, true, true);
			} else visitWord(redir.target, cur, touched);
		}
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
		const peeled = peelShellBuiltin(expandedSeg, ts, ops, touched);
		if (!peeled) return sameOf(ts);
		const { args, cmdName } = peeled;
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
		const inProcVars = shellVars(ts, prefix, scratchDirs, false, preRedirVars);
		const nextDir = applyDirectoryChange(args, ts.cwd, inProcVars, ts.physical ?? false, ts.envCleared);
		if (nextDir !== undefined) {
			const fail = cloneShellWalkState(ts);
			applyPwdChange(ts, nextDir, touched);
			return { ok: ts, fail };
		}
		const childVars = shellVars(ts, prefix, scratchDirs, true, preRedirVars);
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
		for (const body of stripped.hereDocBodies ?? []) {
			if (budget.visits > MAX_COMPOUND_VISITS) break;
			if (body !== null) visitWord(body, fb, undefined, false, true);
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
	const mappedHereDocs = mapHereDocTargets(tokens, stripped.hereDocBodies);
	if (mappedHereDocs === "mismatch") {
		poisonShellWalkState(st);
		ops.push({ class: "settings.authority", operation: cmd, reason: "Here-document mapping mismatch (Tier 1)" });
	} else hereDocMap = mappedHereDocs;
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
		if (node.kind === "loop") {
			walkShellLoop(node, cur, t, {
				visitWord,
				wordHooks,
				runNodes: (list, base, touched) => walkNodes(list, base, touched) ?? sameOf(base),
				canContinue: () => budget.visits <= MAX_COMPOUND_VISITS,
			});
		} else if (node.kind === "if" || node.kind === "case") {
			const bt = new Set<string>();
			let patState = cur;
			if (node.kind === "case") {
				visitWord(node.word, cur, t);
				patState = cloneShellWalkState(cur);
				for (const p of node.patterns) visitWord(p, patState, bt);
			}
			const acc = initShellBranchAcc(cur);
			if (node.kind === "case") mergeShellBranchInto(acc, cur, patState);
			const run = (list: readonly ShellCompoundNode[], base: ShellWalkState): ShellOutcome => {
				const st = cloneShellWalkState(base);
				const out = walkNodes(list, st, bt) ?? sameOf(st);
				mergeShellBranchInto(acc, cur, st);
				return out;
			};
			if (node.kind === "if")
				for (let i = 0, b = cur; i < node.lists.length; i += 2) {
					const cond = run(node.lists[i]!, b);
					if (i + 1 < node.lists.length) run(node.lists[i + 1]!, cond.ok);
					b = cond.fail;
				}
			else for (const list of node.lists) run(list, patState);
			[cur.cwd, cur.physical, cur.allexport] = [acc.cwd, acc.physical, acc.allexport];
			copyShellWalkSetsInto(cur, acc.namerefs, acc.transformed, acc.integerVars);
			dropTouchedVars(cur, bt, acc.vars, !node.lists.some(bodyMayEarlyExit));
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
function peelShellBuiltin(
	expanded: readonly ExpandedShellArg[],
	st: ShellWalkState,
	ops: EdgeOperation[],
	touched?: Set<string>,
): { args: ExpandedShellArg[]; cmdName: string } | undefined {
	const peeled = peelInProcessBuiltinWrappers(expanded);
	if (peeled.kind === "noop") return undefined;
	if (peeled.kind === "unresolved") {
		poisonShellWalkState(st, touched);
		const op = expanded.map((a) => a.value).join(" ");
		ops.push({ class: "settings.authority", operation: op, reason: `${peeled.reason} (Tier 1)` });
		return undefined;
	}
	const cmdName = commandBasename(peeled.args[0]!.value);
	if (cmdName === "eval" || cmdName === "." || cmdName === "source") {
		poisonShellWalkState(st, touched);
		[st.cwd, st.physical, st.allexport] = [UNKNOWN_CWD, "unknown", "unknown"];
	}
	return { args: peeled.args, cmdName };
}
const shellVars = (
	s: ShellWalkState,
	prefix: Parameters<typeof buildCommandEnvVars>[0],
	scratchDirs: readonly string[],
	exportedOnly: boolean,
	readVars?: ReadonlyShellVarMap,
) =>
	buildCommandEnvVars(prefix, s.cwd, s.vars, scratchDirs, {
		exportedOnly,
		envCleared: s.envCleared,
		namerefs: s.namerefs,
		transformed: s.transformed,
		integerVars: s.integerVars,
		...(readVars ? { readVars } : {}),
	});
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
		const peeled = peelShellBuiltin(expanded, lexState, ops);
		if (!peeled) continue;
		const { args } = peeled;
		if (applySetOptions(args, lexState)) continue;
		const inProcVars = shellVars(lexState, prefix, ctx.scratchDirs, false);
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
			const childVars = shellVars(lexState, prefix, ctx.scratchDirs, true);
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
	if ((name === "bash" || name === "shell") && cmd !== undefined)
		return (
			classifyPosixCommand(cmd, init, ctx, 0) ?? [
				{ class: "settings.authority", operation: cmd, reason: "shell command could not be parsed (Tier 1)" },
			]
		);
	if (name === "powershell" && cmd !== undefined) {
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
