/**
 * Repo-aware Tier 1 / Tier 2 approval policy loaded from `<agentDir>/repo-tiers.json`
 * (or explicit `edge.repoTier` settings) and enforced deterministically at the tool boundary.
 *
 * Tier 1 operations remain hard-gated even when `edge.mode === "yolo"`; Tier 2 (`personal`)
 * allows reversible ordinary work (edits, builds, commits, non-force pushes) to proceed without
 * confirmation prompts.
 */

import { readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import nodePath from "node:path";
import { lexShellCommand } from "../../kernel/git-shell-lexer.ts";
import type { BeforeToolCallResult } from "../../kernel/index.ts";
import type { RepoTier, RepoTierOverride, RepoTierRule, RepoTiersManifest } from "../../kernel/l2a-policy-ports.ts";
import { getL2bRuntimePort } from "../../kernel/l2b-runtime-ports.ts";
import { findRepositoryGitDirectory, readCommonGitDir } from "../../kernel/path-scope.ts";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import { normalizeSlashes, pathContains } from "../../kernel/utils/paths.ts";
import type { OwnerRulePolicy } from "../project-rules/durable-owner-rules.ts";
import { configFile, REPO_TIERS_FILE_NAME } from "../storage/agent-paths.ts";
import { expandPath } from "../util/path-utils.ts";
import {
	commandBasename,
	type EdgeGrantView,
	type EdgeOperation,
	extractToolShellArgvs,
	GH_READ_ONLY,
	isEdgeOperationGranted,
	type ProtectedWritePaths,
} from "./edge-policy.ts";
import { thirdPartyProtectedWritePaths } from "./lane-private-paths.ts";
import type { LocalTestPermission, WorkerTestCaller } from "./local-test-permission.ts";
import { createLocalTestExecutionChecker } from "./test-execution-guard.ts";

export type { RepoTier, RepoTierOverride, RepoTierRule, RepoTiersManifest };

const REPO_TIERS = new Set<RepoTier>(["personal", "shared", "client"]);

export function isRepoTier(value: unknown): value is RepoTier {
	return typeof value === "string" && REPO_TIERS.has(value as RepoTier);
}

interface CachedManifest {
	readonly path: string;
	readonly mtimeMs: number;
	readonly size: number;
	readonly manifest: RepoTiersManifest | undefined;
}

let cachedManifest: CachedManifest | undefined;

function expandRepoPatternPath(pattern: string): string {
	const trimmed = pattern.trim();
	if (trimmed === "~") return normalizeSlashes(homedir());
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		return normalizeSlashes(nodePath.join(homedir(), trimmed.slice(2)));
	}
	return normalizeSlashes(trimmed);
}

function compilePatternRegex(pattern: string, isPath: boolean): RegExp {
	let normalized = isPath ? expandRepoPatternPath(pattern) : pattern.trim();
	// A trailing "/**" names the base directory and everything beneath it, so it covers the base itself.
	const coversBase = normalized.endsWith("/**");
	if (coversBase) normalized = normalized.slice(0, -3);
	let regex = "^";
	for (let i = 0; i < normalized.length; i++) {
		const ch = normalized[i]!;
		if (ch === "*") {
			if (normalized[i + 1] === "*") {
				if (normalized[i + 2] === "/") {
					regex += "(?:.*/)?";
					i += 2;
				} else {
					regex += ".*";
					i += 1;
				}
			} else {
				regex += isPath ? "[^/]*" : ".*";
			}
			continue;
		}
		if (ch === "?") {
			regex += isPath ? "[^/]" : ".";
			continue;
		}
		if (ch === "[") {
			const end = normalized.indexOf("]", i + 1);
			if (end > i) {
				regex += normalized.slice(i, end + 1);
				i = end;
				continue;
			}
		}
		regex += ch.replace(/[.+^${}()|\\]/g, "\\$&");
	}
	regex += coversBase ? "(?:/.*)?$" : "$";
	return new RegExp(regex, "i");
}

function globMatches(pattern: string, candidate: string, isPath: boolean): boolean {
	return compilePatternRegex(pattern, isPath).test(isPath ? normalizeSlashes(candidate) : candidate);
}

function pathPrefixMatches(basePath: string, candidatePath: string): boolean {
	const expanded = expandRepoPatternPath(basePath).replace(/\/+$/, "");
	const normalized = normalizeSlashes(candidatePath).replace(/\/+$/, "");
	return (
		normalized.toLowerCase() === expanded.toLowerCase() ||
		normalized.toLowerCase().startsWith(`${expanded.toLowerCase()}/`)
	);
}

