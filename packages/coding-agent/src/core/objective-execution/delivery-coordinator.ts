import { validateExactBranchPushTarget, validateExactTagPushTarget } from "../../kernel/delivery-intent.ts";
import type { ExecutionCharter } from "../autonomy/execution-charter.ts";
import { ObjectiveExecutionInterruptedError } from "./current-objective-execution.ts";
import {
	type CommitReceipt,
	type DeliverySideEffects,
	isValidPackageIntegrity,
	type PushReceipt,
	readPropSafe,
	type SideEffectReceipt,
	sanitizeDeliveryFailureText,
} from "./delivery-bundle.ts";
import {
	endpointMatchesPinned,
	formatDeliveryReceiptEndpoint,
	formatDeliveryReceiptRegistry,
	unresolvedError,
} from "./delivery-intent.ts";
import {
	type ApprovedCandidateTree,
	CandidateChangedBeforeDispatch,
	CommitIndexSyncError,
	CommitPublicationIndeterminateError,
	candidateTreeDigest,
	type DeliveryGitExecutor,
	type DeployProofObservation,
	type PublishProofObservation,
	PushProofError,
	proveCommitReceipt,
	proveDeployReceipt,
	provePublishReceipt,
	provePushReceipt,
	proveTagReceipt,
	TagPublicationIndeterminateError,
	TagPushProofError,
} from "./delivery-proof.ts";

export interface PreparedPackageArtifact {
	readonly id: string;
	readonly packageName: string;
	readonly version: string;
	readonly registry?: string;
	readonly integrity: string;
	readonly shasum: string;
}

export interface DeliveryReleaseExecutor {
	preparePublish?(): Promise<PreparedPackageArtifact>;
	publish?(): Promise<
		{ id: string; integrity?: string; packageName?: string; version?: string; registry?: string } | undefined
	>;
	deploy?(target: string): Promise<{ id: string } | undefined>;
	provePublish?(publicationId: string): Promise<PublishProofObservation>;
	proveDeploy?(target: string): Promise<DeployProofObservation>;
}

export interface DeliveryExecutionInput {
	/** Synchronous, side-effect-free live authority check, independent of frozen delivery authority; checked per effect. */
	readonly beforeEffect?: () => void;
	readonly charter?: ExecutionCharter;
	readonly git?: DeliveryGitExecutor;
	readonly release?: DeliveryReleaseExecutor;
	readonly signal?: AbortSignal;
	readonly candidateUntrackedPaths: readonly string[];
	readonly attributedPaths: readonly string[];
	/** Semantic candidate HEAD. Push-only compares the live HEAD to this revision. */
	readonly candidateRevision?: string;
	readonly approvedCandidate?: ApprovedCandidateTree;
	/** False when the frozen candidate still has worktree edits and no commit will absorb them. */
	readonly worktreeClean?: boolean;
	readonly expectedDeployRevision?: string;
	readonly expectedArtifactDigest?: string;
}

function deliveryFailureMessage(error: unknown, prior?: DeliverySideEffects): string {
	// The goal loop owns a superseded admission. Once work has landed, return the partial receipts.
	if (error instanceof ObjectiveExecutionInterruptedError && prior && Object.keys(prior).length === 0) throw error;
	return sanitizeDeliveryFailureText(error);
}

function gitFailure(error: unknown, prior: DeliverySideEffects): SideEffectReceipt<never> {
	return {
		state: "failed",
		error: deliveryFailureMessage(error, prior),
		...(error instanceof CandidateChangedBeforeDispatch ? { candidateChangedBeforeDispatch: true } : {}),
	};
}

function assertDeliveryCurrent(input: DeliveryExecutionInput): void {
	input.signal?.throwIfAborted();
	input.beforeEffect?.();
}

function readMethodSafe<T extends (...args: never[]) => unknown>(
	obj: unknown,
	key: string,
): { ok: true; fn: T | undefined } | { ok: false; error: unknown } {
	const r = readPropSafe(obj, key);
	if (!r.ok) return r;
	return { ok: true, fn: typeof r.value === "function" ? (r.value as T) : undefined };
}

