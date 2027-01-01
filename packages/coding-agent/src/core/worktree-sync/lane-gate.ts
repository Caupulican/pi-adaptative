/**
 * Lane gate: G8/G10 enforcement for a LANE-BOUND `pi` session (launched with
 * `PI_WORKTREE_LANE=<key>`). RuntimeBuilder wraps the session's file-mutation tools (edit /
 * write / bash) with {@link WorktreeLaneGate.checkMutation}; a lane that the active policy marks
 * sync_required fails closed with the exact recovery step until it rebases main.
 *
 * Honesty boundary: edit/write checks are structural for Pi children because the wrapper lives
 * under the tool layer. Bash remains a deliberate host-trust boundary; this gate only rejects
 * integration-sensitive Git forms and never claims to sandbox arbitrary process code. Foreign
 * CLIs stay cooperative-only, with the land CAS (G3) as their backstop.
 *
 * Every mutation uses a new Git snapshot. Ordinary commits, policy changes and lane releases
 * can all occur without an epoch notification.
 */

import { resolve } from "node:path";
import { isGitExecutableToken, lexShellCommand } from "../../kernel/git-shell-lexer.ts";
import { isPathWithinScopeWithDialect, safeRealpathSync } from "../../kernel/path-scope.ts";
import { collectShellCommandWords, tokenizeShellCommand } from "../../kernel/tool-contracts/shell-command-parser.ts";
import { commandPushesGit, parseGitInvocation } from "../objective-execution/local-commit-delivery.ts";
import type { WorktreeSyncPolicy } from "./codes.ts";
import { deriveLaneHead, laneSyncRequirement, resolveRepoIdentity, type WorktreeSyncEngineDeps } from "./git-engine.ts";
import { readLane } from "./store.ts";

export type LaneBashVerdict =
	| { verdict: "allowed" }
	| { verdict: "allowed_even_when_sync_required" }
	| { verdict: "main_mutation_refused"; reason: string };

const SYNC_SAFE_GIT_SUBCOMMANDS = new Set([
	"status",
	"diff",
	"log",
	"show",
	"add",
	"commit",
	"rev-parse",
	"ls-files",
	"blame",
	"grep",
]);

const MAIN_MUTATING_GIT_SUBCOMMANDS = new Set([
	"add",
	"merge",
	"rebase",
	"reset",
	"commit",
	"branch",
	"update-ref",
	"push",
]);
const RECOVERY_CONNECTORS = new Set(["&&", "||", "|", "|&", ";", "\n", "\r"]);

const PUSH_REFUSED: LaneBashVerdict = {
	verdict: "main_mutation_refused",
	reason: "git push is refused; the orchestrator bound this dispatch to local commits",
};

/**
 * G8 recovery is an exception for a complete chain of known Git operations. Redirects,
 * expansions and opaque shell syntax cannot establish it. G10 still checks each recognizable
 * invocation, even after an unrelated command has ruled out recovery.
 */
export function classifyLaneBashCommand(
	command: string,
	mainBranch: string,
	policy?: { pushesForbidden?: boolean },
): LaneBashVerdict {
	const tokens = tokenizeShellCommand(command.trim(), "posix", { compound: true });
	const fallback = tokens ? undefined : lexShellCommand(command);
	if (!tokens && policy?.pushesForbidden && commandPushesGit(command)) return PUSH_REFUSED;
	const segments = tokens ? collectShellCommandWords(tokens) : fallback?.ok ? fallback.segments : [];
	let allowedWhenSyncRequired =
		!!tokens?.length &&
		tokens.every((token, index) =>
			token.kind === "arg"
				? !token.expansions
				: RECOVERY_CONNECTORS.has(token.value) &&
					tokens[index - 1]?.kind === "arg" &&
					tokens[index + 1]?.kind === "arg",
		);
	for (const segment of segments) {
		const { push, subcommandIndex, redirectsCheckout } = parseGitInvocation(segment);
		if (push && policy?.pushesForbidden) return PUSH_REFUSED;
		if (subcommandIndex === undefined) {
			allowedWhenSyncRequired = false;
			continue;
		}
		const subcommand = segment[subcommandIndex] ?? "";
		const rest = segment.slice(subcommandIndex + 1);
		if (redirectsCheckout || !isGitExecutableToken(segment[0] ?? "") || !SYNC_SAFE_GIT_SUBCOMMANDS.has(subcommand)) {
			allowedWhenSyncRequired = false;
		}
		if (redirectsCheckout && MAIN_MUTATING_GIT_SUBCOMMANDS.has(subcommand)) {
			return {
				verdict: "main_mutation_refused",
				reason: `git -C/--git-dir with '${subcommand}' escapes the lane worktree; operate only on this lane (G10)`,
			};
		}
		if (
			subcommand === "branch" &&
			rest.some((token) => /^(?:-f|--force|-M|-m|-D|-d)$/.test(token)) &&
			rest.includes(mainBranch)
		) {
			return {
				verdict: "main_mutation_refused",
				reason: `git branch may not move/delete '${mainBranch}' from a lane; main moves only through the land gate (G10)`,
			};
		}
		if (subcommand === "update-ref" && rest.some((token) => token === `refs/heads/${mainBranch}`)) {
			return {
				verdict: "main_mutation_refused",
				reason: `git update-ref may not touch refs/heads/${mainBranch} from a lane (G10)`,
			};
		}
	}
	return allowedWhenSyncRequired ? { verdict: "allowed_even_when_sync_required" } : { verdict: "allowed" };
}