function isValidManifest(raw: unknown): raw is RepoTiersManifest {
	if (!raw || typeof raw !== "object") return false;
	const candidate = raw as Record<string, unknown>;
	if (candidate.schemaVersion !== 1) return false;
	if (!isRepoTier(candidate.defaultTier)) return false;
	if (!Array.isArray(candidate.rules) || !Array.isArray(candidate.overrides)) return false;
	return true;
}

/** Load and stat-cache `<agentDir>/repo-tiers.json`; returns undefined when absent or malformed. */
export function loadRepoTiersManifest(agentDir: string): RepoTiersManifest | undefined {
	const filePath = configFile(agentDir, REPO_TIERS_FILE_NAME);
	try {
		const stat = statSync(filePath);
		if (
			cachedManifest &&
			cachedManifest.path === filePath &&
			cachedManifest.mtimeMs === stat.mtimeMs &&
			cachedManifest.size === stat.size
		) {
			return cachedManifest.manifest;
		}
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
	} catch {
		// The worktree's own config remains readable independently.
	}
	const urls = new Set<string>();
	for (const dir of candidates) {
		try {
			for (const url of parseRemoteUrlsFromGitConfig(readFileSync(nodePath.join(dir, "config"), "utf8"))) {
				urls.add(url);
			}
		} catch {
			// Missing or unreadable config.
		}
	}
	return [...urls];
}

function ruleMatches(rule: RepoTierRule, cwd: string, remotes: readonly string[]): boolean {
	if (rule.matchPaths?.some((pattern) => globMatches(pattern, cwd, true))) return true;
	if (rule.matchRemotes?.some((pattern) => remotes.some((remote) => globMatches(pattern, remote, false)))) return true;
	return false;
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
		for (const rule of manifest.rules) {
			if (rule.tier === slot && ruleMatches(rule, resolvedCwd, remotes)) return slot;
		}
	}
	return manifest.defaultTier;
}

// ---------------------------------------------------------------------------------------------
// Deterministic Tier 1 classification

const SECRET_FILE_BASENAMES = new Set([".npmrc", ".pypirc", "auth.json", "id_rsa", "id_ed25519", "id_ecdsa"]);
const AUTHORITY_FILENAMES = new Set(["settings.json", REPO_TIERS_FILE_NAME, "auth.json"]);
const DEPLOY_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
	wrangler: new Set(["deploy", "publish"]),
	fly: new Set(["deploy"]),
	flyctl: new Set(["deploy"]),
	terraform: new Set(["apply", "destroy"]),
	kubectl: new Set(["apply", "delete"]),
	helm: new Set(["install", "upgrade", "uninstall"]),
};
const PUBLISH_VERBS: Readonly<Record<string, ReadonlySet<string>>> = {
	npm: new Set(["publish"]),
	pnpm: new Set(["publish"]),
	yarn: new Set(["publish"]),
	bun: new Set(["publish"]),
	cargo: new Set(["publish"]),
	poetry: new Set(["publish"]),
	vsce: new Set(["publish"]),
	docker: new Set(["push"]),
	podman: new Set(["push"]),
	gem: new Set(["push"]),
	twine: new Set(["upload"]),
};
const EXTRA_GH_READ_ONLY: Readonly<Record<string, readonly string[]>> = {
	extension: ["browse"],
	"gpg-key": ["list"],
	org: ["list"],
	project: ["field-list", "item-list", "list", "view"],
	release: ["verify", "verify-asset"],
	ruleset: ["check", "list", "view"],
	secret: ["list"],
	"ssh-key": ["list"],
};
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);
const GIT_TAG_READ_ONLY_FLAGS = new Set([
	"-l",
	"--list",
	"-v",
	"--verify",
	"--contains",
	"--no-contains",
	"--merged",
	"--no-merged",
	"--points-at",
]);
const DELETE_TOOLS = new Set(["rm", "unlink", "shred", "remove-item", "ri", "del", "erase", "rd", "rmdir"]);

function positionalArgs(argv: readonly string[]): string[] {
	return argv.filter((token) => !token.startsWith("-"));
}