function readStringFields<K extends string>(
	obj: unknown,
	keys: readonly K[],
): { ok: boolean; error?: unknown; values: Partial<Record<K, string>> } {
	const values: Partial<Record<K, string>> = {};
	let error: unknown;
	let ok = true;
	for (const k of keys) {
		const r = readPropSafe(obj, k);
		if (!r.ok && ok) {
			error = r.error;
			ok = false;
		} else if (r.ok && typeof r.value === "string") values[k] = r.value;
	}
	return ok ? { ok: true, values } : { ok: false, error, values };
}

type CapturedMethod<T extends (...args: never[]) => unknown> =
	| { ok: true; fn: T | undefined }
	| { ok: false; error: unknown };

async function commitCandidate(
	input: DeliveryExecutionInput,
	charter: ExecutionCharter,
	gitObj: DeliveryGitExecutor | undefined,
	commitMethod: CapturedMethod<NonNullable<DeliveryGitExecutor["commit"]>>,
	proveDeliveryMethod: CapturedMethod<NonNullable<DeliveryGitExecutor["proveDelivery"]>>,
): Promise<SideEffectReceipt<CommitReceipt>> {
	const { signal, attributedPaths: paths } = input;
	if (!commitMethod.ok) return gitFailure(commitMethod.error, {});
	if (!commitMethod.fn) return { state: "failed", error: "Git commit unavailable" };
	if (!proveDeliveryMethod.ok) return gitFailure(proveDeliveryMethod.error, {});
	if (!proveDeliveryMethod.fn) return { state: "failed", error: "delivery_proof_unavailable" };
	try {
		const approved = input.approvedCandidate;
		if (!approved?.tree || !approved.parent) return { state: "failed", error: "candidate_tree_unavailable" };
		if (approved.digest !== candidateTreeDigest(approved.tree))
			return { state: "failed", error: "candidate_digest_mismatch" };
		if (input.candidateRevision && input.candidateRevision !== approved.parent)
			return gitFailure(new CandidateChangedBeforeDispatch("candidate_revision_mismatch"), {});
		const intent = charter.delivery.git.commit;
		assertDeliveryCurrent(input);
		const result = await commitMethod.fn.call(gitObj, {
			paths,
			approvedParent: approved.parent,
			approvedTreeOid: approved.tree,
			...(approved.approvalBinding !== undefined ? { approvalBinding: approved.approvalBinding } : {}),
			message: intent ? intent.message : undefined,
			...(input.beforeEffect ? { assertAuthority: input.beforeEffect } : {}),
			signal,
		});
		const committedSha = result && typeof result === "object" ? result.sha : undefined;
		if (!committedSha) return { state: "failed", error: "Missing sha" };
		try {
			const observation = await proveDeliveryMethod.fn.call(
				gitObj,
				{ candidateUntrackedPaths: input.candidateUntrackedPaths },
				signal,
			);
			const receipt = proveCommitReceipt(approved, committedSha, observation);
			return receipt.state === "failed" && !receipt.detail ? { ...receipt, detail: { sha: committedSha } } : receipt;
		} catch (proveError) {
			return {
				state: "failed",
				error: deliveryFailureMessage(proveError),
				detail: { sha: committedSha },
			};
		}
	} catch (error) {
		if (error instanceof CommitPublicationIndeterminateError) {
			return {
				state: "failed",
				error: deliveryFailureMessage(error, {}),
				detail: { sha: error.sha, publicationIndeterminate: true },
			};
		}
		if (error instanceof CommitIndexSyncError) {
			return {
				state: "failed",
				error: deliveryFailureMessage(error, {}),
				detail: { sha: error.sha, indexRepairPending: true },
			};
		}
		return gitFailure(error, {});
	}
}

