/**
 * A worker's read-only skill access: the parent's skill vault, filtered to the skills a worker may hold. An
 * in-process worker holds no effect grant, so skills that declare an effect are neither listed nor readable.
 * Built over any vault that serves reads, so a parent opened away composes it the same way the foreground does.
 */

import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { type Skill, workerEligibleSkills } from "../context/skills.ts";
import type { ReadOnlySkillBroker, SkillReadResultShape, SkillSearchResultShape } from "../execution/runtime-ports.ts";
import type { ParentExecutionPolicy } from "./parent-execution-context.ts";

/** The vault reads a worker's skill access needs. */
export interface WorkerSkillSource {
	createWorkerDiscovery(): NonNullable<ReadOnlySkillBroker["headers"]> & {
		search(
			query: string,
			options?: {
				signal?: AbortSignal;
				evaluationScope?: { kind: "worker-task"; id: string };
			},
		): SkillSearchResultShape | Promise<SkillSearchResultShape>;
	};
	read(name: string, requester?: "model" | "user", worker?: boolean): SkillReadResultShape;
	getSkillsSnapshot(): readonly Skill[];
}

export function createWorkerSkillAccess(
	source: WorkerSkillSource,
): Required<Pick<ParentExecutionPolicy, "getSkillReadBroker" | "getSkillAuditSource">> {
	return {
		getSkillReadBroker: (agentId) => {
			const discovery = source.createWorkerDiscovery();
			return {
				search: (query, signal) =>
					discovery.search(query, {
						signal,
						...(agentId ? { evaluationScope: { kind: "worker-task", id: agentId } } : {}),
					}),
				headers: discovery,
				read: (name) => source.read(name, "model", true),
			};
		},
		getSkillAuditSource: () => ({
			getSkills: () => workerEligibleSkills(source.getSkillsSnapshot()),
			redactPath: (path: string) => `skill:${sha256Hex(path).slice(0, 12)}`,
		}),
	};
}
