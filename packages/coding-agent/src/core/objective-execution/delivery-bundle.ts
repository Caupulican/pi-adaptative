import {
	isValidBranchPushRef,
	type LocalGitDestinationIdentity,
	sanitizeDeliveryErrorText,
} from "../../kernel/delivery-intent.ts";
import { causeHeadline } from "../../kernel/utils/error-text.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { redactKnownSecrets } from "../security/secret-text.ts";
import {
	endpointMatchesPinned,
	formatDeliveryReceiptEndpoint,
	formatDeliveryReceiptRegistry,
} from "./delivery-intent.ts";

export type DeliveryTerminalStatus =
	| "complete"
	| "incomplete"
	| "blocked_external"
	| "blocked_by_initial_authority"
	| "owner_required"
	| "budget_exhausted"
	| "cancelled"
	| "unrecoverable"
	| "semantic_gate_unavailable";

export interface DeliveryArtifact {
	readonly artifactId?: string;
	readonly path: string;
	readonly kind?: string;
	readonly description?: string;
	readonly hash?: string;
	readonly sizeBytes?: number;
	readonly unresolved?: true;
}

export interface DeliveryVerificationRecord {
	readonly gateId: string;
	readonly status: "passed" | "failed" | "waived";
	readonly required: boolean;
	readonly detail?: string;
}

export type SideEffectReceipt<T> =
	| { readonly state: "attempted"; readonly detail: T }
	| { readonly state: "succeeded"; readonly detail: T }
	| { readonly state: "proven"; readonly detail: T }
	| {
			readonly state: "failed";
			readonly error: string;
			readonly detail?: T;
			readonly candidateChangedBeforeDispatch?: true;
	  };

export function sideEffectSucceeded<T>(
	receipt: SideEffectReceipt<T> | undefined,
): receipt is Exclude<SideEffectReceipt<T>, { state: "failed" }> {
	return receipt !== undefined && receipt.state !== "failed";
}

export function sideEffectDetail<T>(receipt: SideEffectReceipt<T> | undefined): T | undefined {
	return receipt && receipt.state !== "failed" ? receipt.detail : receipt?.detail;
}

export interface CommitReceipt {
	readonly sha: string;
	readonly message?: string;
	readonly indexRepairPending?: true;
	readonly publicationIndeterminate?: true;
}

export class CommitIndexSyncError extends Error {
	readonly sha: string;
	readonly indexRepairPending = true as const;
	constructor(sha: string, cause: unknown) {
		super(`commit_index_sync_failed:${sha}`);
		this.name = "CommitIndexSyncError";
		this.sha = sha;
		this.cause = cause;
	}
}

export class CommitPublicationIndeterminateError extends Error {
	readonly sha: string;
	readonly publicationIndeterminate = true as const;
	readonly reconciliationCause?: unknown;
	constructor(sha: string, cause: unknown, reconciliationCause?: unknown) {
		super(`commit_publication_indeterminate:${sha}`);
		this.name = "CommitPublicationIndeterminateError";
		this.sha = sha;
		this.cause = cause;
		this.reconciliationCause = reconciliationCause;
	}
}

export class TagPublicationIndeterminateError extends Error {
	readonly tag: string;
	readonly targetSha: string;
	readonly objectSha: string;
	readonly publicationIndeterminate = true as const;
	readonly reconciliationCause?: unknown;
	constructor(tag: string, targetSha: string, objectSha: string, cause: unknown, reconciliationCause?: unknown) {
		super(`tag_publication_indeterminate:${tag}`);
		this.name = "TagPublicationIndeterminateError";
		this.tag = tag;
		this.targetSha = targetSha;
		this.objectSha = objectSha;
		this.cause = cause;
		this.reconciliationCause = reconciliationCause;
	}
}

export interface PushProofDetail {
	readonly remote: string;
	readonly ref: string;
	readonly endpoint?: string;
	readonly expectedSha: string;
	readonly observedSha: string;
	readonly publicationIndeterminate?: true;
}

export class PushProofError extends Error {
	readonly remote: string;
	readonly ref: string;
	readonly endpoint?: string;
	readonly expectedSha: string;
	readonly observedSha: string;
	readonly publicationIndeterminate?: true;
	constructor(message: string, detail: PushProofDetail, cause?: unknown) {
		super(message, cause !== undefined ? { cause } : undefined);
		this.name = "PushProofError";
		this.remote = detail.remote;
		this.ref = detail.ref;
		this.endpoint = detail.endpoint;
		this.expectedSha = detail.expectedSha;
		this.observedSha = detail.observedSha;
		if (detail.publicationIndeterminate) this.publicationIndeterminate = true;
	}
}

