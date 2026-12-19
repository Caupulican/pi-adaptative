import type { EvidenceBundle } from "../../kernel/autonomy-contracts.ts";
import type { SessionEntry, SessionManager } from "../../kernel/node.ts";
import {
	appendSessionSnapshot,
	getLatestSessionSnapshot,
	getSessionSnapshots,
	type SessionSnapshotCodec,
} from "../storage/session-snapshot.ts";
import { normalizeEvidenceBundleForStorage } from "./evidence-bundle.ts";

export const EVIDENCE_BUNDLE_CUSTOM_TYPE = "evidence_bundle";

const EVIDENCE_BUNDLE_SNAPSHOT_CODEC: SessionSnapshotCodec<EvidenceBundle, "bundle"> = {
	customType: EVIDENCE_BUNDLE_CUSTOM_TYPE,
	valueKey: "bundle",
	normalize: normalizeEvidenceBundleForStorage,
};

export function appendEvidenceBundleSnapshot(
	sessionManager: Pick<SessionManager, "appendCustomEntry">,
	bundle: EvidenceBundle,
): string {
	return appendSessionSnapshot(sessionManager, EVIDENCE_BUNDLE_SNAPSHOT_CODEC, bundle);
}

export function getEvidenceBundleSnapshots(entries: readonly SessionEntry[]): EvidenceBundle[] {
	return getSessionSnapshots(entries, EVIDENCE_BUNDLE_SNAPSHOT_CODEC);
}

export function getLatestEvidenceBundleSnapshot(entries: readonly SessionEntry[]): EvidenceBundle | undefined {
	return getLatestSessionSnapshot(entries, EVIDENCE_BUNDLE_SNAPSHOT_CODEC);
}
