/** Applies exact, bounded filesystem inverses after the learning rollback journal grants execution. */

import { lstatSync, realpathSync, unlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { CONFIG_DIR_NAME } from "../../config.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { resourceDir } from "../agent-paths.ts";
import { canonicalPathScopeIdentity, isPathWithinScope } from "../autonomy/path-scope.ts";
import type { ReflectionControllerDeps } from "../reflection-controller.ts";
import { withSkillDefinitionLock } from "../skill-mutation.ts";
import { withFileLockSync, writeFileAtomicSync } from "../util/atomic-file.ts";
import { readBoundedFileSync } from "../util/bounded-file.ts";
import { isSha256Hex } from "../util/value-guards.ts";
import type { LearningRollbackPlan } from "./learning-audit.ts";
import type { LearningRollbackResult, PreparedLearningRollback } from "./learning-rollback-controller.ts";
import type { ReflectionWrite } from "./reflection-engine.ts";

export const MAX_EVOLUTION_SNAPSHOT_BYTES = 24 * 1024;
type FileInverseKind = "skill_restore" | "script_or_automation_remove" | "extension_unload_restore";
export type FileLearningRollback = LearningRollbackPlan & {
	kind: FileInverseKind;
	target: string;
	expectedDigest: string;
};

export function isFileLearningRollback(plan: LearningRollbackPlan): plan is FileLearningRollback {
	return (
		(plan.kind === "skill_restore" ||
			plan.kind === "script_or_automation_remove" ||
			plan.kind === "extension_unload_restore") &&
		typeof plan.target === "string" &&
		plan.target.length > 0 &&
		plan.target.length <= 4096 &&
		!plan.target.includes("\0") &&
		!plan.target.split(/[\\/]/u).includes("..") &&
		isSha256Hex(plan.expectedDigest) &&
		(plan.kind !== "skill_restore" || typeof plan.previous === "string") &&
		(plan.previous === undefined || Buffer.byteLength(plan.previous) <= MAX_EVOLUTION_SNAPSHOT_BYTES)
	);
}

export type LearningExtensionInverse = (
	path: string,
	verify: () => boolean,
	restore: () => boolean,
	reload: boolean,
	begin: () => void,
) => Promise<void>;

interface FileRollbackScope {
	cwd: string;
	agentDir: string;
	current?: () => boolean;
	extensionChange?: LearningExtensionInverse;
}

function scopeRoots(kind: FileInverseKind, scope: FileRollbackScope): { base: string; path: string }[] {
	const project = join(scope.cwd, CONFIG_DIR_NAME);
	switch (kind) {
		case "skill_restore":
		case "extension_unload_restore": {
			const name = kind === "skill_restore" ? "skills" : "extensions";
			return [
				{ base: scope.agentDir, path: resourceDir(name, scope.agentDir) },
				{ base: scope.cwd, path: join(project, name) },
			];
		}
		case "script_or_automation_remove":
			return [
				{ base: scope.cwd, path: join(project, "scripts") },
				{ base: scope.cwd, path: join(project, "automations") },
				{ base: scope.agentDir, path: join(scope.agentDir, "scripts") },
				{ base: scope.agentDir, path: join(scope.agentDir, "automations") },
			];
	}
}

function safeTarget(kind: FileInverseKind, raw: string, scope: FileRollbackScope): string | undefined {
	const target = isAbsolute(raw) ? resolve(raw) : resolve(scope.cwd, raw);
	if (kind === "skill_restore" && basename(target) !== "SKILL.md") return undefined;
	for (const { base, path } of scopeRoots(kind, scope)) {
		const lexicalRoot = resolve(path);
		let basePath: string;
		try {
			basePath = realpathSync(base);
		} catch {
			continue;
		}
		const expectedRoot = join(basePath, relative(base, lexicalRoot));
		const sourceRoot = isPathWithinScope(target, lexicalRoot) ? lexicalRoot : expectedRoot;
		if (!isPathWithinScope(target, sourceRoot) || relative(sourceRoot, target) === "") continue;
		// The configured base may be an alias; descendants cannot redirect the authorized directory.
		const root = realpathSync(lexicalRoot);
		if (canonicalPathScopeIdentity(root) !== canonicalPathScopeIdentity(expectedRoot)) return undefined;
		const expectedFile = join(root, relative(sourceRoot, target));
		if (!lstatSync(expectedFile).isFile()) return undefined;
		const file = realpathSync(expectedFile);
		if (
			!isPathWithinScope(file, root) ||
			canonicalPathScopeIdentity(file) !== canonicalPathScopeIdentity(expectedFile)
		)
			return undefined;
		return file;
	}
}

export function canRestoreSkill(path: string, scope: FileRollbackScope): boolean {
	try {
		return safeTarget("skill_restore", path, scope) !== undefined;
	} catch {
		return false;
	}
}

const activeExtensions = new Set<string>();

export async function executeFileLearningRollback(
	plan: FileLearningRollback,
	scope: FileRollbackScope,
): Promise<LearningRollbackResult> {
	let started = false;
	const begin = () => {
		started = true;
	};
	const failure = (reason: string): LearningRollbackResult => ({
		ok: false,
		reason,
		...(started ? {} : { unchanged: true }),
	});
	if (!isFileLearningRollback(plan)) return failure("invalid_rollback_plan");
	try {
		const file = safeTarget(plan.kind, plan.target, scope);
		if (!file) return failure("rollback_path_not_authorized");
		const current = () => scope.current?.() !== false;
		const matches = () =>
			current() &&
			safeTarget(plan.kind, plan.target, scope) === file &&
			sha256Hex(readBoundedFileSync(file, MAX_EVOLUTION_SNAPSHOT_BYTES, "Learning rollback target")) ===
				plan.expectedDigest;
		const restore = () => {
			if (!matches()) return false;
			begin();
			if (plan.previous !== undefined && plan.kind !== "script_or_automation_remove")
				writeFileAtomicSync(file, plan.previous, { mode: lstatSync(file).mode & 0o777 });
			else unlinkSync(file);
			return true;
		};
		const lock = <T>(operation: () => T): T =>
			plan.kind === "skill_restore"
				? withSkillDefinitionLock(file, undefined, operation)
				: withFileLockSync(dirname(file), operation, { retries: 0, realpath: true });
		if (plan.kind !== "extension_unload_restore")
			return lock(restore) ? { ok: true, reason: "rollback_applied" } : failure("rollback_target_changed");
		if (!scope.extensionChange || activeExtensions.has(file) || !lock(matches))
			return failure("extension_rollback_unavailable");
		activeExtensions.add(file);
		try {
			await scope.extensionChange(
				file,
				() => lock(matches),
				() => lock(restore),
				plan.restoreLoaded === true && plan.previous !== undefined,
				begin,
			);
			return { ok: true, reason: "rollback_applied" };
		} finally {
			activeExtensions.delete(file);
		}
	} catch {
		return failure(
			!started && plan.kind === "extension_unload_restore"
				? "extension_rollback_unavailable"
				: "rollback_apply_failed",
		);
	}
}

/** Reuses the owning storage operations for non-file inverses. */
export async function executeLearningInverse(
	rollback: PreparedLearningRollback,
	scope: FileRollbackScope,
	deps: Pick<
		ReflectionControllerDeps,
		"rollbackStructuredReflectionWrite" | "archivePromotedSkill" | "refreshLiveSkills"
	> & {
		apply(
			write: Extract<ReflectionWrite, { kind: "memory_add" | "memory_replace" | "memory_remove" }>,
			signal?: AbortSignal,
			explicit?: boolean,
		): Promise<{ applied: boolean; partial?: boolean; outcomeUnknown?: boolean }>;
	},
): Promise<LearningRollbackResult> {
	if (scope.current?.() === false) return { ok: false, reason: "rollback_context_changed", unchanged: true };
	// Only a positive storage acknowledgement can authorize a completed rollback receipt.
	// False or thrown results may follow partial effects and remain inspection-required.
	switch (rollback.kind) {
		case "memory_remove": {
			const result = await deps.apply({ kind: "memory_remove", target: rollback.target });
			if (!result.applied || result.partial || result.outcomeUnknown) {
				return { ok: false, reason: "rollback_apply_failed" };
			}
			break;
		}
		case "memory_restore": {
			const applied = await deps.apply({
				kind: "memory_replace",
				target: rollback.target,
				text: rollback.previous,
			});
			if (!applied.applied || applied.partial || applied.outcomeUnknown)
				return { ok: false, reason: "rollback_apply_failed" };
			break;
		}
		case "memory_add": {
			const applied = await deps.apply(
				{
					kind: "memory_add",
					section: rollback.section,
					text: rollback.previous,
				},
				undefined,
				true,
			);
			if (!applied.applied || applied.partial || applied.outcomeUnknown)
				return { ok: false, reason: "rollback_apply_failed" };
			break;
		}
		case "okf_remove":
		case "okf_organize": {
			const organize = rollback.kind === "okf_organize";
			const applied = await deps.rollbackStructuredReflectionWrite({
				type: rollback.type,
				title: rollback.title,
				expectedDigest: rollback.plan.expectedDigest,
				sourceText: organize ? rollback.plan.previous : undefined,
				...(organize && (rollback.plan.previousTarget === "memory" || rollback.plan.previousTarget === "project")
					? { sourceTarget: rollback.plan.previousTarget }
					: {}),
				removeRecord: !organize || rollback.plan.removeOkf === true,
			});
			if (!applied) return { ok: false, reason: "rollback_apply_failed" };
			break;
		}
		case "skill_restore":
		case "script_or_automation_remove":
		case "extension_unload_restore": {
			const result = await executeFileLearningRollback(rollback, scope);
			if (result.ok && rollback.kind === "skill_restore") deps.refreshLiveSkills?.();
			return result;
		}
		case "archive_skill": {
			if (!deps.archivePromotedSkill(rollback.target, rollback.expectedDigest)) {
				return { ok: false, reason: "skill_archive_failed" };
			}
			deps.refreshLiveSkills?.();
			break;
		}
	}

	return { ok: true, reason: "rollback_applied" };
}