export interface TagPushProofDetail {
	readonly remote: string;
	readonly endpoint?: string;
	readonly tag: string;
	readonly expectedSha: string;
	readonly expectedObjectSha: string;
	readonly observedSha: string;
	readonly observedObjectSha?: string;
	readonly publicationIndeterminate?: true;
}

export class TagPushProofError extends Error {
	readonly remote: string;
	readonly endpoint?: string;
	readonly tag: string;
	readonly expectedSha: string;
	readonly expectedObjectSha: string;
	readonly observedSha: string;
	readonly observedObjectSha?: string;
	readonly publicationIndeterminate?: true;
	constructor(message: string, detail: TagPushProofDetail, cause?: unknown) {
		super(message, cause !== undefined ? { cause } : undefined);
		this.name = "TagPushProofError";
		this.remote = detail.remote;
		this.endpoint = detail.endpoint;
		this.tag = detail.tag;
		this.expectedSha = detail.expectedSha;
		this.expectedObjectSha = detail.expectedObjectSha;
		this.observedSha = detail.observedSha;
		this.observedObjectSha = detail.observedObjectSha;
		if (detail.publicationIndeterminate) this.publicationIndeterminate = true;
	}
}

export interface PushReceipt {
	readonly remote: string;
	readonly ref: string;
	readonly endpoint?: string;
	readonly expectedSha?: string;
	readonly observedSha: string;
	readonly publicationIndeterminate?: true;
}

export interface PublishReceipt {
	readonly publicationId: string;
	readonly packageName?: string;
	readonly version?: string;
	readonly registry?: string;
	readonly integrity?: string;
}

export interface DeployReceipt {
	readonly target: string;
	readonly deploymentId?: string;
}

export interface GithubReleaseReceipt {
	readonly repository?: string;
	readonly tag?: string;
}

export interface DeliverySideEffects {
	readonly commit?: SideEffectReceipt<CommitReceipt>;
	readonly push?: SideEffectReceipt<PushReceipt>;
	readonly deploy?: readonly SideEffectReceipt<DeployReceipt>[];
	readonly tag?: SideEffectReceipt<{
		tag: string;
		targetSha?: string;
		objectSha?: string;
		publicationIndeterminate?: true;
	}>;
	readonly tag_push?: SideEffectReceipt<{
		remote: string;
		endpoint?: string;
		tag: string;
		expectedSha?: string;
		expectedObjectSha?: string;
		observedSha: string;
		observedObjectSha?: string;
		publicationIndeterminate?: true;
	}>;
	readonly publish?: SideEffectReceipt<PublishReceipt>;
	readonly github_release?: SideEffectReceipt<GithubReleaseReceipt>;
}

export interface DeliveryBundle {
	readonly schema_version: "2.0";
	readonly objective_id: string;
	readonly terminal_status: DeliveryTerminalStatus;
	readonly source_revision: string;
	readonly acceptance: Record<string, unknown>;
	readonly verification: readonly DeliveryVerificationRecord[];
	readonly artifacts: readonly DeliveryArtifact[];
	readonly limitations: readonly string[];
	readonly decision_refs?: readonly string[];
	readonly steering_certificate_refs?: readonly string[];
	readonly specialist_refs?: readonly string[];
	readonly capability_refs?: readonly string[];
	readonly responsibility_disposition_refs?: readonly string[];
	readonly waiver_refs?: readonly string[];
	readonly final_commit?: string;
	readonly push_refs?: readonly string[];
	readonly publication_refs?: readonly string[];
	readonly usage?: Record<string, unknown>;
	readonly assurance_profile_requested?: string;
	readonly assurance_profile_used?: string;
	readonly reviewer_refs?: readonly string[];
	readonly failed_gates?: readonly string[];
	readonly required_next_proof?: readonly string[];
	readonly changed_files?: readonly string[];
	readonly diff_digest?: string;
	readonly candidate_snapshot?: {
		readonly repoRoot: string;
		readonly baseRevision: string;
		readonly candidateRevision: string;
		readonly digest: string;
		readonly untrackedPaths: readonly string[];
	};
	readonly side_effects?: DeliverySideEffects;
}