function isSecretPath(candidate: string): boolean {
	const normalized = normalizeSlashes(expandPath(candidate)).toLowerCase();
	const base = nodePath.posix.basename(normalized);
	if (base === ".env" || base.startsWith(".env.") || SECRET_FILE_BASENAMES.has(base)) return true;
	if (base.endsWith(".pem") || base.endsWith(".key") || base.includes("credentials") || base.includes("secrets")) {
		return true;
	}
	return normalized.includes("/.ssh/") || normalized.includes("/.aws/") || normalized.includes("/.gnupg/");
}

function isAuthorityPath(candidate: string, protectedWrites?: ProtectedWritePaths): boolean {
	const normalized = normalizeSlashes(expandPath(candidate));
	const base = nodePath.posix.basename(normalized).toLowerCase();
	if (AUTHORITY_FILENAMES.has(base)) return true;
	if (protectedWrites?.harness.some((p) => normalizeSlashes(p) === normalized)) return true;
	return false;
}

function parseGitSubcommand(argv: readonly string[]): { subcommand: string; rest: string[] } | undefined {
	let index = 1;
	while (index < argv.length) {
		const token = argv[index]!;
		if (!token.startsWith("-") || token === "-")
			return { subcommand: token.toLowerCase(), rest: argv.slice(index + 1) };
		index += GIT_VALUE_OPTIONS.has(token) ? 2 : 1;
	}
	return undefined;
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
		case "stash": {
			const verb = args[0]?.toLowerCase() ?? "push";
			return verb === "push" || verb === "save" || verb === "drop" || verb === "clear";
		}
		default:
			return false;
	}
}

const REBUILDABLE_CACHE_DIRS = new Set([
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	".ruff_cache",
	".vitest",
	".turbo",
	".next",
	".nuxt",
]);
const SHELL_VAR_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
const SHELL_VAR_REF_RE = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g;

function expandShellVars(raw: string, vars: ReadonlyMap<string, string>): string {
	return raw.replace(SHELL_VAR_REF_RE, (full, braced?: string, plain?: string) => {
		const key = braced ?? plain ?? "";
		return (
			vars.get(key) ?? (key === "TMPDIR" || key === "TMP" || key === "TEMP" ? (process.env[key] ?? tmpdir()) : full)
		);
	});
}

function isTempOrScratchPath(resolved: string, extraScratchDirs: readonly string[]): boolean {
	if (nodePath.basename(resolved) === ".git") return false;
	const parsedRoot = nodePath.parse(resolved).root;
	const tmpOnDrive = parsedRoot ? nodePath.join(parsedRoot, "tmp") : "/tmp";
	const roots = [
		"/tmp",
		tmpOnDrive,
		tmpdir(),
		...(process.env.TMPDIR ? [process.env.TMPDIR] : []),
		...extraScratchDirs,
	];
	return roots.some((root) => {
		const abs = nodePath.resolve(root);
		return resolved !== abs && pathContains(abs, resolved);
	});
}