async function pushCandidate(
	input: DeliveryExecutionInput,
	charter: ExecutionCharter,
	sha: string,
	prior: DeliverySideEffects,
	gitObj: DeliveryGitExecutor | undefined,
	pushMethod: CapturedMethod<NonNullable<DeliveryGitExecutor["push"]>>,
	proveDeliveryMethod: CapturedMethod<NonNullable<DeliveryGitExecutor["proveDelivery"]>>,
): Promise<SideEffectReceipt<PushReceipt>> {
	const { signal } = input;
	const frozen = charter.delivery.git.push;
	if (!frozen)
		return { state: "failed", error: unresolvedError(charter.delivery, "push") ?? "push_upstream_unavailable" };
	const targetErr = validateExactBranchPushTarget(frozen);
	if (targetErr) return { state: "failed", error: targetErr };
	if (!pushMethod.ok) return gitFailure(pushMethod.error, prior);
	if (!pushMethod.fn) return { state: "failed", error: "Git push unavailable" };
	if (!proveDeliveryMethod.ok) return gitFailure(proveDeliveryMethod.error, prior);
	if (!proveDeliveryMethod.fn) return { state: "failed", error: "delivery_proof_unavailable" };
	const target = {
		remote: frozen.remote,
		ref: frozen.ref,
		expectedSha: sha,
		...(frozen.endpoint !== undefined ? { endpoint: frozen.endpoint } : {}),
		...(frozen.localDestination !== undefined ? { localDestination: frozen.localDestination } : {}),
	};
	try {
		assertDeliveryCurrent(input);
		const pushed = input.beforeEffect
			? await pushMethod.fn.call(gitObj, target, signal, undefined, input.beforeEffect)
			: await pushMethod.fn.call(gitObj, target, signal);
		const pushedR = readStringFields(pushed, ["ref", "remote", "endpoint"]);
		const { ref: pushedRef, remote: pushedRemote, endpoint: pushedEndpoint } = pushedR.values;
		const pushFail = (err: string): SideEffectReceipt<PushReceipt> => {
			const driftEndpoint = pushedEndpoint ?? frozen.endpoint;
			return {
				state: "failed",
				error: err,
				detail: {
					remote: frozen.remote,
					ref: frozen.ref,
					...(driftEndpoint !== undefined ? { endpoint: formatDeliveryReceiptEndpoint(driftEndpoint) } : {}),
					expectedSha: sha,
					observedSha: "",
				},
			};
		};
		if (!pushedR.ok) return pushFail(deliveryFailureMessage(pushedR.error));
		if (!pushedRef) return { state: "failed", error: "Missing ref" };
		if (
			pushedRef !== frozen.ref ||
			(pushedRemote !== undefined && pushedRemote !== frozen.remote) ||
			(frozen.endpoint !== undefined && !endpointMatchesPinned(pushedEndpoint, frozen.endpoint))
		)
			return pushFail("push_upstream_drift");
		const receiptTarget =
			target.endpoint === undefined && pushedEndpoint !== undefined
				? { ...target, endpoint: pushedEndpoint }
				: target;
		try {
			const observation = await proveDeliveryMethod.fn.call(
				gitObj,
				{ candidateUntrackedPaths: input.candidateUntrackedPaths, push: target },
				signal,
			);
			return provePushReceipt(receiptTarget, observation);
		} catch (proveError) {
			return {
				state: "failed",
				error: deliveryFailureMessage(proveError),
				detail: {
					remote: receiptTarget.remote,
					ref: receiptTarget.ref,
					...(receiptTarget.endpoint !== undefined
						? { endpoint: formatDeliveryReceiptEndpoint(receiptTarget.endpoint) }
						: {}),
					expectedSha: receiptTarget.expectedSha,
					observedSha: "",
				},
			};
		}
	} catch (error) {
		if (error instanceof PushProofError) {
			return {
				state: "failed",
				error: deliveryFailureMessage(error),
				detail: {
					remote: error.remote,
					ref: error.ref,
					...(error.endpoint !== undefined ? { endpoint: formatDeliveryReceiptEndpoint(error.endpoint) } : {}),
					expectedSha: error.expectedSha,
					observedSha: error.observedSha,
					...(error.publicationIndeterminate ? { publicationIndeterminate: true } : {}),
				},
			};
		}
		return gitFailure(error, prior);
	}
}

/**
 * Exact side effects for one frozen DeliveryIntent.
 * Completion does not run these. Finalization does not run these.
 */