export function buildDeliveryBundle(input: {
	readonly objectiveId: string;
	readonly terminalStatus: DeliveryTerminalStatus;
	readonly sourceRevision: string;
	readonly acceptance?: Record<string, unknown>;
	readonly verification?: readonly DeliveryVerificationRecord[];
	readonly artifacts?: readonly DeliveryArtifact[];
	readonly limitations?: readonly string[];
	readonly decisionRefs?: readonly string[];
	readonly usage?: Record<string, unknown>;
	readonly assuranceProfileRequested?: string;
	readonly assuranceProfileUsed?: string;
	readonly reviewerRefs?: readonly string[];
	readonly failedGates?: readonly string[];
	readonly requiredNextProof?: readonly string[];
	readonly changedFiles?: readonly string[];
	readonly diffDigest?: string;
	readonly candidateSnapshot?: DeliveryBundle["candidate_snapshot"];
	readonly steeringCertificateRefs?: readonly string[];
	readonly specialistRefs?: readonly string[];
	readonly capabilityRefs?: readonly string[];
	readonly responsibilityDispositionRefs?: readonly string[];
	readonly waiverRefs?: readonly string[];
	readonly finalCommit?: string;
	readonly pushRefs?: readonly string[];
	readonly publicationRefs?: readonly string[];
	readonly sideEffects?: DeliverySideEffects;
}): DeliveryBundle {
	return {
		schema_version: "2.0",
		objective_id: input.objectiveId,
		terminal_status: input.terminalStatus,
		source_revision: input.sourceRevision,
		acceptance: input.acceptance ?? {},
		verification: input.verification ?? [],
		artifacts: input.artifacts ?? [],
		limitations: input.limitations ?? [],
		decision_refs: input.decisionRefs,
		...(input.steeringCertificateRefs !== undefined
			? { steering_certificate_refs: input.steeringCertificateRefs }
			: {}),
		...(input.specialistRefs !== undefined ? { specialist_refs: input.specialistRefs } : {}),
		...(input.capabilityRefs !== undefined ? { capability_refs: input.capabilityRefs } : {}),
		...(input.responsibilityDispositionRefs !== undefined
			? { responsibility_disposition_refs: input.responsibilityDispositionRefs }
			: {}),
		...(input.waiverRefs !== undefined ? { waiver_refs: input.waiverRefs } : {}),
		...(input.finalCommit !== undefined ? { final_commit: input.finalCommit } : {}),
		...(input.pushRefs !== undefined ? { push_refs: input.pushRefs } : {}),
		...(input.publicationRefs !== undefined ? { publication_refs: input.publicationRefs } : {}),
		usage: input.usage,
		assurance_profile_requested: input.assuranceProfileRequested,
		assurance_profile_used: input.assuranceProfileUsed,
		reviewer_refs: input.reviewerRefs,
		...(input.failedGates !== undefined ? { failed_gates: input.failedGates } : {}),
		...(input.requiredNextProof !== undefined ? { required_next_proof: input.requiredNextProof } : {}),
		...(input.changedFiles !== undefined ? { changed_files: input.changedFiles } : {}),
		...(input.diffDigest !== undefined ? { diff_digest: input.diffDigest } : {}),
		...(input.candidateSnapshot !== undefined ? { candidate_snapshot: input.candidateSnapshot } : {}),
		...(input.sideEffects !== undefined ? { side_effects: input.sideEffects } : {}),
	};
}

export function enrichDeliveryBundle(
	bundleBase: DeliveryBundle,
	sideEffects: DeliverySideEffects,
	completionAdvice: readonly string[] = [],
	snapshotIdentity?: DeliveryBundle["candidate_snapshot"],
	steeringCertRefs: readonly string[] = [],
): DeliveryBundle {
	const commitDetail = sideEffectSucceeded(sideEffects.commit) ? sideEffects.commit.detail : undefined;
	const pushDetail = sideEffectSucceeded(sideEffects.push) ? sideEffects.push.detail : undefined;
	return {
		...bundleBase,
		limitations: [...bundleBase.limitations, ...completionAdvice],
		...(commitDetail
			? {
					final_commit: commitDetail.sha,
					artifacts: [
						...bundleBase.artifacts,
						{ path: "git:commit", description: `Commit ${commitDetail.sha}`, hash: commitDetail.sha },
					],
				}
			: {}),
		...(pushDetail ? { push_refs: [pushDetail.ref] } : {}),
		side_effects: sideEffects,
		...(snapshotIdentity ? { candidate_snapshot: snapshotIdentity, diff_digest: snapshotIdentity.digest } : {}),
		...(steeringCertRefs.length ? { steering_certificate_refs: steeringCertRefs } : {}),
	};
}

