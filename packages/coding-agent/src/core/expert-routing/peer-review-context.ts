import { existsSync, lstatSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, relative, resolve } from "node:path";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import { sha256Json } from "../../kernel/utils/sha256.ts";
import {
	canonicalPathScopeIdentity,
	isPathWithinScope,
	matchesReviewScope,
	resolveReviewPath,
	safeRealpathSync,
} from "../autonomy/path-scope.ts";
import { type GoalState, isGoalExecutionActive } from "../goals/goal-state.ts";
import { captureRepoDeliveryFingerprint } from "../objective-execution/repo-delivery-fingerprint.ts";
import { type CredentialExposureBoundary, isProtectedCredentialPath } from "../secrets/credential-exposure-guard.ts";
import { findCandidateRepository } from "../system-one/candidate-snapshot.ts";
import { discoverWorkRepositoryAsync } from "../system-one/work-diff.ts";
import { TASK_DIRECTORY_STATE_CUSTOM_TYPE } from "../tasks/session-task-directory-store.ts";
import { restoreTaskDirectoryState } from "../tasks/task-directory-state.ts";
import { resolveToCwd } from "../tools/path-utils.ts";
import { type ConsultationExcerpt, captureConsultation } from "./peer-consultation.ts";
import type { PeerConsultation, PeerReport, PeerResponse } from "./peer-review-contract.ts";
import { PeerReviewJournal, type PeerReviewScope } from "./peer-review-journal.ts";
import type { PeerVerification } from "./peer-review-verification.ts";
import { PeerSessionStore } from "./peer-session-store.ts";

export interface PeerContextOptions {
	skipDeliveryFingerprint?: boolean;
	operationCwd?: string;
	consultation?: PeerConsultation;
}

export interface PeerContextCapture {
	scope: PeerReviewScope;
	operationCwd?: string;
	objective: unknown;
	consultation?: ConsultationExcerpt;
	guard?(): void;
	assertCurrent(): Promise<void>;
}

export interface PeerRuntime {
	isRoot(): boolean;
	isSystemOneEnabled(): boolean;
	getVerification(): PeerVerification | undefined;
	getOrdinaryOpeningEntryId?(): string | undefined;
	getCwd?(): string;
	journal: PeerReviewJournal;
	sessions: PeerSessionStore;
	hasBranchEntry(entryId: string): boolean;
	captureContext(signal?: AbortSignal, options?: PeerContextOptions): Promise<PeerContextCapture>;
}

interface ContextOwner {
	getSessionManager(): SessionManager;
	getGoal(): GoalState | undefined;
	getCwd(): string;
	isCurrent(): boolean;
	isSystemOneEnabled(): boolean;
	getOrdinaryOpeningEntryId?(): string | undefined;
	credentialBoundary?: CredentialExposureBoundary;
}

/** Bind transcript, reviewer and receipts to the same live root for every call. */
export function createPeerReviewRuntime(
	owner: ContextOwner & Pick<PeerRuntime, "getVerification"> & { credentialBoundary: CredentialExposureBoundary },
): PeerRuntime {
	return {
		hasBranchEntry: (entryId) => owner.getSessionManager().isEntryOnDurableBranch(entryId),
		sessions: new PeerSessionStore(owner.getSessionManager),
		journal: new PeerReviewJournal(owner.getSessionManager),
		isRoot: owner.isCurrent,
		isSystemOneEnabled: owner.isSystemOneEnabled,
		getVerification: owner.getVerification,
		getOrdinaryOpeningEntryId: owner.getOrdinaryOpeningEntryId,
		getCwd: owner.getCwd,
		captureContext: (signal, options) => capturePeerReviewContext(owner, signal, options),
	};
}

function locateCandidateRoot(
	targetPath: string,
	subject: "reference" | "change" = "reference",
): { kind: "repository" | "outcome"; root: string } {
	let current = targetPath;
	try {
		// A changed symlink belongs to its containing checkout. A cwd may itself be a link to a directory.
		const entry = (subject === "change" ? lstatSync : statSync)(current, { throwIfNoEntry: false });
		if (entry && !entry.isDirectory()) current = dirname(current);
	} catch {
		current = dirname(current);
	}
	const root = findCandidateRepository(current);
	return root ? { kind: "repository", root } : { kind: "outcome", root: current };
}

