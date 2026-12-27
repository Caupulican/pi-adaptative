import { isDeepStrictEqual } from "node:util";
import type {
	RepositoryWorkEvidenceJournalRef,
	RepositoryWorkEvidenceScopeRef,
} from "../../kernel/goal-policy-contracts.ts";
import type { SessionManager } from "../../kernel/node.ts";
import { isSessionAppendAnchorCurrent } from "../storage/session-snapshot.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import type { AddedSuppression } from "./suppression-scan.ts";
import {
	captureWorkBaseline,
	discoverWorkRepositoryAsync,
	readWorkDiff,
	retainWorkBaseline,
	WORK_DIFF_CAPTURE_BYTES,
	WORK_DIFF_FILES_LIMIT,
	WORK_DIFF_SUPPRESSION_LIMIT,
	WORK_DIFF_UNTRACKED_LIMIT,
	type WorkBaseline,
	type WorkDiff,
	type WorkEvidenceOperationOptions,
	workEvidenceDiagnostic,
} from "./work-diff.ts";

type RepositoryWorkEvidenceScope = RepositoryWorkEvidenceScopeRef<WorkBaseline>;
type RepositoryWorkEvidenceJournal = RepositoryWorkEvidenceJournalRef<
	RepositoryWorkEvidenceScope,
	WorkEvidenceOperationOptions
>;

export const WORK_EVIDENCE_CUSTOM_TYPE = "pi_repository_work_evidence";

interface WorkEvidenceRecord {
	readonly version: 1;
	readonly objectiveId: string;
	readonly scopes: readonly RepositoryWorkEvidenceScope[];
}

interface WorkEvidenceDeltaRecord {
	readonly version: 2;
	readonly objectiveId: string;
	readonly op: "open" | "close";
	readonly repositoryRoot: string;
	readonly observationId: string;
}

interface InMemoryObservation {
	readonly objectiveId: string;
	readonly repositoryRoot: string;
	readonly observationId: string;
	readonly branchAnchor: string | undefined;
}

function canRecoverSnapshotDiagnostic(diagnostic: string | undefined): boolean {
	return (
		diagnostic === undefined ||
		diagnostic === "repository_fingerprint_unavailable" ||
		diagnostic === "repository_fingerprint_unstable"
	);
}

function validBaseline(value: unknown, root: string): value is WorkBaseline {
	return (
		isPlainRecord(value) &&
		value.root === root &&
		typeof value.revision === "string" &&
		(value.revision === "unborn" || /^[0-9a-f]{40,64}$/.test(value.revision)) &&
		typeof value.tree === "string" &&
		/^[0-9a-f]{40,64}$/.test(value.tree)
	);
}

function validRecord(value: unknown): value is WorkEvidenceRecord {
	return (
		isPlainRecord(value) &&
		value.version === 1 &&
		typeof value.objectiveId === "string" &&
		Array.isArray(value.scopes) &&
		value.scopes.every(
			(scope: unknown) =>
				isPlainRecord(scope) &&
				typeof scope.repositoryRoot === "string" &&
				Array.isArray(scope.changedPaths) &&
				scope.changedPaths.every((path: unknown) => typeof path === "string") &&
				(scope.baseline === undefined || validBaseline(scope.baseline, scope.repositoryRoot)) &&
				(scope.pathScope === undefined || scope.pathScope === "repository") &&
				(scope.pendingObservationIds === undefined ||
					(Array.isArray(scope.pendingObservationIds) &&
						scope.pendingObservationIds.every((id: unknown) => typeof id === "string" && id.length > 0))) &&
				(scope.observedMutation === undefined || scope.observedMutation === true) &&
				(scope.diagnostic === undefined || typeof scope.diagnostic === "string"),
		)
	);
}

function validDeltaRecord(value: unknown): value is WorkEvidenceDeltaRecord {
	return (
		isPlainRecord(value) &&
		value.version === 2 &&
		typeof value.objectiveId === "string" &&
		(value.op === "open" || value.op === "close") &&
		typeof value.repositoryRoot === "string" &&
		typeof value.observationId === "string" &&
		value.observationId.length > 0
	);
}