export function interruptedDeliveryResult(
	bundle: DeliveryBundle,
	goalCompletionKey: string | undefined,
	cycleCount: number,
) {
	return {
		status: "unrecoverable" as const,
		goalCompletionKey,
		reasonCodes: ["delivery_interrupted"],
		cycleCount,
		deliveryBundle: {
			...bundle,
			terminal_status: "unrecoverable" as const,
			failed_gates: [...(bundle.failed_gates ?? []), "delivery_interrupted"],
		},
	};
}

export class DeliveryRecoveryReceiptStore {
	private readonly entries = new Map<string, { receipt: DeliverySideEffects; recordedAt: number }>();
	private readonly maxEntries: number;
	private readonly ttlMs: number;
	private readonly now: () => number;
	constructor(options?: { maxEntries?: number; ttlMs?: number; now?: () => number }) {
		this.maxEntries = options?.maxEntries ?? 64;
		this.ttlMs = options?.ttlMs ?? 30 * 60_000;
		this.now = options?.now ?? Date.now;
	}
	private prune(now: number): void {
		for (const [key, entry] of this.entries) {
			if (now - entry.recordedAt >= this.ttlMs) this.entries.delete(key);
		}
	}
	record(objectiveId: string, receipt: DeliverySideEffects): void {
		const now = this.now();
		this.prune(now);
		this.entries.delete(objectiveId);
		this.entries.set(objectiveId, { receipt, recordedAt: now });
		if (this.entries.size > this.maxEntries) {
			const [oldest] = this.entries.keys();
			if (oldest !== undefined) this.entries.delete(oldest);
		}
	}
	get(objectiveId: string): DeliverySideEffects | undefined {
		const now = this.now();
		this.prune(now);
		const entry = this.entries.get(objectiveId);
		if (!entry) return undefined;
		this.entries.delete(objectiveId);
		this.entries.set(objectiveId, entry);
		return entry.receipt;
	}
	take(objectiveId: string): DeliverySideEffects | undefined {
		const receipt = this.get(objectiveId);
		this.entries.delete(objectiveId);
		return receipt;
	}
}

const RECOVERY_DETAIL_FIELDS = [
	"sha",
	"indexRepairPending",
	"publicationIndeterminate",
	"tag",
	"objectSha",
	"targetSha",
	"remote",
	"ref",
	"endpoint",
	"expectedSha",
	"expectedObjectSha",
	"observedSha",
	"observedObjectSha",
	"publicationId",
	"packageName",
	"version",
	"registry",
	"integrity",
	"repository",
	"deploymentId",
] as const;

const RECOVERY_FIELD_MAX = 200;
const RECOVERY_WARNING_MAX = 1200;
const stripInvisible = (s: string) => s.replace(/[\p{Cf}\p{Cs}]+/gu, "");
const collapseCtrl = (s: string) =>
	stripInvisible(s)
		.replace(/[\r\n\t\v\f\u0085\u2028\u2029\p{Cc}]+/gu, " ")
		.trim();
const capText = (s: string, max = RECOVERY_FIELD_MAX) => (s.length > max ? `${s.slice(0, max - 3)}...` : s);
const cleanText = (s: string, max = RECOVERY_FIELD_MAX) =>
	capText(collapseCtrl(redactKnownSecrets(sanitizeDeliveryErrorText(stripInvisible(s)))), max);

const INVALID_INTEGRITY_CHAR_RE = /[\r\n\t\v\f\u0085\u2028\u2029\p{Cc}\p{Cf}\p{Cs}]/u;
export function isValidPackageIntegrity(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0 && !INVALID_INTEGRITY_CHAR_RE.test(value);
}
export const projectDeliveryReviewText = cleanText;

export function sanitizeDeliveryFailureText(error: unknown): string {
	return cleanText(causeHeadline(error), 500);
}

function formatPreparedPackageArtifact(snap: {
	readonly packageName: string;
	readonly version: string;
	readonly registry?: string;
	readonly integrity: string;
}): { packageName: string; version: string; registry?: string; integrity: string } {
	const registry = snap.registry !== undefined ? formatDeliveryReceiptRegistry(snap.registry) : "";
	return {
		packageName: cleanText(snap.packageName),
		version: cleanText(snap.version),
		...(registry ? { registry: capText(collapseCtrl(registry)) } : {}),
		integrity: cleanText(snap.integrity),
	};
}