function cleanExtractedPath(raw: string): string {
	let cleaned = raw.trim().replace(/^[`"'([<]+|[`"')\],;>]+$/gu, "");
	cleaned = cleaned.replace(/#L\d+(?:-L?\d+)?$/iu, "").replace(/:\d+(?::\d+)?$/u, "");
	return cleaned.startsWith("file:") ? cleaned.slice("file:".length) : cleaned;
}

function extractEvidencePaths(evidence: string): string[] {
	const results: string[] = [];
	const seen = new Set<string>();
	const add = (candidate: string) => {
		const cleaned = cleanExtractedPath(candidate);
		if (!cleaned || /^https?:\/\//iu.test(cleaned) || seen.has(cleaned)) return;
		seen.add(cleaned);
		results.push(cleaned);
	};
	for (const match of evidence.matchAll(/\bfile:([^\s"'`<>()[\],;]+)/gu)) add(match[1]!);
	for (const match of evidence.matchAll(/(?:^|[\s"'`([<,=:])((?:\.\.[\\/])+[^\s"'`<>()[\],;:]+)/gu)) add(match[1]!);
	for (const match of evidence.matchAll(/(?:^|[\s"'`([<,=:])([A-Za-z]:[\\/][^\s"'`<>()[\],;:]+)/gu)) add(match[1]!);
	for (const match of evidence.matchAll(/(?:^|[\s"'`([<,=:])(\/(?:[^\s"'`<>()[\],;:/]+\/)+[^\s"'`<>()[\],;:]+)/gu)) {
		const index = match.index ?? 0;
		const prefix = evidence.slice(Math.max(0, index - 8), index + 2);
		if (/https?:\/$/iu.test(prefix)) continue;
		add(match[1]!);
	}
	return results;
}

// Resolve native roots once. A drive-relative Unix spelling on Windows would otherwise
// depend on the worktree drive even when the session lives on another drive.
const SYSTEM_TREES = new Set(
	(process.platform === "win32"
		? [
				process.env.SystemRoot || "C:\\Windows",
				process.env.ProgramFiles,
				process.env["ProgramFiles(x86)"],
				process.env.ProgramW6432,
			]
		: [
				"/bin",
				"/boot",
				"/dev",
				"/etc",
				"/lib",
				"/lib64",
				"/opt",
				"/proc",
				"/root",
				"/run",
				"/sbin",
				"/srv",
				"/sys",
				"/usr",
				"/private/etc",
			]
	)
		.filter((path): path is string => !!path)
		.map(canonicalPathScopeIdentity),
);
// Projects beneath these directories are valid. The directory itself is too broad.
const SHARED_ROOTS = new Set(
	(process.platform === "win32"
		? [tmpdir(), process.env.ProgramData || "C:\\ProgramData"]
		: ["/tmp", "/var", "/private/tmp", "/private/var"]
	).map(canonicalPathScopeIdentity),
);

function safeRealpath(targetPath: string): string {
	try {
		return safeRealpathSync(targetPath);
	} catch {
		return resolve(targetPath);
	}
}

function isWithinSessionScope(
	candidate: { kind: "repository" | "outcome"; root: string },
	sessionCandidate: { kind: "repository" | "outcome"; root: string } | undefined,
): boolean {
	if (!sessionCandidate) return false;
	if (sessionCandidate.kind === "outcome" && candidate.kind === "repository") return false;
	return matchesReviewScope(candidate.root, sessionCandidate.root, safeRealpath);
}

function disallowedReviewPath(path: string, kind: "repository" | "outcome"): boolean {
	let parent = dirname(path);
	if (parent === path) return true;
	if (kind === "repository") return false;
	if (SHARED_ROOTS.has(path)) return true;
	while (parent !== path) {
		if (SYSTEM_TREES.has(path)) return true;
		path = parent;
		parent = dirname(path);
	}
	return false;
}

function isDisallowedCandidateRoot({ root, kind }: { kind: "repository" | "outcome"; root: string }): boolean {
	const resolved = canonicalPathScopeIdentity(resolve(root));
	if (disallowedReviewPath(resolved, kind)) return true;
	const real = canonicalPathScopeIdentity(safeRealpath(root));
	return real !== resolved && disallowedReviewPath(real, kind);
}

/**
 * Resolves the target candidate repository/directory for a peer review from explicit `cwd`/`scope`,
 * `newlyModifiedFiles`, or file paths cited in `evidence`. Returns `undefined` when the review
 * belongs to the session's own repository/directory. A single reviewer history belongs to one checkout.
 */
export function resolvePeerReviewOperationCwd(
	request: {
		stage?: "plan" | "delivery";
		cwd?: string;
		scope?: string;
		newlyModifiedFiles?: readonly string[];
		evidence: string;
	},
	sessionCwd?: string,
): string | undefined {
	const baseCwd = sessionCwd ?? process.cwd();
	const sessionCandidate = sessionCwd ? locateCandidateRoot(resolve(sessionCwd)) : undefined;
	const explicit = request.cwd?.trim() || request.scope?.trim();
	const explicitPath = explicit ? resolveReviewPath(baseCwd, explicit) : undefined;
	const explicitDirectory =
		explicitPath &&
		statSync(explicitPath, { throwIfNoEntry: false })?.isDirectory() &&
		locateCandidateRoot(explicitPath).kind === "repository"
			? explicitPath
			: undefined;
	const modified = (request.newlyModifiedFiles ?? [])
		.map(cleanExtractedPath)
		.filter(Boolean)
		.map((file) => {
			const sessionPath = resolveReviewPath(baseCwd, file);
			const sessionRoot = locateCandidateRoot(sessionPath, "change");
			if (!explicitDirectory) return sessionRoot;
			const declaredPath = resolveReviewPath(explicitDirectory, file);
			if (
				!isPathWithinScope(declaredPath, explicitDirectory) ||
				canonicalPathScopeIdentity(safeRealpath(declaredPath)) ===
					canonicalPathScopeIdentity(safeRealpath(sessionPath))
			)
				return sessionRoot;
			const declaredRoot = locateCandidateRoot(declaredPath, "change");
			const declaredEntry = lstatSync(declaredPath, { throwIfNoEntry: false });
			if (
				declaredRoot.kind !== "repository" ||
				(!declaredEntry && !statSync(dirname(declaredPath), { throwIfNoEntry: false })?.isDirectory())
			)
				return sessionRoot;
			const sessionEntry = lstatSync(sessionPath, { throwIfNoEntry: false });
			if (sessionEntry && declaredEntry)
				throw new Error(
					"Changed path is ambiguous between the session and review cwd. Use absolute newlyModifiedFiles.",
				);
			// A deleted path with no concrete entry under either base retains the documented session checkout.
			return sessionEntry || (!declaredEntry && sessionRoot.kind === "repository") ? sessionRoot : declaredRoot;
		});
	// Keep mixed-project material out of persistent review history, including advisory plans.
	if (request.stage && modified.length) {
		const roots = new Set(
			modified.filter((item) => item.kind === "repository").map((item) => canonicalPathScopeIdentity(item.root)),
		);
		if (roots.size > 1 || (roots.size && modified.some((item) => item.kind !== "repository"))) {
			throw new Error(
				"Split evidence and newlyModifiedFiles into one review per checkout. Review files outside checkouts separately.",
			);
		}
		if (roots.size === 1) {
			const candidate = modified[0]!;
			if (isDisallowedCandidateRoot(candidate))
				throw new Error("A filesystem root cannot be the reviewed checkout.");
			return sessionCandidate?.kind === "repository" && roots.has(canonicalPathScopeIdentity(sessionCandidate.root))
				? undefined
				: candidate.root;
		}
	}
	const hasModifiedFileInSession = modified.some((candidate) => isWithinSessionScope(candidate, sessionCandidate));
	if (explicit && !hasModifiedFileInSession) {
		const candidate = locateCandidateRoot(resolveReviewPath(baseCwd, explicit));
		if (isWithinSessionScope(candidate, sessionCandidate)) return undefined;
		if (!isDisallowedCandidateRoot(candidate)) return candidate.root;
	}
	const counts = new Map<string, number>();
	const recordPath = (candidate: ReturnType<typeof locateCandidateRoot>, weight: number, fromEvidence: boolean) => {
		if (isWithinSessionScope(candidate, sessionCandidate)) {
			counts.set(sessionCandidate!.root, (counts.get(sessionCandidate!.root) ?? 0) + weight);
			return;
		}
		if ((fromEvidence || !sessionCwd) && candidate.kind !== "repository") return;
		if (isDisallowedCandidateRoot(candidate)) return;
		counts.set(candidate.root, (counts.get(candidate.root) ?? 0) + weight);
	};
	for (const candidate of modified) recordPath(candidate, 4, false);
	for (const file of extractEvidencePaths(request.evidence)) {
		const resolved = resolveReviewPath(baseCwd, file);
		const candidate = locateCandidateRoot(resolved);
		if (candidate.kind === "repository" || existsSync(resolved) || existsSync(dirname(resolved)))
			recordPath(candidate, 1, true);
	}
	let bestRoot: string | undefined;
	let bestScore = 0;
	for (const [root, score] of counts) {
		if (score > bestScore) {
			bestRoot = root;
			bestScore = score;
		}
	}
	if (sessionCandidate && bestScore > 0 && counts.get(sessionCandidate.root) === bestScore) return undefined;
	return bestRoot;
}

/** Filters active obligation scopes so evidence materialization only widens to valid non-root repo or registered scopes. */
export function filterAdditionalVerificationScopes(
	source:
		| readonly { candidateKind: "repository" | "outcome"; scope: string }[]
		| { status(): { obligations: readonly { candidateKind: "repository" | "outcome"; scope: string }[] } }
		| undefined,
	sessionManager?: Pick<SessionManager, "getSessionId" | "getLatestCustomEntryOnBranch">,
): string[] {
	const obligations = !source ? [] : "status" in source ? source.status().obligations : source;
	let registeredRoots: string[] | undefined;
	const getRegisteredRoots = (): string[] => {
		if (registeredRoots !== undefined) return registeredRoots;
		registeredRoots = [];
		if (!sessionManager) return registeredRoots;
		try {
			const entry = sessionManager.getLatestCustomEntryOnBranch(TASK_DIRECTORY_STATE_CUSTOM_TYPE);
			if (entry) {
				const state = restoreTaskDirectoryState(entry.data);
				registeredRoots = state.workspaces
					.map((workspace) => workspace.root)
					.filter((root) => !isDisallowedCandidateRoot({ kind: "outcome", root }));
			}
		} catch {
			registeredRoots = [];
		}
		return registeredRoots;
	};
	const scopes: string[] = [];
	for (const obligation of obligations) {
		const scope = obligation.scope.trim();
		if (!scope || isDisallowedCandidateRoot({ kind: obligation.candidateKind, root: scope })) continue;
		if (obligation.candidateKind === "repository") {
			scopes.push(scope);
			continue;
		}
		if (getRegisteredRoots().some((root) => matchesReviewScope(scope, root, safeRealpath))) scopes.push(scope);
	}
	return [...new Set(scopes)];
}

/** Preserve the original disposition when recovering an interrupted, pre-verbatim paid exchange. */
function legacyComparableText(text: string): string {
	return text
		.split(/\r?\n/)
		.map((line) => line.replace(/^\s*\d+[:|]\s?/, ""))
		.join(" ")
		.replace(/^(?:artifact|evidence|objective|quote)\s*:\s*/i, "")
		.replace(/[`"']/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

function legacyQuoteMatches(rawQuote: string, haystack: readonly string[]): boolean {
	const quote = legacyComparableText(rawQuote);
	if (quote.length === 0) return false;
	if (haystack.some((text) => text.includes(quote))) return true;
	const segments = quote
		.split(/\s*(?:\.\.\.|…)\s*/)
		.map((segment) => segment.trim())
		.filter((segment) => segment.length >= 10);
	return segments.length > 0 && segments.every((segment) => haystack.some((text) => text.includes(segment)));
}

/**
 * Keeps the findings whose quoted evidence is in the supplied snapshot. A quote the snapshot lacks is not an obligation: it is
 * dropped and disclosed in the limitations, so one ungrounded quote does not discard a paid review's grounded findings. A review
 * whose findings all drop becomes insufficient evidence, never a clean one.
 */
export function groundPeerFindings(
	report: PeerResponse,
	snapshot: { artifact: string; evidence: string; legacyObjectives?: readonly string[] },
): { report: PeerReport; dropped: { summary: string; quotedEvidence: string }[] } {
	const legacy = snapshot.legacyObjectives?.concat(snapshot.artifact, snapshot.evidence).map(legacyComparableText);
	const kept: PeerReport["findings"] = [];
	const dropped: { summary: string; quotedEvidence: string }[] = [];
	for (const finding of report.findings) {
		const quotes = Array.isArray(finding.evidence) ? finding.evidence : [finding.evidence];
		// Check each literal before joining. Punctuation, short tokens and spread syntax are part of the evidence.
		const grounded = quotes.every((quote) =>
			legacy
				? legacyQuoteMatches(quote, legacy)
				: quote.trim() && (snapshot.artifact.includes(quote) || snapshot.evidence.includes(quote)),
		);
		const evidence = quotes.join(" … ");
		if (grounded) kept.push({ ...finding, evidence });
		else dropped.push({ summary: finding.summary, quotedEvidence: evidence.slice(0, 200) });
	}
	const disclosure = dropped.map((entry) =>
		`Not verified, quote absent from the supplied snapshot: ${entry.summary}`.slice(0, 1000),
	);
	const limitations = [...disclosure, ...report.limitations];
	return {
		report: {
			...report,
			verdict: dropped.length && !kept.length ? "insufficient_evidence" : report.verdict,
			findings: kept,
			limitations,
		},
		dropped,
	};
}

/** A filename is only a scope hint. Exclude aliases outside the checkout, protected files and nested projects. */
function consultationFileLabel(cwd: string, repository: string | undefined, boundary: CredentialExposureBoundary) {
	const admitted = (path: string) =>
		!!repository && isPathWithinScope(path, repository) && !isProtectedCredentialPath(path, cwd, boundary);
	return (path: string): string | undefined => {
		if (!repository || !path || path.length > 1_000) return;
		try {
			const target = resolveToCwd(path, cwd);
			if (!admitted(target)) return;
			const physical = safeRealpathSync(target);
			if (physical !== target && !admitted(physical)) return;
			const label = relative(repository, physical);
			if (!label || label.split(/[\\/]/).some((part) => part.startsWith("."))) return;
			if (findCandidateRepository(dirname(physical)) === repository) return label;
		} catch {
			// Uncertain path, credential or checkout ownership excludes the name.
		}
	};
}

/** Exact root, branch, objective and repository lifetime, independent of any evaluator. */
export async function capturePeerReviewContext(
	owner: ContextOwner,
	signal?: AbortSignal,
	options?: PeerContextOptions,
): Promise<PeerContextCapture> {
	const manager = owner.getSessionManager();
	const assertBranch = manager.captureBranchContext();
	const cwd = owner.getCwd();
	const targetCwd = options?.operationCwd ? resolve(cwd, options.operationCwd) : cwd;
	const semanticEnabled = owner.isSystemOneEnabled();
	const openingId = options?.consultation && owner.getOrdinaryOpeningEntryId?.();
	const project = options?.consultation && locateCandidateRoot(safeRealpathSync(cwd));
	const goal = owner.getGoal();
	const goalStatus = goal?.status;
	const objectiveOf = (state: GoalState | undefined) => {
		return state
			? {
					goalId: state.goalId,
					objective: state.userGoal,
					requirements: state.requirements.map(
						({ status: _status, evidenceIds: _evidence, ...definition }) => definition,
					),
				}
			: undefined;
	};
	const objective = objectiveOf(goal);
	const outcomeEvidence = goal?.evidence ?? [];
	const outcomeDigest = sha256Json(outcomeEvidence);
	const contractDigest = sha256Json(objective ?? null);
	const assertOwner = () => {
		signal?.throwIfAborted();
		if (
			!owner.isCurrent() ||
			owner.getSessionManager() !== manager ||
			owner.getCwd() !== cwd ||
			owner.isSystemOneEnabled() !== semanticEnabled
		)
			throw new Error("Root advisor ownership or mode changed; review is stale.");
		assertBranch();
		const currentGoal = owner.getGoal();
		if (sha256Json(objectiveOf(currentGoal) ?? null) !== contractDigest)
			throw new Error("Root objective changed; review is stale.");
		if (project && (owner.getOrdinaryOpeningEntryId?.() !== openingId || currentGoal?.status !== goalStatus))
			throw new Error("The active peer request changed.");
	};
	assertOwner();
	let consultation: Awaited<ReturnType<typeof captureConsultation>> | undefined;
	if (options?.consultation && project) {
		if (
			!owner.credentialBoundary ||
			options.operationCwd ||
			!options.skipDeliveryFingerprint ||
			isDisallowedCandidateRoot(project)
		)
			throw new Error("Cannot safely capture this project. Use peer review with selected evidence.");
		consultation = await captureConsultation(
			{
				manager,
				boundary: owner.credentialBoundary,
				fileLabel: consultationFileLabel(
					cwd,
					project.kind === "repository" ? project.root : undefined,
					owner.credentialBoundary,
				),
				openingId,
				goal: goal && isGoalExecutionActive(goal.status) ? goal : undefined,
			},
			options.consultation,
			signal,
		);
	}
	const guard = () => {
		assertOwner();
		if (consultation && project) {
			const current = locateCandidateRoot(safeRealpathSync(cwd));
			if (current.kind !== project.kind || current.root !== project.root)
				throw new Error("The current peer checkout changed.");
			consultation.guard();
		}
	};
	const capture = async () => {
		if (options?.skipDeliveryFingerprint) return undefined;
		const discovery = await discoverWorkRepositoryAsync(targetCwd, { signal });
		if (discovery.diagnostic) throw new Error(`Advisor repository discovery failed: ${discovery.diagnostic}`);
		if (!discovery.root) return undefined;
		const value = await captureRepoDeliveryFingerprint(discovery.root, undefined, { signal });
		if (!value.ok) throw new Error(`Advisor candidate capture failed: ${value.reason}`);
		return value;
	};
	const fingerprint = await capture();
	guard();
	const scope: PeerReviewScope = {
		sessionId: manager.getSessionId(),
		...(objective ? { objectiveId: objective.goalId } : {}),
		contractDigest,
		semanticEnabled,
		candidateId: fingerprint
			? fingerprint.digest
			: `snapshot:${sha256Json([targetCwd, outcomeEvidence, ...(consultation ? [consultation.sourceId] : [])])}`,
		candidateKind: fingerprint ? "repository" : "snapshot",
		...(fingerprint?.head ? { sourceRevision: fingerprint.head } : {}),
	};
	return {
		scope,
		operationCwd:
			project?.root ??
			fingerprint?.repositoryRoot ??
			(options?.skipDeliveryFingerprint ? locateCandidateRoot(targetCwd).root : targetCwd),
		objective: consultation ? undefined : { ...objective, evidence: outcomeEvidence },
		...(consultation && { consultation: consultation.excerpt, guard }),
		assertCurrent: async () => {
			guard();
			const current = await capture();
			guard();
			if (fingerprint ? current?.digest !== fingerprint.digest : current !== undefined)
				throw new Error("Root review candidate changed; review is stale.");
			if (!fingerprint && sha256Json(owner.getGoal()?.evidence ?? []) !== outcomeDigest)
				throw new Error("Root outcome evidence changed; review is stale.");
		},
	};
}