export async function executeDelivery(input: DeliveryExecutionInput): Promise<DeliverySideEffects> {
	const charter = input.charter;
	if (!charter) return {};
	const intent = charter.delivery;
	const gitBlocked = intent.baselineDirty && (charter.git.commit || charter.git.push);
	const sideEffects: {
		commit?: DeliverySideEffects["commit"];
		tag?: DeliverySideEffects["tag"];
		tag_push?: DeliverySideEffects["tag_push"];
		push?: DeliverySideEffects["push"];
		publish?: DeliverySideEffects["publish"];
		deploy?: DeliverySideEffects["deploy"];
		github_release?: DeliverySideEffects["github_release"];
	} = {};

	const gitR = readPropSafe(input, "git");
	const gitObj =
		gitR.ok && gitR.value && typeof gitR.value === "object" ? (gitR.value as DeliveryGitExecutor) : undefined;
	const releaseR = readPropSafe(input, "release");
	const releaseObj =
		releaseR.ok && releaseR.value && typeof releaseR.value === "object"
			? (releaseR.value as DeliveryReleaseExecutor)
			: undefined;

	let cachedProveDelivery: CapturedMethod<NonNullable<DeliveryGitExecutor["proveDelivery"]>> | undefined;
	const getProveDelivery = () => {
		if (!gitR.ok) return gitR;
		if (!cachedProveDelivery) {
			cachedProveDelivery = gitObj
				? readMethodSafe<NonNullable<DeliveryGitExecutor["proveDelivery"]>>(gitObj, "proveDelivery")
				: { ok: true, fn: undefined };
		}
		return cachedProveDelivery;
	};

	// Every dependent effect consumes a proven receipt. Missing downstream entries mean no attempt.
	let targetSha = input.candidateRevision;
	if (charter.git.commit) {
		if (gitBlocked) {
			sideEffects.commit = { state: "failed", error: "delivery_unsafe_unowned_changes" };
		} else if (!gitR.ok) {
			sideEffects.commit = gitFailure(gitR.error, sideEffects);
		} else {
			const commitMethod = gitObj
				? readMethodSafe<NonNullable<DeliveryGitExecutor["commit"]>>(gitObj, "commit")
				: { ok: true as const, fn: undefined };
			sideEffects.commit = await commitCandidate(input, charter, gitObj, commitMethod, getProveDelivery());
		}
		if (sideEffects.commit.state !== "proven") return sideEffects;
		targetSha = sideEffects.commit.detail.sha;
	}
	const dirty = !charter.git.commit && input.worktreeClean === false;
	if (charter.git.create_tag) {
		const tag = intent.git.tag;
		const blocked = unresolvedError(intent, "tag_push") ?? unresolvedError(intent, "tag");
		if (blocked) return { ...sideEffects, tag: { state: "failed", error: blocked } };
		if (!tag) return { ...sideEffects, tag: { state: "failed", error: "tag_name_required" } };
		if (dirty || !targetSha)
			return {
				...sideEffects,
				tag: {
					state: "failed",
					error: dirty ? "commit_required_for_dirty_candidate" : "tag_target_unspecified",
					...(dirty ? { candidateChangedBeforeDispatch: true } : {}),
				},
			};
		if (!gitR.ok) return { ...sideEffects, tag: gitFailure(gitR.error, sideEffects) };
		const tagMethod = gitObj
			? readMethodSafe<NonNullable<DeliveryGitExecutor["tag"]>>(gitObj, "tag")
			: { ok: true as const, fn: undefined };
		const proveTagMethod = gitObj
			? readMethodSafe<NonNullable<DeliveryGitExecutor["proveTag"]>>(gitObj, "proveTag")
			: { ok: true as const, fn: undefined };
		const pushTagMethod = tag.push
			? gitObj
				? readMethodSafe<NonNullable<DeliveryGitExecutor["pushTag"]>>(gitObj, "pushTag")
				: { ok: true as const, fn: undefined }
			: { ok: true as const, fn: undefined };
		if (!tagMethod.ok) return { ...sideEffects, tag: gitFailure(tagMethod.error, sideEffects) };
		if (!proveTagMethod.ok) return { ...sideEffects, tag: gitFailure(proveTagMethod.error, sideEffects) };
		if (!tagMethod.fn || !proveTagMethod.fn)
			return { ...sideEffects, tag: { state: "failed", error: "tag_proof_unavailable" } };
		try {
			assertDeliveryCurrent(input);
			const tagged = input.beforeEffect
				? await tagMethod.fn.call(gitObj, tag.name, input.signal, targetSha, undefined, input.beforeEffect)
				: await tagMethod.fn.call(gitObj, tag.name, input.signal, targetSha);
			const tagR = readStringFields(tagged, ["tag", "objectSha", "targetSha"]);
			const { tag: taggedTag, objectSha: taggedObjectSha, targetSha: taggedTargetSha } = tagR.values;
			const createdDetail = {
				tag: taggedTag ?? tag.name,
				targetSha: taggedTargetSha ?? targetSha,
				...(taggedObjectSha ? { objectSha: taggedObjectSha } : {}),
			};
			if (!tagR.ok)
				return {
					...sideEffects,
					tag: { state: "failed", error: deliveryFailureMessage(tagR.error), detail: createdDetail },
				};
			if (taggedTag !== tag.name) throw new Error("tag_name_mismatch");
			if (!taggedObjectSha) throw new Error("tag_object_missing");
			try {
				const receipt = proveTagReceipt({
					reportedTag: tag.name,
					expectedTargetSha: targetSha,
					expectedObjectSha: taggedObjectSha,
					observation: await proveTagMethod.fn.call(gitObj, tag.name, input.signal),
				});
				sideEffects.tag =
					receipt.state === "failed" && receipt.detail === undefined
						? { ...receipt, detail: createdDetail }
						: receipt;
			} catch (proveError) {
				return {
					...sideEffects,
					tag: { state: "failed", error: deliveryFailureMessage(proveError), detail: createdDetail },
				};
			}
			if (sideEffects.tag.state !== "proven") return sideEffects;
		} catch (error) {
			if (error instanceof TagPublicationIndeterminateError) {
				return {
					...sideEffects,
					tag: {
						state: "failed",
						error: deliveryFailureMessage(error, sideEffects),
						detail: {
							tag: error.tag,
							targetSha: error.targetSha,
							objectSha: error.objectSha,
							publicationIndeterminate: true,
						},
					},
				};
			}
			return { ...sideEffects, tag: gitFailure(error, sideEffects) };
		}
		if (tag.push) {
			try {
				if (!pushTagMethod.ok) return { ...sideEffects, tag_push: gitFailure(pushTagMethod.error, sideEffects) };
				if (!tag.remote || !pushTagMethod.fn) throw new Error("tag_push_unavailable");
				const tagTargetErr = validateExactTagPushTarget({
					remote: tag.remote,
					name: tag.name,
					endpoint: tag.endpoint,
				});
				if (tagTargetErr) throw new Error(tagTargetErr);
				assertDeliveryCurrent(input);
				const expectedObjectSha = sideEffects.tag.detail.objectSha;
				if (!expectedObjectSha) throw new Error("tag_object_missing");
				const pushTagRequest = {
					remote: tag.remote,
					name: tag.name,
					expectedSha: targetSha,
					expectedObjectSha,
					...(tag.endpoint !== undefined ? { endpoint: tag.endpoint } : {}),
					...(tag.localDestination !== undefined ? { localDestination: tag.localDestination } : {}),
				};
				const pushed = input.beforeEffect
					? await pushTagMethod.fn.call(gitObj, pushTagRequest, input.signal, undefined, input.beforeEffect)
					: await pushTagMethod.fn.call(gitObj, pushTagRequest, input.signal);
				const pushTagR = readStringFields(pushed, [
					"remote",
					"endpoint",
					"tag",
					"observedSha",
					"observedObjectSha",
				]);
				const {
					remote: pushedRemote,
					endpoint: pushedEndpoint,
					tag: pushedTag,
					observedSha: pushedObservedSha,
					observedObjectSha: pushedObservedObjectSha,
				} = pushTagR.values;
				const tagEndpoint = pushedEndpoint ?? tag.endpoint;
				const tagFail = (err: string) => ({
					state: "failed" as const,
					error: err,
					detail: {
						remote: tag.remote!,
						...(tagEndpoint !== undefined ? { endpoint: formatDeliveryReceiptEndpoint(tagEndpoint) } : {}),
						tag: tag.name,
						expectedSha: targetSha,
						expectedObjectSha,
						observedSha: pushedObservedSha ?? "",
						...(pushedObservedObjectSha !== undefined ? { observedObjectSha: pushedObservedObjectSha } : {}),
					},
				});
				if (!pushTagR.ok) return { ...sideEffects, tag_push: tagFail(deliveryFailureMessage(pushTagR.error)) };
				if (pushedTag !== tag.name || pushedObservedSha !== targetSha || pushedRemote !== tag.remote)
					return { ...sideEffects, tag_push: tagFail("tag_push_sha_mismatch") };
				if (tag.endpoint !== undefined && !endpointMatchesPinned(pushedEndpoint, tag.endpoint))
					return { ...sideEffects, tag_push: tagFail("tag_push_upstream_drift") };
				if (pushedObservedObjectSha !== expectedObjectSha)
					return { ...sideEffects, tag_push: tagFail("tag_push_object_mismatch") };
				sideEffects.tag_push = {
					state: "proven",
					detail: {
						remote: pushedRemote,
						...(pushedEndpoint !== undefined ? { endpoint: formatDeliveryReceiptEndpoint(pushedEndpoint) } : {}),
						tag: pushedTag,
						observedSha: pushedObservedSha,
						observedObjectSha: pushedObservedObjectSha,
					},
				};
			} catch (error) {
				if (error instanceof TagPushProofError) {
					return {
						...sideEffects,
						tag_push: {
							state: "failed",
							error: deliveryFailureMessage(error),
							detail: {
								remote: error.remote,
								...(error.endpoint !== undefined
									? { endpoint: formatDeliveryReceiptEndpoint(error.endpoint) }
									: {}),
								tag: error.tag,
								expectedSha: error.expectedSha,
								expectedObjectSha: error.expectedObjectSha,
								observedSha: error.observedSha,
								...(error.observedObjectSha !== undefined
									? { observedObjectSha: error.observedObjectSha }
									: {}),
								...(error.publicationIndeterminate ? { publicationIndeterminate: true } : {}),
							},
						},
					};
				}
				return { ...sideEffects, tag_push: gitFailure(error, sideEffects) };
			}
		}
	}
	if (charter.git.push) {
		if (gitBlocked) return { ...sideEffects, push: { state: "failed", error: "delivery_unsafe_unowned_changes" } };
		if (dirty || !targetSha)
			return {
				...sideEffects,
				push: {
					state: "failed",
					error: dirty ? "commit_required_for_dirty_candidate" : "stale_candidate",
					candidateChangedBeforeDispatch: true,
				},
			};
		if (!gitR.ok) return { ...sideEffects, push: gitFailure(gitR.error, sideEffects) };
		const pushMethod = gitObj
			? readMethodSafe<NonNullable<DeliveryGitExecutor["push"]>>(gitObj, "push")
			: { ok: true as const, fn: undefined };
		sideEffects.push = await pushCandidate(
			input,
			charter,
			targetSha,
			sideEffects,
			gitObj,
			pushMethod,
			getProveDelivery(),
		);
		if (sideEffects.push.state !== "proven") return sideEffects;
	}

	let reportedPublicationId: string | undefined;
	let reportedIntegrity: string | undefined;
	let reportedPublishMeta:
		| { packageName?: string; version?: string; registry?: string; integrity?: string }
		| undefined;
	let publishError: string | undefined;
	const reportedDeploys: { target: string; id?: string; error?: string }[] = [];
	if (charter.release.package_publish) {
		const blocked = unresolvedError(intent, "package_publish");
		const publishMethod = !releaseR.ok
			? releaseR
			: releaseObj
				? readMethodSafe<NonNullable<DeliveryReleaseExecutor["publish"]>>(releaseObj, "publish")
				: { ok: true as const, fn: undefined };
		const provePublishMethod = !releaseR.ok
			? releaseR
			: releaseObj
				? readMethodSafe<NonNullable<DeliveryReleaseExecutor["provePublish"]>>(releaseObj, "provePublish")
				: { ok: true as const, fn: undefined };
		if (blocked) publishError = blocked;
		else if (!publishMethod.ok) publishError = deliveryFailureMessage(publishMethod.error, sideEffects);
		else if (!provePublishMethod.ok) publishError = deliveryFailureMessage(provePublishMethod.error, sideEffects);
		else if (!publishMethod.fn) publishError = "Package publish unavailable";
		else if (!provePublishMethod.fn) publishError = "publish_proof_unavailable";
		else {
			try {
				assertDeliveryCurrent(input);
				const pubRes = await publishMethod.fn.call(releaseObj);
				const idR = readPropSafe(pubRes, "id");
				if (!idR.ok) publishError = deliveryFailureMessage(idR.error, sideEffects);
				else if (idR.value) {
					reportedPublicationId = String(idR.value);
					const meta: { packageName?: string; version?: string; registry?: string; integrity?: string } = {};
					for (const key of ["packageName", "version", "registry", "integrity"] as const) {
						const r = readPropSafe(pubRes, key);
						if (!r.ok) {
							publishError ??= deliveryFailureMessage(r.error);
							continue;
						}
						if (key === "integrity") {
							if (r.value === undefined) continue;
							if (isValidPackageIntegrity(r.value)) meta.integrity = reportedIntegrity = r.value.trim();
							else reportedIntegrity = "";
						} else if (typeof r.value === "string" && r.value) {
							const val = key === "registry" ? formatDeliveryReceiptRegistry(r.value) : r.value;
							if (val) meta[key] = val;
						}
					}
					if (Object.keys(meta).length > 0) reportedPublishMeta = meta;
				} else publishError = "Missing id";
			} catch (error) {
				publishError = deliveryFailureMessage(error, reportedPublicationId ? undefined : sideEffects);
			}
		}
		let publishObservation: PublishProofObservation | undefined;
		if (reportedPublicationId && publishError === undefined && provePublishMethod.ok && provePublishMethod.fn) {
			try {
				publishObservation = await provePublishMethod.fn.call(releaseObj, reportedPublicationId);
			} catch (error) {
				publishError = deliveryFailureMessage(error);
			}
		}
		const expectedIntegrity =
			reportedIntegrity === ""
				? ""
				: input.expectedArtifactDigest !== undefined
					? isValidPackageIntegrity(input.expectedArtifactDigest)
						? input.expectedArtifactDigest.trim()
						: ""
					: reportedIntegrity;
		try {
			sideEffects.publish = provePublishReceipt({
				reportedId: reportedPublicationId,
				error: publishError,
				expectedIntegrity,
				reportedMetadata: reportedPublishMeta,
				observation: publishObservation,
			});
		} catch (error) {
			sideEffects.publish = {
				state: "failed",
				error: deliveryFailureMessage(error),
				...(reportedPublicationId
					? { detail: { publicationId: reportedPublicationId, ...reportedPublishMeta } }
					: {}),
			};
		}
		if (sideEffects.publish.state !== "proven") return sideEffects;
	}

	let proveDeployMethod: CapturedMethod<NonNullable<DeliveryReleaseExecutor["proveDeploy"]>> = {
		ok: true,
		fn: undefined,
	};
	if (charter.release.deploy_targets.length > 0) {
		const deployMethod = !releaseR.ok
			? releaseR
			: releaseObj
				? readMethodSafe<NonNullable<DeliveryReleaseExecutor["deploy"]>>(releaseObj, "deploy")
				: { ok: true as const, fn: undefined };
		proveDeployMethod = !releaseR.ok
			? releaseR
			: releaseObj
				? readMethodSafe<NonNullable<DeliveryReleaseExecutor["proveDeploy"]>>(releaseObj, "proveDeploy")
				: { ok: true as const, fn: undefined };
		if (!deployMethod.ok) {
			const err = deliveryFailureMessage(deployMethod.error, sideEffects);
			for (const target of charter.release.deploy_targets) reportedDeploys.push({ target, error: err });
		} else if (!proveDeployMethod.ok) {
			const err = deliveryFailureMessage(proveDeployMethod.error, sideEffects);
			for (const target of charter.release.deploy_targets) reportedDeploys.push({ target, error: err });
		} else if (!deployMethod.fn || !proveDeployMethod.fn) {
			for (const target of charter.release.deploy_targets)
				reportedDeploys.push({ target, error: "deploy_adapter_unavailable" });
		} else {
			for (const target of charter.release.deploy_targets) {
				try {
					assertDeliveryCurrent(input);
					const depRes = await deployMethod.fn.call(releaseObj, target);
					const idR = readPropSafe(depRes, "id");
					if (!idR.ok)
						reportedDeploys.push({
							target,
							error: deliveryFailureMessage(idR.error, reportedDeploys.length ? undefined : sideEffects),
						});
					else if (idR.value) reportedDeploys.push({ target, id: String(idR.value) });
					else reportedDeploys.push({ target, error: "Missing id" });
				} catch (error) {
					reportedDeploys.push({
						target,
						error: deliveryFailureMessage(error, reportedDeploys.length ? undefined : sideEffects),
					});
				}
			}
		}
	}

	if (charter.release.github_release) {
		sideEffects.github_release = {
			state: "failed",
			error: "github_release_unsupported",
			...(intent.githubRelease ? { detail: intent.githubRelease } : {}),
		};
	}

	if (reportedDeploys.length > 0) {
		const deployReceipts: NonNullable<DeliverySideEffects["deploy"]>[number][] = [];
		for (const deployment of reportedDeploys) {
			let deployObservation: DeployProofObservation | undefined;
			let error = deployment.error;
			if (deployment.id && error === undefined && proveDeployMethod.ok && proveDeployMethod.fn) {
				try {
					deployObservation = await proveDeployMethod.fn.call(releaseObj, deployment.target);
				} catch (caught) {
					error = deliveryFailureMessage(caught);
				}
			}
			try {
				deployReceipts.push(
					proveDeployReceipt({
						target: deployment.target,
						reportedId: deployment.id,
						error,
						expectedRevision: input.expectedDeployRevision ?? targetSha,
						expectedArtifactDigest: input.expectedArtifactDigest,
						observation: deployObservation,
					}),
				);
			} catch (caught) {
				deployReceipts.push({
					state: "failed",
					error: deliveryFailureMessage(caught),
					detail: deployment.id
						? { target: deployment.target, deploymentId: deployment.id }
						: { target: deployment.target },
				});
			}
		}
		sideEffects.deploy = deployReceipts;
	}

	return sideEffects;
}