function readPreparedFields(prepared: unknown) {
	const rec = prepared && typeof prepared === "object" ? (prepared as Record<string, unknown>) : undefined;
	if (!rec) return undefined;
	const { packageName, version, registry, integrity } = rec;
	return {
		packageName: typeof packageName === "string" ? packageName : "",
		version: typeof version === "string" ? version : "",
		...(typeof registry === "string" ? { registry } : {}),
		integrity,
	};
}

export function projectPreparedPackageArtifact(prepared: {
	readonly packageName: string;
	readonly version: string;
	readonly registry?: string;
	readonly integrity: string;
}): { packageName: string; version: string; registry?: string; integrity: string } {
	const snap = readPreparedFields(prepared);
	return formatPreparedPackageArtifact({
		packageName: snap?.packageName ?? "",
		version: snap?.version ?? "",
		...(snap?.registry !== undefined ? { registry: snap.registry } : {}),
		integrity: typeof snap?.integrity === "string" ? snap.integrity : "",
	});
}

export function preparePreparedPackageArtifact(prepared: {
	readonly packageName: string;
	readonly version: string;
	readonly registry?: string;
	readonly integrity: string;
}): {
	readonly display: { packageName: string; version: string; registry?: string; integrity: string };
	readonly expectedIntegrity: string;
} {
	const snap = readPreparedFields(prepared);
	if (!snap || !isValidPackageIntegrity(snap.integrity)) throw new Error("package_integrity_unavailable");
	const expectedIntegrity = snap.integrity.trim();
	return { display: formatPreparedPackageArtifact({ ...snap, integrity: expectedIntegrity }), expectedIntegrity };
}

export function formatDeliveryRecoveryWarning(goalId: string, sideEffects: DeliverySideEffects): string {
	const fmt = (d: unknown) => {
		if (!d || typeof d !== "object") return "";
		const rec = d as Record<string, unknown>;
		const kv = RECOVERY_DETAIL_FIELDS.flatMap((k) => {
			const v = rec[k];
			if (v === undefined || v === "" || v === false) return [];
			const raw = String(v);
			const val =
				k === "registry"
					? capText(collapseCtrl(formatDeliveryReceiptRegistry(raw)))
					: k === "endpoint"
						? capText(collapseCtrl(formatDeliveryReceiptEndpoint(raw)))
						: cleanText(raw);
			return val ? [`${k}=${val}`] : [];
		});
		return kv.length ? `[${kv.join(", ")}]` : "";
	};
	const parts: string[] = [];
	const add = (name: string, r: SideEffectReceipt<unknown> | undefined) => {
		if (!r) return;
		const d = fmt(r.detail);
		if (r.state !== "failed") parts.push(`${name}:${r.state}${d}`);
		else if (r.detail !== undefined) parts.push(`${name}:failed(${cleanText(r.error)})${d}`);
	};
	add("commit", sideEffects.commit);
	add("tag", sideEffects.tag);
	add("tag_push", sideEffects.tag_push);
	add("push", sideEffects.push);
	add("publish", sideEffects.publish);
	if (sideEffects.github_release && sideEffects.github_release.state !== "failed") {
		parts.push(`github_release:${sideEffects.github_release.state}${fmt(sideEffects.github_release.detail)}`);
	}
	for (const d of sideEffects.deploy ?? []) {
		const info = fmt(d.detail);
		const target = cleanText(d.detail?.target ?? "");
		if (d.state !== "failed") parts.push(`deploy(${target}):${d.state}${info}`);
		else if (d.detail?.deploymentId) parts.push(`deploy(${target}):failed(${cleanText(d.error)})${info}`);
	}
	const prefix = `Delivery side effects recorded for goal ${cleanText(goalId)} before interruption (`;
	const suffix = "). Inspect git/release state before retrying.";
	const summary = capText(
		parts.join(", ") || "recorded receipt",
		Math.max(32, RECOVERY_WARNING_MAX - prefix.length - suffix.length),
	);
	return `${prefix}${summary}${suffix}`;
}

export interface BranchPushTarget {
	readonly remote: string;
	readonly ref: string;
	readonly expectedSha: string;
	readonly endpoint?: string;
	readonly localDestination?: LocalGitDestinationIdentity;
}

