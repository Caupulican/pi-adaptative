/** Keep worker control operations inside the active worker generation and its descendants. */
import type { AgentBindingContract } from "../orchestration/contracts.ts";

/** A worker controls its own generation and descendants, never a sibling. */
export function agentIsInCallerSubtree(
	target: AgentBindingContract,
	callerAgentId: string,
	getAgent: (agentId: string) => AgentBindingContract | undefined,
): boolean {
	if (!getAgent(callerAgentId)) return false;
	let cursor: AgentBindingContract | undefined = target;
	const visited = new Set<string>();
	while (cursor && !visited.has(cursor.agentId)) {
		if (cursor.agentId === callerAgentId) return true;
		visited.add(cursor.agentId);
		cursor = cursor.parentAgentId ? getAgent(cursor.parentAgentId) : undefined;
	}
	return false;
}