function withNormalizedPendingIds(
	scope: RepositoryWorkEvidenceScope,
	pendingIds: readonly string[],
): RepositoryWorkEvidenceScope {
	if (pendingIds.length > 0) return { ...scope, pendingObservationIds: pendingIds };
	const { pendingObservationIds: _ignored, ...rest } = scope;
	return rest;
}

/** Branch journal adapter; the mutation observer is the sole producer of scope and change evidence. */
export function createSessionWorkEvidenceJournal(getManager: () => SessionManager): RepositoryWorkEvidenceJournal {
	type BaselineResult = Awaited<ReturnType<RepositoryWorkEvidenceJournal["ensureBaseline"]>>;
	const baselineCaptures = new Map<string, Promise<BaselineResult>>();
	const inMemoryObservations = new Map<string, InMemoryObservation>();
	const memoryKey = (objectiveId: string, repositoryRoot: string, observationId: string): string =>
		`${objectiveId}\0${repositoryRoot}\0${observationId}`;
	const anchor = (): string =>
		JSON.stringify({ sessionId: getManager().getSessionId(), leafId: getManager().getLeafId() });
	const isCurrentBranchAnchor = (branchAnchor: string | undefined): boolean => {
		if (branchAnchor === undefined) return false;
		try {
			const value: unknown = JSON.parse(branchAnchor);
			return (
				isPlainRecord(value) &&
				typeof value.sessionId === "string" &&
				(value.leafId === null || typeof value.leafId === "string") &&
				isSessionAppendAnchorCurrent(getManager(), { sessionId: value.sessionId, leafId: value.leafId })
			);
		} catch {
			return false;
		}
	};
	const assertCurrent = (branchAnchor: string | undefined): void => {
		if (branchAnchor === undefined) throw new Error("Repository outcome evidence has no owning branch anchor");
		if (!isCurrentBranchAnchor(branchAnchor))
			throw new Error("Repository outcome evidence belongs to a stale session branch");
	};
	const invalidScope = (): RepositoryWorkEvidenceScope => ({
		repositoryRoot: "unknown",
		changedPaths: [],
		observedMutation: true,
		diagnostic: "repository_work_journal_invalid",
	});
	const readState = (
		objectiveId: string,
	): { readonly scopes: RepositoryWorkEvidenceScope[]; readonly hasDeltas: boolean } => {
		let fromId: string | undefined;
		const deltas: WorkEvidenceDeltaRecord[] = [];
		let baseScopes: RepositoryWorkEvidenceScope[] = [];
		for (;;) {
			const entry = getManager().getLatestCustomEntryOnBranch(WORK_EVIDENCE_CUSTOM_TYPE, fromId);
			if (!entry) break;
			if (validDeltaRecord(entry.data)) {
				if (entry.data.objectiveId === objectiveId) deltas.push(entry.data);
			} else if (validRecord(entry.data)) {
				if (entry.data.objectiveId === objectiveId) {
					baseScopes = structuredClone(entry.data.scopes) as RepositoryWorkEvidenceScope[];
					break;
				}
			} else {
				return { scopes: [invalidScope()], hasDeltas: false };
			}
			if (entry.parentId === null) break;
			fromId = entry.parentId;
		}
		if (deltas.length === 0) return { scopes: baseScopes, hasDeltas: false };
		for (let index = deltas.length - 1; index >= 0; index--) {
			const delta = deltas[index]!;
			const scopeIndex = baseScopes.findIndex((item) => item.repositoryRoot === delta.repositoryRoot);
			if (scopeIndex < 0) continue;
			const scope = baseScopes[scopeIndex]!;
			if (!scope.baseline) continue;
			const currentIds = scope.pendingObservationIds ?? [];
			const nextIds =
				delta.op === "open"
					? currentIds.includes(delta.observationId)
						? currentIds
						: [...currentIds, delta.observationId]
					: currentIds.filter((id) => id !== delta.observationId);
			baseScopes[scopeIndex] = withNormalizedPendingIds(scope, nextIds);
		}
		return { scopes: baseScopes, hasDeltas: true };
	};
	const read = (objectiveId: string): readonly RepositoryWorkEvidenceScope[] => readState(objectiveId).scopes;
	const readScope = (objectiveId: string, repositoryRoot: string) =>
		read(objectiveId).find((scope) => scope.repositoryRoot === repositoryRoot);
	const appendDelta = (
		objectiveId: string,
		op: "open" | "close",
		repositoryRoot: string,
		observationId: string,
	): void => {
		getManager().appendCustomEntry(WORK_EVIDENCE_CUSTOM_TYPE, {
			version: 2,
			objectiveId,
			op,
			repositoryRoot,
			observationId,
		} satisfies WorkEvidenceDeltaRecord);
	};
	const save = (
		objectiveId: string,
		scope: RepositoryWorkEvidenceScope,
		preloaded?: { readonly scopes: readonly RepositoryWorkEvidenceScope[]; readonly hasDeltas: boolean },
	) => {
		const state = preloaded ?? readState(objectiveId);
		const existing = state.scopes.find((item) => item.repositoryRoot === scope.repositoryRoot);
		if (!state.hasDeltas && isDeepStrictEqual(existing, scope)) return;
		const scopes = state.scopes.filter((item) => item.repositoryRoot !== scope.repositoryRoot);
		scopes.push(scope);
		getManager().appendCustomEntry(WORK_EVIDENCE_CUSTOM_TYPE, {
			version: 1,
			objectiveId,
			scopes,
		} satisfies WorkEvidenceRecord);
	};
	return {
		isCurrentBranchAnchor,
		async ensureBaseline(objectiveId, cwd, options = {}) {
			const branchAnchor = anchor();
			const repository = await discoverWorkRepositoryAsync(cwd, options);
			if (repository.diagnostic) {
				assertCurrent(branchAnchor);
				const existing = readScope(objectiveId, cwd);
				// A transient discovery failure cannot replace already-admitted mutation evidence.
				if (!existing?.observedMutation && !existing?.pendingObservationIds?.length)
					save(objectiveId, {
						...(existing ?? { repositoryRoot: cwd, changedPaths: [] }),
						diagnostic: repository.diagnostic,
					});
				throw new Error(`Repository outcome repository discovery is unavailable (${repository.diagnostic})`);
			}
			const repositoryRoot = repository.root;
			if (!repositoryRoot)
				return { repositoryRoot: cwd, created: false, baselineStatus: "unversioned", branchAnchor };
			const captureKey = `${objectiveId}\0${repositoryRoot}`;
			const pending = baselineCaptures.get(captureKey);
			if (pending) return pending.then((result) => ({ ...result, created: false }));
			const capture = (async (): Promise<BaselineResult> => {
				const existing = readScope(objectiveId, repositoryRoot);
				const assertFreshCaptureState = (): RepositoryWorkEvidenceScope | undefined => {
					assertCurrent(branchAnchor);
					const latest = readScope(objectiveId, repositoryRoot);
					if (!isDeepStrictEqual(latest, existing))
						throw new Error("Repository evidence changed during baseline capture");
					return latest;
				};
				if (existing?.baseline && !existing.diagnostic)
					return { repositoryRoot, created: false, baselineStatus: "captured", branchAnchor };
				if (existing?.baseline && existing.observedMutation && canRecoverSnapshotDiagnostic(existing.diagnostic)) {
					const recovered = await readWorkDiff(repositoryRoot, existing.baseline, undefined, options);
					assertCurrent(branchAnchor);
					const latest = readScope(objectiveId, repositoryRoot);
					if (
						!latest?.baseline ||
						latest.baseline.revision !== existing.baseline.revision ||
						latest.baseline.tree !== existing.baseline.tree
					)
						throw new Error("Repository baseline changed during evidence recovery");
					if (latest.diagnostic === undefined)
						return { repositoryRoot, created: false, baselineStatus: "captured", branchAnchor: anchor() };
					if (latest.diagnostic !== existing.diagnostic)
						throw new Error("Repository evidence changed during recovery");
					if (!recovered.diagnostic) {
						// The failed observation did not establish a complete path set. Recover the whole
						// outcome against the original baseline; delivery ownership remains a separate gate.
						const { diagnostic: _diagnostic, ...withoutDiagnostic } = latest;
						save(objectiveId, {
							...withoutDiagnostic,
							changedPaths: [],
							pathScope: "repository",
						});
						return { repositoryRoot, created: false, baselineStatus: "captured", branchAnchor: anchor() };
					}
					if (existing.pendingObservationIds?.length || latest.pendingObservationIds?.length)
						return { repositoryRoot, created: false, baselineStatus: "captured", branchAnchor };
				}
				if (existing?.pendingObservationIds?.length)
					throw new Error("Complete or recover pending repository observations before baseline capture");
				if (existing?.observedMutation)
					throw new Error("Recover the original repository baseline before further mutation");
				const saveDiagnostic = (diagnostic: string) => {
					const latest = assertFreshCaptureState();
					save(objectiveId, { ...(latest ?? { repositoryRoot, changedPaths: [] }), diagnostic });
				};
				let baseline: WorkBaseline;
				try {
					baseline = await captureWorkBaseline(repositoryRoot, options);
				} catch (error) {
					const diagnostic = workEvidenceDiagnostic(error);
					saveDiagnostic(diagnostic);
					throw new Error(`Repository baseline capture is unavailable (${diagnostic})`, { cause: error });
				}
				assertFreshCaptureState();
				try {
					await retainWorkBaseline(
						baseline,
						`${getManager().getSessionId()}\0${objectiveId}\0${repositoryRoot}`,
						options,
					);
				} catch (error) {
					const diagnostic = `repository_work_retain_failed:${workEvidenceDiagnostic(error)}`.slice(0, 512);
					saveDiagnostic(diagnostic);
					throw new Error(`Repository baseline retention is unavailable (${diagnostic})`, { cause: error });
				}
				assertFreshCaptureState();
				save(objectiveId, { repositoryRoot, baseline, changedPaths: [] });
				return { repositoryRoot, created: true, baselineStatus: "captured", branchAnchor: anchor() };
			})();
			baselineCaptures.set(captureKey, capture);
			try {
				return await capture;
			} finally {
				if (baselineCaptures.get(captureKey) === capture) baselineCaptures.delete(captureKey);
			}
		},
		async recordBaselineDiagnostic(objectiveId, repositoryRoot, diagnostic, branchAnchor) {
			assertCurrent(branchAnchor);
			const scope = readScope(objectiveId, repositoryRoot);
			if (!scope || scope.observedMutation || scope.pendingObservationIds?.length) return;
			save(objectiveId, { ...scope, diagnostic });
		},
		async openObservation(objectiveId, repositoryRoot, observationId, input) {
			assertCurrent(input.branchAnchor);
			const scope = readScope(objectiveId, repositoryRoot);
			if (!scope?.baseline) throw new Error("Repository observation has no retained baseline in its owning branch");
			// Once full-repo mutation evidence is durable on disk, crash recovery already diffs the entire
			// repository against baseline; track subsequent pending observations in memory to avoid journal bloat.
			if (scope.observedMutation && scope.pathScope === "repository" && !scope.diagnostic) {
				inMemoryObservations.set(memoryKey(objectiveId, repositoryRoot, observationId), {
					objectiveId,
					repositoryRoot,
					observationId,
					branchAnchor: input.branchAnchor,
				});
				return;
			}
			if (scope.pendingObservationIds?.includes(observationId)) return;
			appendDelta(objectiveId, "open", repositoryRoot, observationId);
		},
		async closeObservation(objectiveId, repositoryRoot, observationId, branchAnchor) {
			assertCurrent(branchAnchor);
			if (inMemoryObservations.delete(memoryKey(objectiveId, repositoryRoot, observationId))) return;
			const scope = readScope(objectiveId, repositoryRoot);
			if (!scope?.baseline) throw new Error("Repository observation has no retained baseline in its owning branch");
			if (!scope.pendingObservationIds?.includes(observationId)) return;
			appendDelta(objectiveId, "close", repositoryRoot, observationId);
		},
		async recordObservedChange(objectiveId, repositoryRoot, changedPaths, input) {
			assertCurrent(input.branchAnchor);
			if (input.observationId) {
				inMemoryObservations.delete(memoryKey(objectiveId, repositoryRoot, input.observationId));
			}
			const state = readState(objectiveId);
			const scope = state.scopes.find((item) => item.repositoryRoot === repositoryRoot);
			if (!scope?.baseline)
				throw new Error("Repository mutation evidence has no retained baseline in its owning branch");
			const nextPending = input.observationId
				? (scope.pendingObservationIds ?? []).filter((id) => id !== input.observationId)
				: (scope.pendingObservationIds ?? []);
			const { pendingObservationIds: _oldPending, ...scopeWithoutPending } = scope;
			const nextDiagnostic =
				scopeWithoutPending.diagnostic === "process_tree_untracked" ? "process_tree_untracked" : input.diagnostic;
			const nextScope = withNormalizedPendingIds(
				{
					...scopeWithoutPending,
					changedPaths: [...new Set([...scope.changedPaths, ...changedPaths])],
					...(input.pathScope ? { pathScope: input.pathScope } : {}),
					observedMutation: true,
					...(nextDiagnostic ? { diagnostic: nextDiagnostic } : {}),
				},
				nextPending,
			);
			const { pendingObservationIds: _nextPending, ...nextWithoutPending } = nextScope;
			if (
				input.observationId &&
				scope.pendingObservationIds?.includes(input.observationId) &&
				isDeepStrictEqual(scopeWithoutPending, nextWithoutPending)
			) {
				appendDelta(objectiveId, "close", repositoryRoot, input.observationId);
				return;
			}
			save(objectiveId, nextScope, state);
		},
		async recoverObservations(objectiveId, activeObservationIds, options = {}) {
			const branchAnchor = anchor();
			const active = new Set(activeObservationIds);
			for (const [key, obs] of inMemoryObservations) {
				if (
					obs.objectiveId === objectiveId &&
					(!active.has(obs.observationId) || !isCurrentBranchAnchor(obs.branchAnchor))
				) {
					inMemoryObservations.delete(key);
				}
			}
			for (const scope of read(objectiveId)) {
				const interrupted = scope.pendingObservationIds?.filter((id) => !active.has(id)) ?? [];
				const recoverableDiagnostic =
					!scope.pendingObservationIds?.length &&
					scope.observedMutation === true &&
					scope.diagnostic !== undefined &&
					canRecoverSnapshotDiagnostic(scope.diagnostic);
				if ((!interrupted.length && !recoverableDiagnostic) || !scope.baseline) continue;
				const outcome = await readWorkDiff(scope.repositoryRoot, scope.baseline, undefined, options);
				assertCurrent(branchAnchor);
				if (outcome.diagnostic) continue;
				const state = readState(objectiveId);
				const latest = state.scopes.find((item) => item.repositoryRoot === scope.repositoryRoot);
				if (
					!latest?.baseline ||
					latest.baseline.revision !== scope.baseline.revision ||
					latest.baseline.tree !== scope.baseline.tree
				)
					continue;
				const interruptedSet = new Set(interrupted);
				const recoverDiagnostic =
					latest.diagnostic === scope.diagnostic && canRecoverSnapshotDiagnostic(latest.diagnostic);
				const { diagnostic: _diagnostic, ...recovered } = latest;
				const remainingPending = latest.pendingObservationIds?.filter((id) => !interruptedSet.has(id)) ?? [];
				save(
					objectiveId,
					withNormalizedPendingIds(
						{
							...(recoverDiagnostic ? recovered : latest),
							...(latest.observedMutation || outcome.patch.length || outcome.untracked.length
								? { observedMutation: true, pathScope: "repository" }
								: {}),
						},
						remainingPending,
					),
					state,
				);
			}
		},
		getWorkEvidence(objectiveId) {
			const scopes = read(objectiveId);
			const memoryByRoot = new Map<string, string[]>();
			for (const [key, obs] of inMemoryObservations) {
				if (obs.objectiveId !== objectiveId) continue;
				if (!isCurrentBranchAnchor(obs.branchAnchor)) {
					inMemoryObservations.delete(key);
					continue;
				}
				const list = memoryByRoot.get(obs.repositoryRoot) ?? [];
				list.push(obs.observationId);
				memoryByRoot.set(obs.repositoryRoot, list);
			}
			return scopes.map((scope) => {
				const extra = memoryByRoot.get(scope.repositoryRoot);
				const merged = extra?.length
					? withNormalizedPendingIds(scope, [...new Set([...(scope.pendingObservationIds ?? []), ...extra])])
					: scope;
				return merged.pendingObservationIds?.length
					? {
							...merged,
							observedMutation: true,
							pathScope: "repository",
							diagnostic: merged.diagnostic ?? "repository_observation_terminal_missing",
						}
					: merged;
			});
		},
	};
}