export interface DeliveryProofObservation {
	readonly head: string;
	readonly parent: string;
	readonly tree: string;
	readonly push?: PushReceipt;
	/** Residue still in the worktree that belongs to the approved candidate. */
	readonly attributableResidue: readonly string[];
}

export interface ApprovedCandidateTree {
	readonly parent: string;
	readonly tree: string;
	readonly digest: string;
	readonly approvalBinding?: string;
}

export interface TagProofObservation {
	readonly tag: string;
	readonly commitSha: string;
	readonly objectSha: string;
}

export interface PublishProofObservation {
	readonly publicationId: string;
	readonly packageName?: string;
	readonly version?: string;
	readonly registry?: string;
	readonly integrity?: string;
	readonly shasum?: string;
}

export interface DeployProofObservation {
	readonly target: string;
	readonly deploymentId: string;
	readonly deployedRevision?: string;
	readonly artifactDigest?: string;
}

export const candidateTreeDigest: (treeOid: string) => string = sha256Hex;

export function proveCommitReceipt(
	approved: ApprovedCandidateTree,
	sha: string,
	observation: DeliveryProofObservation,
): SideEffectReceipt<CommitReceipt> {
	const { tree: approvedTree, parent: approvedParent, digest: approvedDigest } = approved;
	const { tree: obsTree, parent: obsParent, head: obsHead, attributableResidue } = observation;
	if (!approvedTree || !approvedParent || !approvedDigest)
		return { state: "failed", error: "candidate_tree_unavailable" };
	if (obsTree !== approvedTree) return { state: "failed", error: "candidate_tree_mismatch" };
	if (obsParent !== approvedParent) return { state: "failed", error: "commit_parent_mismatch" };
	if (approvedDigest !== candidateTreeDigest(obsTree)) return { state: "failed", error: "candidate_digest_mismatch" };
	if (obsHead !== sha) return { state: "failed", error: "commit_sha_not_head" };
	if (attributableResidue.length) return { state: "failed", error: "candidate_residue_remains" };
	return { state: "proven", detail: { sha } };
}

export function readPropSafe(obj: unknown, key: string): { ok: true; value: unknown } | { ok: false; error: unknown } {
	if (!obj || typeof obj !== "object") return { ok: true, value: undefined };
	try {
		return { ok: true, value: (obj as Record<string, unknown>)[key] };
	} catch (error) {
		return { ok: false, error };
	}
}

export function provePushReceipt(
	target: BranchPushTarget,
	observation: DeliveryProofObservation,
): SideEffectReceipt<PushReceipt> {
	const { remote: targetRemote, ref: targetRef, expectedSha: targetExpectedSha, endpoint: targetEndpoint } = target;
	if (!isValidBranchPushRef(targetRef)) return { state: "failed", error: "push_upstream_unavailable" };
	const { head: obsHead, attributableResidue, push: rawRemote } = observation;
	const baseFail = (ep?: unknown, obsSha = ""): PushReceipt => {
		const rawEp = typeof ep === "string" ? ep : targetEndpoint;
		return {
			remote: targetRemote,
			ref: targetRef,
			...(rawEp !== undefined ? { endpoint: formatDeliveryReceiptEndpoint(rawEp) } : {}),
			expectedSha: targetExpectedSha,
			observedSha: obsSha,
		};
	};
	const failErr = (error: unknown, ep?: unknown, obsSha = ""): SideEffectReceipt<PushReceipt> => ({
		state: "failed",
		error: sanitizeDeliveryFailureText(error),
		detail: baseFail(ep, obsSha),
	});
	if (!rawRemote || typeof rawRemote !== "object")
		return { state: "failed", error: "push_remote_mismatch", detail: baseFail() };
	const remoteR = readPropSafe(rawRemote, "remote");
	if (!remoteR.ok) return failErr(remoteR.error);
	const epR = readPropSafe(rawRemote, "endpoint");
	if (!epR.ok) return failErr(epR.error);
	const epStr = typeof epR.value === "string" ? epR.value : undefined;
	const bestObsSha = () => {
		const r = readPropSafe(rawRemote, "observedSha");
		return r.ok && typeof r.value === "string" ? r.value : "";
	};
	if (remoteR.value !== targetRemote)
		return { state: "failed", error: "push_remote_mismatch", detail: baseFail(epStr, bestObsSha()) };
	if (targetEndpoint !== undefined && !endpointMatchesPinned(epStr, targetEndpoint))
		return { state: "failed", error: "push_remote_mismatch", detail: baseFail(epStr, bestObsSha()) };
	const refR = readPropSafe(rawRemote, "ref");
	if (!refR.ok) return failErr(refR.error, epStr);
	const obsShaR = readPropSafe(rawRemote, "observedSha");
	if (!obsShaR.ok) return failErr(obsShaR.error, epStr);
	const obsSha = typeof obsShaR.value === "string" ? obsShaR.value : "";
	if (refR.value !== targetRef || obsSha !== targetExpectedSha)
		return { state: "failed", error: "push_sha_mismatch", detail: baseFail(epStr, obsSha) };
	const expShaR = readPropSafe(rawRemote, "expectedSha");
	if (!expShaR.ok) return failErr(expShaR.error, epStr, obsSha);
	const indetR = readPropSafe(rawRemote, "publicationIndeterminate");
	if (!indetR.ok) return failErr(indetR.error, epStr, obsSha);
	const detail: PushReceipt = {
		remote: targetRemote,
		ref: targetRef,
		...(epStr !== undefined ? { endpoint: formatDeliveryReceiptEndpoint(epStr) } : {}),
		...(expShaR.value !== undefined ? { expectedSha: expShaR.value as string } : {}),
		observedSha: obsSha,
		...(indetR.value !== undefined ? { publicationIndeterminate: indetR.value as true } : {}),
	};
	// A remote update already happened. Drift here cannot be retried as an undispatched candidate.
	if (obsHead !== targetExpectedSha || attributableResidue.length)
		return {
			state: "failed",
			error: "checkout_changed_after_push",
			detail: { ...detail, expectedSha: targetExpectedSha },
		};
	return { state: "proven", detail };
}

