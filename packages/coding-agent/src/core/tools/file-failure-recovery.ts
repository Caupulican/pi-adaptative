import { realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import {
	type AgentToolFailureRecoveryAction,
	type AgentToolFailureRecoveryAuthority,
	type AgentToolFailureRecoveryContext,
	type AgentToolFailureRecoveryTarget,
	createAgentToolFailureRecoveryAuthority,
} from "../../kernel/types.ts";
import type { PathInputOptions } from "../../utils/paths.ts";
import { resolveToCwd } from "../util/path-utils.ts";
import type { FileMutationIntentController, FileMutationKind } from "./file-mutation-intent.ts";

export const FILE_EXISTS_RECOVERY_TARGET_KIND = "filesystem.file.exists";
/** Invited file creation. Observation kinds such as `filesystem.file.exists` must not load this. */
export const FILE_MISSING_CREATE_RECOVERY_TARGET_KIND = "filesystem.file.missing.create";
export const FILE_CURRENT_TEXT_RECOVERY_TARGET_KIND = "filesystem.file.current-text";
export const FILE_ENCODING_RECOVERY_TARGET_KIND = "filesystem.file.encoding-preserved";
export const WORKSPACE_MUTATED_RECOVERY_TARGET_KIND = "filesystem.workspace.mutated";
const WRITE_RETARGET_RECOVERY_TARGET_KIND = "filesystem.write.retarget";
const EDIT_RETARGET_RECOVERY_TARGET_KIND = "filesystem.edit.retarget";

export interface FileFailureRecoveryAuthority {
	/** Exact backend identity shared by cooperating tool contracts. */
	readonly contractAuthority: AgentToolFailureRecoveryAuthority;
	/** Pure canonical identity for a path already resolved against the tool cwd. */
	getScope: (absolutePath: string) => string;
}

/** Create one backend authority and pass the same instance to every cooperating custom file tool. */
export function createFileFailureRecoveryAuthority(
	getScope: (absolutePath: string) => string,
): FileFailureRecoveryAuthority {
	return Object.freeze({ contractAuthority: createAgentToolFailureRecoveryAuthority(), getScope });
}

function canonicalizeLocalPath(absolutePath: string): string {
	let existingAncestor = absolutePath;
	const missingSegments: string[] = [];
	while (true) {
		try {
			return resolve(realpathSync.native(existingAncestor), ...missingSegments.reverse());
		} catch {
			const parent = dirname(existingAncestor);
			if (parent === existingAncestor) return absolutePath;
			missingSegments.push(basename(existingAncestor));
			existingAncestor = parent;
		}
	}
}

const LOCAL_FILE_FAILURE_RECOVERY_AUTHORITY = createFileFailureRecoveryAuthority(canonicalizeLocalPath);

export function selectFileFailureRecoveryAuthority(
	usesCustomOperations: boolean,
	explicitAuthority: FileFailureRecoveryAuthority | undefined,
): FileFailureRecoveryAuthority | undefined {
	return explicitAuthority ?? (usesCustomOperations ? undefined : LOCAL_FILE_FAILURE_RECOVERY_AUTHORITY);
}

export function fileRecoveryScope(
	authority: FileFailureRecoveryAuthority,
	path: string,
	cwd: string,
	options?: PathInputOptions,
): string {
	return authority.getScope(resolveToCwd(path, cwd, options));
}

export function fileRecoveryTarget(
	authority: FileFailureRecoveryAuthority,
	kind: string,
	path: string,
	cwd: string,
	options?: PathInputOptions,
): AgentToolFailureRecoveryTarget {
	return {
		authority: authority.contractAuthority,
		kind,
		scope: fileRecoveryScope(authority, path, cwd, options),
	};
}

export function workspaceRecoveryScope(authority: FileFailureRecoveryAuthority, cwd: string): string {
	return authority.getScope(resolve(cwd));
}

export function workspaceRecoveryTarget(
	authority: FileFailureRecoveryAuthority,
	kind: string,
	cwd: string,
): AgentToolFailureRecoveryTarget {
	return {
		authority: authority.contractAuthority,
		kind,
		scope: workspaceRecoveryScope(authority, cwd),
	};
}

/** Retargeting belongs to one tool instance. Repairs use the shared backend only when explicitly bound or local. */
export function fileMutationRecovery(
	kind: FileMutationKind,
	cwd: string,
	controller: FileMutationIntentController,
	backend: FileFailureRecoveryAuthority | undefined,
) {
	const edit = kind === "edit";
	const authority = createAgentToolFailureRecoveryAuthority();
	const targetKind = edit ? EDIT_RETARGET_RECOVERY_TARGET_KIND : WRITE_RETARGET_RECOVERY_TARGET_KIND;
	const actions: AgentToolFailureRecoveryAction[] = [
		{
			kind: "correct",
			authority,
			targetKind,
			instruction: edit
				? "Use edit with the retained payloadRef and a corrected path naming the intended existing file."
				: "Use write with the retained payloadRef and a corrected new path; write cannot overwrite an existing entry.",
		},
	];
	if (backend) {
		actions.push(
			{
				kind: edit ? "correct" : "repair",
				authority: backend.contractAuthority,
				targetKind: edit ? FILE_ENCODING_RECOVERY_TARGET_KIND : FILE_MISSING_CREATE_RECOVERY_TARGET_KIND,
				instruction: edit
					? "The harness already resolved the encoding; fix the replacement the diagnostic names, or pass encoding only when authoritative metadata shows the resolved codec is wrong. Its managed Python codec preserves BOM, individual newlines and untouched bytes."
					: "If the failed tool invited creation of this exact missing file and its content is known, create it with write.",
			},
			{
				kind: "repair",
				authority: backend.contractAuthority,
				targetKind: WORKSPACE_MUTATED_RECOVERY_TARGET_KIND,
				instruction: `When a command failed because workspace contents need repair, ${edit ? "edit the existing file" : "create the required file"} and rerun that exact command.`,
			},
		);
	}
	return {
		getFailureTargets({ path }: { path: string }, { failureCode }: AgentToolFailureRecoveryContext) {
			if (failureCode === "mutation_retarget_required")
				return [{ authority, kind: targetKind, scope: controller.resolvePath(path, cwd) }];
			if (!edit || !backend) return [];
			if (failureCode !== "edit_old_text_not_found" && failureCode !== "encoding_corruption") return [];
			const target =
				failureCode === "encoding_corruption"
					? FILE_ENCODING_RECOVERY_TARGET_KIND
					: FILE_CURRENT_TEXT_RECOVERY_TARGET_KIND;
			return [fileRecoveryTarget(backend, target, path, cwd, controller.pathOptions)];
		},
		actions,
	};
}
