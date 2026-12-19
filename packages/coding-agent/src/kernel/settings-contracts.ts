/** Pure L0 settings schema types, learning-policy defaults, and directory profile root hashing for L2A. */

import { readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { readCommonGitDir } from "./path-scope.ts";
import type { ThinkingLevel } from "./types.ts";
import { sha256Hex } from "./utils/sha256.ts";

// shortcut: mirrors core/settings/settings-schema.ts and core/settings/settings-rules.ts until Wave 2 unifies re-exports.
export type MemorySystem = "okf" | "icm";
export type AutonomyMode = "off" | "safe" | "balanced" | "full";
export type AutoLearnThinkingLevel = ThinkingLevel;
export type LearningPolicyLayer =
	| "memory"
	| "skill"
	| "prompt"
	| "extension"
	| "tool"
	| "script"
	| "settings"
	| "source";

export interface SelfModificationSettings {
	enabled?: boolean;
	sourcePath?: string;
	sourcePaths?: string[];
}

export interface AutoLearnSettings {
	knowledgeMaxUsd?: number;
	history?: boolean;
	historyMaxUsd?: number;
	knowledgeSessionMaxUsd?: number;
	announce?: boolean;
	knowledgeIdleDelayMs?: number;
	knowledgeMaxSourcesPerPass?: number;
	enabled?: boolean;
	model?: string;
	thinkingLevel?: AutoLearnThinkingLevel;
	leaseMinutes?: number;
	maxConcurrentLearners?: number;
	applyHighConfidence?: boolean;
	reflectionReview?: boolean;
	complexTaskToolCalls?: number;
}

export interface LearningPolicySettings {
	enabled?: boolean;
	autoApplyEnabled?: boolean;
	confidenceThreshold?: number;
	minObservations?: number;
	allowedAutoApplyLayers?: LearningPolicyLayer[];
	requireRollbackPlan?: boolean;
	reflectionSourceConfidence?: number;
	autoApplySupersessions?: boolean;
	agentsMdMaxLines?: number;
	agentsMdMaxBytes?: number;
	agentsMdOverrideDecayThreshold?: number;
	agentsMdOverrideWindowDays?: number;
	agentsMdRejectionCooldownDays?: number;
}

export type ResolvedLearningPolicySettings = Required<LearningPolicySettings>;
export const DEFAULT_LEARNING_POLICY_AGENTS_MD_MAX_LINES = 80;
export const DEFAULT_LEARNING_POLICY_AGENTS_MD_MAX_BYTES = 4_096;
export const DEFAULT_LEARNING_POLICY_AGENTS_MD_OVERRIDE_DECAY_THRESHOLD = 3;
export const DEFAULT_LEARNING_POLICY_AGENTS_MD_OVERRIDE_WINDOW_DAYS = 30;
export const DEFAULT_LEARNING_POLICY_AGENTS_MD_REJECTION_COOLDOWN_DAYS = 30;

export interface DirectoryResourceProfileInfo {
	readonly root: string;
	readonly hash: string;
	readonly path?: string;
}

function mainCheckoutOfLinkedWorktree(root: string): string | undefined {
	try {
		const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(join(root, ".git"), "utf8"))?.[1];
		if (!pointer) return undefined;
		const gitDir = resolve(root, pointer);
		const common = readCommonGitDir(gitDir);
		return common && basename(common) === ".git" ? dirname(common) : undefined;
	} catch {
		return undefined;
	}
}

/** Walk upward to the repository root (resolving linked git worktrees to their main checkout). */
export function findDirectoryProfileRoot(cwd: string): string {
	const start = resolve(cwd);
	let current = start;
	while (true) {
		for (const marker of [".git", ".hg", ".svn"]) {
			try {
				const found = statSync(join(current, marker), { throwIfNoEntry: false });
				if (!found) continue;
				return (found.isFile() && marker === ".git" ? mainCheckoutOfLinkedWorktree(current) : undefined) ?? current;
			} catch {}
		}
		const parent = resolve(current, "..");
		if (parent === current) return start;
		current = parent;
	}
}

/** Compute the stable 16-hex directory resource profile hash for `cwd`. */
export function directoryResourceProfileHash(cwd: string): string {
	return sha256Hex(findDirectoryProfileRoot(cwd)).slice(0, 16);
}