export function proveTagReceipt(input: {
	readonly reportedTag?: string;
	readonly tagError?: string;
	readonly expectedTargetSha?: string;
	readonly expectedObjectSha?: string;
	readonly observation?: TagProofObservation;
}): SideEffectReceipt<{ tag: string; targetSha: string; objectSha: string }> {
	const { tagError, reportedTag, expectedTargetSha, expectedObjectSha, observation: rawObs } = input;
	if (tagError) return { state: "failed", error: tagError };
	if (!reportedTag) return { state: "failed", error: "Missing tag" };
	if (!expectedTargetSha) return { state: "failed", error: "tag_target_unspecified" };
	if (!rawObs || typeof rawObs !== "object") return { state: "failed", error: "tag_proof_unavailable" };
	const tagR = readPropSafe(rawObs, "tag");
	if (!tagR.ok) return { state: "failed", error: sanitizeDeliveryFailureText(tagR.error) };
	if (tagR.value !== reportedTag) return { state: "failed", error: "tag_name_mismatch" };
	const objR = readPropSafe(rawObs, "objectSha");
	if (!objR.ok) return { state: "failed", error: sanitizeDeliveryFailureText(objR.error) };
	if (!expectedObjectSha || !objR.value || objR.value !== expectedObjectSha)
		return { state: "failed", error: "tag_object_mismatch" };
	const commitR = readPropSafe(rawObs, "commitSha");
	if (!commitR.ok) return { state: "failed", error: sanitizeDeliveryFailureText(commitR.error) };
	if (!commitR.value || commitR.value !== expectedTargetSha) return { state: "failed", error: "tag_commit_mismatch" };
	return {
		state: "proven",
		detail: { tag: tagR.value as string, targetSha: commitR.value as string, objectSha: objR.value as string },
	};
}

