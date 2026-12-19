/** Transfers the references on packed tool-output artifacts to their retained context original. */
import type { AgentMessage } from "../../kernel/types.ts";
import type { ArtifactStore } from "./context-artifacts.ts";
import type { ContextGcReport } from "./context-gc-report.ts";
import { getToolResultArtifactIds } from "./context-tool-result.ts";
import { PACKED_TOOL_OUTPUT_TOOLS } from "./tool-output-packer.ts";

/**
 * Reference-release + cleanup lifecycle: once context-gc has packed an artifact-producing
 * tool result (grep/find/run_toolkit_script) out of the live prompt (the message is no longer current/active working
 * context -- see contracts-and-retention.md's "ephemeral"/"expired" retention
 * classes), release the pack-time reference `packToolOutput()` registered for it, and
 * opportunistically reclaim now-unreferenced artifacts. This is the other half of the
 * D2b-1 gate: artifacts were being registered but never released, so they accumulated
 * for the life of the session.
 *
 * `record.toolCallId` (from context-gc's packed record) is exactly the holder id
 * `packToolOutput()` used when it called `addReference()` -- both trace back to the
 * same tool call's id -- so no separate bookkeeping is needed to find it.
 *
 * The packed message leaves live context, but its exact text is retained as the context
 * original `context:<key>`, and that text still names the artifact ("Full output: artifact
 * tool-output:<id>"). The artifact therefore lives as long as its last citing record: the
 * pack-time holder is handed to a `context-gc:<key>` holder (added first, released only once
 * the new holder is confirmed) that lives with the original in the same leased session run.
 * A planned original that is not stored yet (the write is retried on the next pass) keeps the
 * pack-time holder until it is; only a record with no original at all releases outright.
 * Each settled transfer or release is remembered for the process so a record that stays packed
 * costs nothing on later requests.
 */
export function releaseGcPackedArtifactReferences(
	store: ArtifactStore | undefined,
	messages: readonly AgentMessage[],
	report: ContextGcReport,
	settled: Set<string>,
): void {
	if (!store) return; // no store was ever constructed, so nothing could have been packed to one

	let releasedAny = false;
	for (const record of report.records) {
		if (!PACKED_TOOL_OUTPUT_TOOLS.has(record.toolName)) continue;
		const message = messages[record.messageIndex];
		if (message?.role !== "toolResult") continue;
		for (const artifactId of getToolResultArtifactIds(message.details)) {
			const settledKey = `${artifactId}\0${record.toolCallId}`;
			if (settled.has(settledKey)) continue;
			const citedByOriginal = record.storagePath !== undefined && record.key !== undefined;
			if (citedByOriginal) {
				// Not stored yet: the original that will cite the artifact is still coming.
				if (!record.retrievalAvailable) continue;
				// An unconfirmed hand-off keeps the pack-time holder: the artifact is never left unheld
				// while a retained original cites it.
				if (!store.addReference(artifactId, `context-gc:${record.key}`)) {
					settled.add(settledKey);
					continue;
				}
			}
			if (store.removeReference(artifactId, record.toolCallId)) releasedAny = true;
			settled.add(settledKey);
		}
	}
	// Cleanup only runs immediately after a release actually happened in this pass, so
	// a long session doesn't re-scan the artifact directory on every turn once nothing
	// new became eligible for release.
	if (releasedAny) store.cleanup();
}