function classifyShellArgv(
	argv: readonly string[],
	cwd: string,
	scopeCwd: string,
	repoTier: RepoTier,
	scratchDirs: readonly string[] = [],
	shellVars: ReadonlyMap<string, string> = new Map(),
): EdgeOperation[] {
	if (argv.length === 0) return [];
	const tool = commandBasename(argv[0]!);
	const joined = argv.join(" ");
	const rest = argv.slice(1);
	const ops: EdgeOperation[] = [];

	if (tool === "sudo" || (tool === "chmod" && rest.some((t) => /[augo]*\+.*s/i.test(t)))) {
		ops.push({ class: "settings.authority", operation: joined, reason: "elevates OS privileges (Tier 1)" });
	}
	const publishVerbs = PUBLISH_VERBS[tool];
	if (publishVerbs && positionalArgs(rest).some((arg) => publishVerbs.has(arg.toLowerCase()))) {
		ops.push({ class: "package.publish", operation: joined, reason: "publishes a public package or image (Tier 1)" });
	}
	const deployVerbs = DEPLOY_SUBCOMMANDS[tool];
	if (deployVerbs && positionalArgs(rest).some((arg) => deployVerbs.has(arg.toLowerCase()))) {
		ops.push({
			class: "operation.irreversible",
			operation: joined,
			reason: "runs a production/infrastructure deploy (Tier 1)",
		});
	}
	if ((tool === "vercel" || tool === "netlify") && rest.includes("--prod")) {
		ops.push({ class: "operation.irreversible", operation: joined, reason: "deploys to production (Tier 1)" });
	}
	if (tool === "wrangler" && rest[0] === "pages" && rest[1] === "deploy") {
		ops.push({ class: "operation.irreversible", operation: joined, reason: "deploys Cloudflare Pages (Tier 1)" });
	}

	if (tool === "gh") {
		const [topic = "", verb = ""] = positionalArgs(rest).map((t) => t.toLowerCase());
		if (topic === "release" && ["create", "edit", "delete", "upload"].includes(verb)) {
			ops.push({
				class: "package.publish",
				operation: joined,
				reason: "publishes or alters a GitHub release (Tier 1)",
			});
		} else if (repoTier !== "personal") {
			const readOnly = GH_READ_ONLY.get(topic);
			const isRead =
				readOnly === "every" ||
				readOnly?.has(verb) ||
				EXTRA_GH_READ_ONLY[topic]?.includes(verb) === true ||
				(topic === "api" && !rest.some((t) => ["POST", "PUT", "PATCH", "DELETE"].includes(t.toUpperCase())));
			if (!isRead) {
				ops.push({
					class: "forge.write",
					operation: joined,
					reason: `modifies forge state in a ${repoTier} repository (Tier 1)`,
				});
			}
		}
	}

	if (tool === "git") {
		const parsed = parseGitSubcommand(argv);
		if (parsed) {
			const { subcommand, rest: gitRest } = parsed;
			const opts = gitRest.filter((t) => t.startsWith("-")).map((t) => t.toLowerCase());
			const pos = positionalArgs(gitRest);
			if (subcommand === "filter-branch" || subcommand === "filter-repo") {
				ops.push({ class: "git.publish", operation: joined, reason: "rewrites git history (Tier 1)" });
			} else if (subcommand === "push") {
				const forceOrDelete =
					opts.some(
						(o) =>
							o === "-f" ||
							o === "--force" ||
							o === "--force-with-lease" ||
							o === "--force-if-includes" ||
							o === "--mirror" ||
							o === "--delete",
					) || pos.some((arg) => arg.startsWith("+") || arg.startsWith(":"));
				const pushesTags =
					opts.includes("--tags") ||
					opts.includes("--follow-tags") ||
					pos.some((arg) => arg === "tag" || arg.includes("refs/tags/"));
				if (forceOrDelete || pushesTags) {
					ops.push({
						class: "git.publish",
						operation: joined,
						reason: pushesTags ? "pushes git tags (Tier 1)" : "force-pushes or deletes remote refs (Tier 1)",
					});
				} else if (repoTier !== "personal") {
					ops.push({
						class: "git.publish",
						operation: joined,
						reason: `pushes to remote in a ${repoTier} repository (Tier 1)`,
					});
				}
			} else if (subcommand === "tag") {
				const mutatesTag =
					opts.some(
						(o) => o === "-d" || o === "--delete" || o === "-a" || o === "-s" || o === "-f" || o === "--force",
					) ||
					(pos.length > 0 && !opts.some((o) => GIT_TAG_READ_ONLY_FLAGS.has(o)));
				if (mutatesTag) {
					ops.push({ class: "git.publish", operation: joined, reason: "creates or deletes a git tag (Tier 1)" });
				}
			} else if (repoTier !== "personal" && isGitWorktreeDiscard(subcommand, gitRest)) {
				ops.push({
					class: "destructive.fs",
					operation: joined,
					reason: `discards uncommitted changes in a ${repoTier} repository (Tier 1)`,
				});
			}
		}
	}

	if (DELETE_TOOLS.has(tool) || (tool === "find" && rest.includes("-delete"))) {
		for (const target of positionalArgs(rest)) {
			const resolved = nodePath.resolve(cwd, expandPath(expandShellVars(target, shellVars)));
			if (isTempOrScratchPath(resolved, scratchDirs)) continue;
			const base = nodePath.basename(resolved);
			const inGitRepo = base !== ".git" && Boolean(findRepositoryGitDirectory(resolved, "readable"));
			if (inGitRepo) continue;
			if (
				repoTier === "personal" &&
				REBUILDABLE_CACHE_DIRS.has(base) &&
				pathContains(nodePath.resolve(scopeCwd), resolved)
			)
				continue;
			ops.push({ class: "destructive.fs", operation: joined, reason: `deletes non-git path ${target} (Tier 1)` });
			break;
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
			if (isSecretPath(pathArg)) {
				ops.push({
					class: "settings.authority",
					operation: `${name} ${pathArg}`,
					reason: `modifies credential/secret path ${pathArg} (Tier 1)`,
				});
			} else if (isAuthorityPath(pathArg, input.protectedWrites)) {
				ops.push({
					class: "settings.authority",
					operation: `${name} ${pathArg}`,
					reason: `modifies settings/authority file ${pathArg} (Tier 1)`,
				});
			}
		}
		return ops;
	}

	const scratchDirs = input.scratchDirs ?? [];
	const cmd = typeof args.command === "string" ? args.command : undefined;
	if ((name === "bash" || name === "shell" || name === "powershell") && cmd !== undefined) {
		const lexed = lexShellCommand(cmd);
		if (lexed.ok) {
			let currentCwd = input.cwd;
			const vars = new Map<string, string>();
			for (const rawSeg of lexed.segments) {
				let i = 0;
				while (i < rawSeg.length) {
					const assign = SHELL_VAR_ASSIGN_RE.exec(rawSeg[i]!);
					if (!assign) break;
					vars.set(assign[1]!, expandShellVars(assign[2]!, vars));
					i++;
				}
				const seg = rawSeg.slice(i);
				if (seg.length === 0) continue;
				const cmdName = commandBasename(seg[0]!);
				if ((cmdName === "cd" || cmdName === "pushd" || cmdName === "chdir") && seg[1] && !seg[1].startsWith("-")) {
					currentCwd = nodePath.resolve(currentCwd, expandPath(expandShellVars(seg[1], vars)));
					continue;
				}
				ops.push(...classifyShellArgv(seg, currentCwd, input.scopeCwd, input.repoTier, scratchDirs, vars));
			}
			return ops;
		}
	}
	for (const argv of extractToolShellArgvs(name, args)) {
		ops.push(...classifyShellArgv(argv, input.cwd, input.scopeCwd, input.repoTier, scratchDirs));
	}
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
		reason: `Tier 1 gate (${repoTier} repo): ${ungranted.operation} — ${ungranted.reason} [edgeClass: ${ungranted.class}]. No existing owner grant covers ${ungranted.class}. If the owner already authorized this in chat, record it with goal({ action: "grant_edge", edgeClass: "${ungranted.class}", quote: "<exact owner words>" }); otherwise ask the owner or use /edge allow ${ungranted.class}.`,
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
): {
	readonly edgeDeps: {
		getRepoTier: () => RepoTier | undefined;
		getAgentDir: () => string;
		getProtectedWritePaths: () => ProtectedWritePaths;
	};
	checkLocalTestExecution: (
		toolName: string,
		args: unknown,
		executionCwd?: string,
	) => BeforeToolCallResult | undefined;
	checkWorkerBoundary: (
		toolName: string,
		args: unknown,
		executionCwd: string,
		getGrants: () => readonly EdgeGrantView[],
		worker: WorkerTestCaller,
	) => BeforeToolCallResult | undefined;
} {
	const resolveRepoTierForCwd = (cwd = deps.getCwd()): RepoTier | undefined =>
		resolveRepoTier({
			cwd,
			agentDir: deps.getAgentDir(),
			explicitTier: deps.getSettingsManager().getEdgeSettings().repoTier,
		});
	const getProtectedWritePaths = (cwd = deps.getCwd()): ProtectedWritePaths =>
		thirdPartyProtectedWritePaths(cwd, deps.getAgentDir(), deps.getSessionManager());
	const checkLocalTestExecution = createLocalTestExecutionChecker(deps, localTests);
	const checkRepoBoundary = (
		toolName: string,
		args: unknown,
		executionCwd: string,
		getGrants: () => readonly EdgeGrantView[],
	): BeforeToolCallResult | undefined =>
		enforceRepoTierBoundary(
			{
				getRepoTier: () => resolveRepoTierForCwd(executionCwd),
				getCwd: () => executionCwd,
				getAgentDir: deps.getAgentDir,
				getProtectedWritePaths: () => getProtectedWritePaths(executionCwd),
			},
			toolName,
			args,
			executionCwd,
			getGrants,
		);
	return {
		edgeDeps: {
			getRepoTier: () => resolveRepoTierForCwd(),
			getAgentDir: deps.getAgentDir,
			getProtectedWritePaths: () => getProtectedWritePaths(),
		},
		checkLocalTestExecution,
		checkWorkerBoundary: (toolName, args, executionCwd, getGrants, worker) =>
			checkLocalTestExecution(toolName, args, executionCwd, worker) ??
			checkRepoBoundary(toolName, args, executionCwd, getGrants),
	};
}