export function provePublishReceipt(input: {
	readonly reportedId?: string;
	readonly error?: string;
	readonly expectedIntegrity?: string;
	readonly reportedMetadata?: Pick<PublishReceipt, "packageName" | "version" | "registry" | "integrity">;
	readonly observation?: PublishProofObservation;
}): SideEffectReceipt<PublishReceipt> {
	const { reportedId, error, expectedIntegrity, reportedMetadata: rawMeta, observation: rawObs } = input;
	const metaSnap: { packageName?: string; version?: string; registry?: string; integrity?: string } = {};
	if (rawMeta && typeof rawMeta === "object") {
		for (const key of ["packageName", "version", "registry", "integrity"] as const) {
			const r = readPropSafe(rawMeta, key);
			if (!r.ok || r.value === undefined) continue;
			if (key === "registry") {
				const cleanReg = typeof r.value === "string" ? formatDeliveryReceiptRegistry(r.value) : "";
				if (cleanReg) metaSnap.registry = cleanReg;
			} else metaSnap[key] = r.value as string;
		}
	}
	const failDetail = reportedId ? { detail: { publicationId: reportedId, ...metaSnap } } : {};
	if (error) return { state: "failed", error, ...failDetail };
	if (!reportedId) return { state: "failed", error: "Missing id" };
	if (!rawObs || typeof rawObs !== "object")
		return { state: "failed", error: "publish_proof_unavailable", ...failDetail };
	const idR = readPropSafe(rawObs, "publicationId");
	if (!idR.ok) return { state: "failed", error: sanitizeDeliveryFailureText(idR.error), ...failDetail };
	if (idR.value !== reportedId) return { state: "failed", error: "publish_id_mismatch", ...failDetail };
	const intR = readPropSafe(rawObs, "integrity");
	if (!intR.ok) return { state: "failed", error: sanitizeDeliveryFailureText(intR.error), ...failDetail };
	if (
		(expectedIntegrity !== undefined &&
			(!isValidPackageIntegrity(expectedIntegrity) || intR.value !== expectedIntegrity)) ||
		(intR.value !== undefined && !isValidPackageIntegrity(intR.value))
	)
		return { state: "failed", error: "publish_integrity_mismatch", ...failDetail };
	const nameR = readPropSafe(rawObs, "packageName");
	if (!nameR.ok) return { state: "failed", error: sanitizeDeliveryFailureText(nameR.error), ...failDetail };
	const verR = readPropSafe(rawObs, "version");
	if (!verR.ok) return { state: "failed", error: sanitizeDeliveryFailureText(verR.error), ...failDetail };
	const regR = readPropSafe(rawObs, "registry");
	if (!regR.ok) return { state: "failed", error: sanitizeDeliveryFailureText(regR.error), ...failDetail };
	const obsReg = typeof regR.value === "string" && regR.value ? formatDeliveryReceiptRegistry(regR.value) : "";
	return {
		state: "proven",
		detail: {
			publicationId: idR.value as string,
			...(nameR.value ? { packageName: nameR.value as string } : {}),
			...(verR.value ? { version: verR.value as string } : {}),
			...(obsReg ? { registry: obsReg } : {}),
			...(intR.value ? { integrity: intR.value as string } : {}),
		},
	};
}

export function proveDeployReceipt(input: {
	readonly target: string;
	readonly reportedId?: string;
	readonly error?: string;
	readonly expectedRevision?: string;
	readonly expectedArtifactDigest?: string;
	readonly observation?: DeployProofObservation;
}): SideEffectReceipt<{ target: string; deploymentId?: string }> {
	const { target, reportedId, error, expectedRevision, expectedArtifactDigest, observation: rawObs } = input;
	const detail = reportedId ? { target, deploymentId: reportedId } : { target };
	if (error) return { state: "failed", error, detail };
	if (!reportedId) return { state: "failed", error: "Missing id", detail };
	if (!rawObs || typeof rawObs !== "object") return { state: "failed", error: "deploy_proof_unavailable", detail };
	const tR = readPropSafe(rawObs, "target");
	if (!tR.ok) return { state: "failed", error: sanitizeDeliveryFailureText(tR.error), detail };
	const idR = readPropSafe(rawObs, "deploymentId");
	if (!idR.ok) return { state: "failed", error: sanitizeDeliveryFailureText(idR.error), detail };
	if (tR.value !== target || idR.value !== reportedId) return { state: "failed", error: "deploy_id_mismatch", detail };
	const revR = readPropSafe(rawObs, "deployedRevision");
	if (!revR.ok) return { state: "failed", error: sanitizeDeliveryFailureText(revR.error), detail };
	if (revR.value !== undefined && expectedRevision !== undefined && revR.value !== expectedRevision)
		return { state: "failed", error: "deploy_revision_mismatch", detail };
	const artR = readPropSafe(rawObs, "artifactDigest");
	if (!artR.ok) return { state: "failed", error: sanitizeDeliveryFailureText(artR.error), detail };
	if (artR.value !== undefined && expectedArtifactDigest !== undefined && artR.value !== expectedArtifactDigest)
		return { state: "failed", error: "deploy_artifact_mismatch", detail };
	return { state: "proven", detail: { target: tR.value as string, deploymentId: idR.value as string } };
}