export function deliveryReceiptFailed(sideEffects: DeliverySideEffects): boolean {
	return (
		sideEffects.commit?.state === "failed" ||
		sideEffects.tag?.state === "failed" ||
		sideEffects.tag_push?.state === "failed" ||
		sideEffects.push?.state === "failed" ||
		sideEffects.publish?.state === "failed" ||
		sideEffects.github_release?.state === "failed" ||
		(sideEffects.deploy ?? []).some((receipt) => receipt.state === "failed")
	);
}

/** True when any delivery effect succeeded/was attempted or recorded a post-dispatch detail. */
export function deliveryHasRecordedReceipt(sideEffects: DeliverySideEffects): boolean {
	const has = (receipt: SideEffectReceipt<unknown> | undefined) =>
		receipt !== undefined && (receipt.state !== "failed" || receipt.detail !== undefined);
	return (
		has(sideEffects.commit) ||
		has(sideEffects.tag) ||
		has(sideEffects.tag_push) ||
		has(sideEffects.push) ||
		has(sideEffects.publish) ||
		(sideEffects.github_release !== undefined && sideEffects.github_release.state !== "failed") ||
		(sideEffects.deploy ?? []).some((d) => d.state !== "failed" || Boolean(d.detail?.deploymentId))
	);
}

/** Re-evaluation is safe only when the first effect was refused before dispatch. */
export function deliveryCandidateIdentityLost(sideEffects: DeliverySideEffects): boolean {
	const first = sideEffects.commit ?? sideEffects.tag ?? sideEffects.push;
	return first?.state === "failed" && first.detail === undefined && first.candidateChangedBeforeDispatch === true;
}