/** Bounded completion evidence across every repository the objective actually mutated. */
export async function readGoalWorkDiff(
	scopes: readonly RepositoryWorkEvidenceScope[],
	options: WorkEvidenceOperationOptions = {},
): Promise<WorkDiff | undefined> {
	const changed = scopes.filter((scope) => scope.observedMutation);
	if (!changed.length) return undefined;
	const repositories = changed.map((scope) => ({
		root: scope.repositoryRoot,
		base: scope.baseline?.revision ?? "unknown",
	}));
	let patch = "";
	let omittedChars = 0;
	const files: string[] = [];
	const untracked: string[] = [];
	const statusFiles: string[] = [];
	const deletedFiles: string[] = [];
	const suppressions: AddedSuppression[] = [];
	const diagnostics: string[] = [];
	for (const scope of changed) {
		if (!scope.baseline || scope.diagnostic) {
			diagnostics.push(`${scope.repositoryRoot}: ${scope.diagnostic ?? "repository_work_baseline_unavailable"}`);
			continue;
		}
		const work = await readWorkDiff(
			scope.repositoryRoot,
			scope.baseline,
			scope.pathScope === "repository" ? undefined : scope.changedPaths,
			{ ...options, qualifyRepositoryPaths: true },
		);
		if (work.diagnostic) diagnostics.push(`${scope.repositoryRoot}: ${work.diagnostic}`);
		const section = work.patch.length ? `Repository ${JSON.stringify(scope.repositoryRoot)}\n${work.patch}` : "";
		if (Buffer.byteLength(patch) + Buffer.byteLength(section) > WORK_DIFF_CAPTURE_BYTES) {
			diagnostics.push(
				"Combined repository evidence exceeds the capture byte bound; partition the work without discarding evidence.",
			);
			continue;
		}
		patch += section;
		omittedChars += work.omittedChars;
		for (const path of work.files) {
			files.push(path);
		}
		for (const hit of work.suppressions ?? []) {
			suppressions.push(hit);
		}
		for (const path of work.untracked) {
			untracked.push(path);
		}
		for (const path of work.statusFiles ?? work.files) {
			statusFiles.push(path);
		}
		for (const path of work.deletedFiles ?? []) {
			deletedFiles.push(path);
		}
	}
	if (
		files.length > WORK_DIFF_FILES_LIMIT ||
		suppressions.length > WORK_DIFF_SUPPRESSION_LIMIT ||
		untracked.length > WORK_DIFF_UNTRACKED_LIMIT
	)
		diagnostics.push("Combined repository evidence exceeds the file or suppression count bound.");
	return {
		base: repositories.length === 1 ? repositories[0]!.base : "multiple repositories",
		patch,
		files,
		omittedChars,
		untracked,
		statusFiles,
		deletedFiles,
		suppressions,
		repositories,
		...(diagnostics.length ? { diagnostic: diagnostics.join("\n").slice(0, 2048) } : {}),
	};
}
