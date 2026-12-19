/** Preflights concurrent batch write scopes before any worker can start. */
import { canonicalPathScopeIdentity, pathScopesOverlap, realPathIdentity } from "../../kernel/path-scope.ts";
import { resolveWorkerWorkspacePath, workerAuthorityPathBase } from "../util/worker-machine-scope.ts";
import { WorkerFanoutError } from "./worker-fanout.ts";

interface BatchMember {
	memberId: string;
	dependsOn?: readonly string[];
	executionCwd?: string;
	authority?: { path?: string; writePaths?: readonly string[]; readOnly?: boolean };
}

export function preflightWorkerBatch(cwd: string, members: readonly BatchMember[]): void {
	const byId = new Map(members.map((member) => [member.memberId, member]));
	const dependsOn = (member: BatchMember, target: string): boolean =>
		member.dependsOn?.some((id) => id === target || dependsOn(byId.get(id)!, target)) ?? false;
	const writers = members
		.filter(({ authority }) => authority?.readOnly !== true)
		.map((member) => ({
			...member,
			scopes:
				member.authority?.writePaths?.map((file) => {
					const path = resolveWorkerWorkspacePath(
						workerAuthorityPathBase(cwd, member.authority?.path, member.executionCwd),
						file,
					);
					return { file, lexical: canonicalPathScopeIdentity(path), physical: realPathIdentity(path) };
				}) ?? [],
		}));
	for (const [index, first] of writers.entries()) {
		for (const second of writers.slice(index + 1)) {
			if (dependsOn(first, second.memberId) || dependsOn(second, first.memberId)) continue;
			if (!first.scopes.length || !second.scopes.length) {
				throw new WorkerFanoutError(
					"fanout_unscoped_write",
					`Concurrent writers '${first.memberId}' and '${second.memberId}' need files or a dependsOn edge.`,
				);
			}
			for (const a of first.scopes) {
				for (const b of second.scopes) {
					if (pathScopesOverlap(a.lexical, b.lexical) || pathScopesOverlap(a.physical, b.physical)) {
						throw new WorkerFanoutError(
							"fanout_write_scope_conflict",
							`Concurrent slices '${first.memberId}' (${a.file}) and '${second.memberId}' (${b.file}) overlap; add a dependsOn edge or disjoint files.`,
						);
					}
				}
			}
		}
	}
}