/** Symlink-safe containment check (G-path): does `targetPath` resolve inside `worktreePath`? */
export function isPathOutsideLane(targetPath: string, worktreePath: string): boolean {
	try {
		return !isPathWithinScopeWithDialect(
			safeRealpathSync(targetPath),
			safeRealpathSync(worktreePath),
			process.platform === "win32" ? "win32" : "posix",
			true,
		);
	} catch {
		return true;
	}
}

/** Resolve a user-supplied relative lane path and reject symlink/parent escapes. */
export function resolveLaneMutationPath(worktreePath: string, candidate: string): string | undefined {
	const target = resolve(worktreePath, candidate);
	return isPathOutsideLane(target, worktreePath) ? undefined : target;
}

export interface WorktreeLaneGateConfig {
	laneKey: string;
	engineDeps: () => WorktreeSyncEngineDeps;
	policy: () => WorktreeSyncPolicy;
	/** The orchestrator's decision for this dispatch. Omitted means push is allowed, as on the root. */
	pushesForbidden?: () => boolean;
}

export type LaneMutationCheck = { allowed: true } | { allowed: false; code: string; message: string };

/**
 * The G8 gate object RuntimeBuilder holds per lane-bound session. `checkMutation` is called by
 * the wrapped edit/write/bash tools before every mutating execution.
 */
export class WorktreeLaneGate {
	private repo?: { gitCommonDir: string; mainBranch: string };
	private boundPath?: string;

	private readonly config: WorktreeLaneGateConfig;

	constructor(config: WorktreeLaneGateConfig) {
		this.config = config;
	}

	async checkMutation(
		toolName: string,
		bashCommand?: string,
		targetPath?: string,
		signal?: AbortSignal,
	): Promise<LaneMutationCheck> {
		const deps = { ...this.config.engineDeps() };
		if (signal) deps.signal = deps.signal ? AbortSignal.any([deps.signal, signal]) : signal;
		deps.signal?.throwIfAborted();
		const result = await this.inspect(deps, toolName, bashCommand, targetPath);
		deps.signal?.throwIfAborted();
		return result;
	}

	private async inspect(
		deps: WorktreeSyncEngineDeps,
		toolName: string,
		bashCommand?: string,
		targetPath?: string,
	): Promise<LaneMutationCheck> {
		const ctx = await resolveRepoIdentity(deps);
		const mainBranch =
			"code" in ctx ? (this.repo?.mainBranch ?? deps.options.mainBranchOverride ?? "main") : ctx.mainBranch;

		let allowWhenSyncRequired = false;
		if (toolName === "bash" && bashCommand !== undefined) {
			const verdict = classifyLaneBashCommand(bashCommand, mainBranch, {
				pushesForbidden: this.config.pushesForbidden?.() ?? false,
			});
			if (verdict.verdict === "main_mutation_refused") {
				return { allowed: false, code: "main_mutation_refused", message: `worktree-sync: ${verdict.reason}` };
			}
			allowWhenSyncRequired = verdict.verdict === "allowed_even_when_sync_required";
		}
		if ("code" in ctx) {
			// Plain tools outside Git have no managed lane. Once bound, losing Git evidence must block.
			if (!this.repo && ctx.code === "not_a_git_repo") return { allowed: true };
			return { allowed: false, code: ctx.code, message: ctx.message };
		}
		if (this.repo && this.repo.gitCommonDir !== ctx.gitCommonDir)
			return {
				allowed: false,
				code: "lane_not_found",
				message: "worktree-sync: repository changed during the lane session",
			};
		this.repo = { gitCommonDir: ctx.gitCommonDir, mainBranch };
		const lane = await readLane(ctx.paths, this.config.laneKey);
		if (!lane && !this.boundPath) return { allowed: true };
		if (lane?.status !== "active" || (this.boundPath && this.boundPath !== lane.worktreePath))
			return {
				allowed: false,
				code: "lane_not_found",
				message: "worktree-sync: the bound lane is no longer active at this checkout",
			};
		this.boundPath = lane.worktreePath;
		const mutationPath = toolName === "bash" ? (targetPath ?? deps.cwd) : targetPath;
		if (mutationPath !== undefined && isPathOutsideLane(mutationPath, lane.worktreePath))
			return {
				allowed: false,
				code: "path_outside_lane",
				message: `worktree-sync: '${mutationPath}' resolves outside lane '${this.config.laneKey}' worktree (${lane.worktreePath}). Work inside the lane checkout`,
			};
		const facts = await deriveLaneHead(deps, ctx, lane);
		if ("code" in facts) return { allowed: false, code: facts.code, message: facts.message };
		const decision = await laneSyncRequirement(deps, ctx, facts, this.config.policy());
		if (!("code" in decision) && decision.syncBlockedBy)
			return {
				allowed: false,
				code: decision.syncBlockedBy,
				message: "worktree-sync: lane unavailable. Restore its checkout or branch and call reconcile",
			};
		if (allowWhenSyncRequired) return { allowed: true };
		if ("code" in decision)
			return {
				allowed: false,
				code: "sync_required",
				message: `worktree-sync: cannot establish lane safety: ${decision.message}`,
			};
		if (!decision.syncRequired) return { allowed: true };
		return {
			allowed: false,
			code: "sync_required",
			message:
				`worktree-sync: lane '${this.config.laneKey}' must rebase main before further mutations ` +
				`(main moved past this lane). Commit any WIP (git add/commit stay available), then call ` +
				`worktree_sync {"action":"sync"}, resolve conflicts if any, and continue. (sync_required)`,
		};
	}
}
