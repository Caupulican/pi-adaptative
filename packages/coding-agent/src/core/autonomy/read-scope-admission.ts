/**
 * The one admission of a confined read scope: every path a read tool opens (`read`, `ls`, `grep`, `find`, `repo_read` and
 * the git directory it reads; a `lookup` request is admitted as its own tool) must lie inside the holder's read roots and
 * outside its private paths. A worker lane applies it in its tool admission, a session in the tool it runs
 * (`wrapToolWithReadScope`), so the same read gets the same verdict wherever it runs, in every execution mode.
 */

import type { HarnessCapability } from "../../kernel/capability-contract.ts";
import { findRepositoryGitPaths } from "../../kernel/path-scope.ts";
import {
	requiredEnvelopeCapabilities,
	resolveToolCallPathAccess,
	type ToolCallFacts,
} from "../../kernel/tool-contracts/tool-capability-policy.ts";
import { wrapToolExecution } from "../../kernel/tool-contracts/tool-execution-wrapper.ts";
import { AgentToolPolicyDeniedError } from "../../kernel/types.ts";
import { toolPathSpellings } from "../../kernel/utils/paths.ts";
import { type EnvelopeScopedTool, extractToolPathArguments } from "./envelope-enforcement.ts";
import { readScopeRefusal, type SessionReadScope } from "./session-read-scope.ts";

/**
 * The first path a read tool opens outside `scope`, with why, naming the `holder` whose scope it is; undefined when every
 * path it opens lies inside. The paths are the tool's own path arguments (a search with none opens `.`), so a read the
 * tool would make is judged.
 */
export function readScopeViolation(
	toolName: string,
	args: unknown,
	facts: ToolCallFacts | undefined,
	capabilities: readonly HarnessCapability[],
	scope: SessionReadScope,
	holder: string,
): string | undefined {
	if (resolveToolCallPathAccess(capabilities, toolName, args, facts) !== "read") return undefined;
	for (const target of extractToolPathArguments(toolName, args)) {
		const refusal = readScopeRefusal(scope, target);
		if (refusal)
			return `${target} is ${refusal === "denied" ? "a private path" : `outside this ${holder}'s read scope`}`;
		// git reads the whole repository it runs in, including a linked worktree's shared common directory.
		if (toolName !== "repo_read") continue;
		for (const spelled of toolPathSpellings(target, scope.cwd) ?? []) {
			const gitPaths = findRepositoryGitPaths(spelled);
			if (gitPaths && gitPaths.gitDirs.length === 0) {
				return `the repository's git metadata at ${gitPaths.root} is invalid or unreadable`;
			}
			for (const gitDir of gitPaths?.gitDirs ?? []) {
				const gitRefusal = readScopeRefusal(scope, gitDir);
				if (gitRefusal) return `the repository's git directory ${gitDir} is outside this ${holder}'s read scope`;
			}
		}
	}
	return undefined;
}

/**
 * Wrap a session's tool so a read outside the session's read scope is refused when the tool runs; a tool that reads no
 * path passes through. The call is judged by the tool's own capability policy, in the directory it runs in.
 */
export function wrapToolWithReadScope<T extends EnvelopeScopedTool>(tool: T, scope: SessionReadScope): T {
	return wrapToolExecution(tool, (executor, executionContext) => {
		type Execute = T["execute"];
		const execute = (...args: Parameters<Execute>): ReturnType<Execute> => {
			const violation = readScopeViolation(
				tool.name,
				args[1],
				undefined,
				requiredEnvelopeCapabilities(tool.name, args[1]),
				{ ...scope, cwd: executionContext?.cwd ?? scope.cwd },
				"session",
			);
			if (violation === undefined) return executor.execute(...args) as ReturnType<Execute>;
			throw new AgentToolPolicyDeniedError(
				`Read scope: ${violation}. The tool was NOT run.`,
				undefined,
				'If the owner named a project-relative file, pass that relative path exactly as given. If you need to locate it, search within a granted directory. If the task requires this exact refused path, stop and call submit_report({ status: "blocked", blockerCode: "scope_denied", ... }) (or report the missing access).',
			);
		};
		return { ...executor, execute } as T;
	});
}
