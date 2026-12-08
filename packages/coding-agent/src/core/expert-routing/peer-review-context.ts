import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import { isPathWithinScope, safeRealpathSync } from "../autonomy/path-scope.ts";
import type { GoalState } from "../goals/goal-state.ts";
import { captureRepoDeliveryFingerprint } from "../objective-execution/repo-delivery-fingerprint.ts";
import { discoverWorkRepositoryAsync } from "../system-one/work-diff.ts";
import { TASK_DIRECTORY_STATE_CUSTOM_TYPE } from "../tasks/session-task-directory-store.ts";
import { restoreTaskDirectoryState } from "../tasks/task-directory-state.ts";
import { type PeerReviewScope, peerReviewDigest } from "./peer-review-journal.ts";

interface ContextOwner {
	getSessionManager(): SessionManager;
	getGoal(): GoalState | undefined;
	getCwd(): string;
	isCurrent(): boolean;
	isSystemOneEnabled(): boolean;
}

function locateCandidateRoot(targetPath: string): { kind: "repository" | "outcome"; root: string } {
	let current = targetPath;
	try {
		if (existsSync(current) && !statSync(current).isDirectory()) current = dirname(current);
	} catch {
		current = dirname(current);
	}
	let probe = current;
	while (!(existsSync(`${probe}/.git`) && (statSync(`${probe}/.git`).isFile() || existsSync(`${probe}/.git/HEAD`)))) {
		const parent = dirname(probe);
		if (parent === probe) return { kind: "outcome", root: current };
		probe = parent;
	}
	return { kind: "repository", root: probe };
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

const OS_SYSTEM_ROOTS = new Set([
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
	"/tmp",
	"/usr",
	"/var",
	"/private/etc",
	"/private/tmp",
	"/private/var",
]);

function safeRealpath(targetPath: string): string {
	try {
		return safeRealpathSync(targetPath);
	} catch {
		return resolve(targetPath);
	}
}

function resolveCandidatePath(baseCwd: string, rawPath: string): string {
	if (rawPath === "~") return homedir();
	if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) return resolve(homedir(), rawPath.slice(2));
	return resolve(baseCwd, rawPath);
}

function isSameOrWithinScope(targetPath: string, scopeRoot: string): boolean {
	return (
		isPathWithinScope(targetPath, scopeRoot) || isPathWithinScope(safeRealpath(targetPath), safeRealpath(scopeRoot))
	);
}

function isWithinSessionScope(
	candidate: { kind: "repository" | "outcome"; root: string },
	sessionCandidate: { kind: "repository" | "outcome"; root: string } | undefined,
): boolean {
	if (!sessionCandidate) return false;
	if (sessionCandidate.kind === "outcome" && candidate.kind === "repository") return false;
	return isSameOrWithinScope(candidate.root, sessionCandidate.root);
}

function isFilesystemRoot(targetPath: string): boolean {
	const resolved = resolve(targetPath);
	return dirname(resolved) === resolved;
}

function isDisallowedCandidateRoot(candidate: { kind: "repository" | "outcome"; root: string }): boolean {
	const resolved = resolve(candidate.root);
	const real = safeRealpath(resolved);
	if (isFilesystemRoot(resolved) || isFilesystemRoot(real)) return true;
	if (candidate.kind === "repository") return false;
	for (const candidatePath of [resolved, real]) {
		if (OS_SYSTEM_ROOTS.has(candidatePath)) return true;
		for (const sysRoot of OS_SYSTEM_ROOTS) {
			if (sysRoot !== "/tmp" && sysRoot !== "/private/tmp" && sysRoot !== "/var" && sysRoot !== "/private/var") {
				if (isPathWithinScope(candidatePath, sysRoot)) return true;
			}
		}
	}
	return false;
}

/**
 * Resolves the target candidate repository/directory for a peer review from explicit `cwd`/`scope`,
 * `newlyModifiedFiles`, or file paths cited in `evidence`. Returns `undefined` when the review
 * belongs to the session's own repository/directory.
 */
export function resolvePeerReviewOperationCwd(
	request: {
		cwd?: string;
		scope?: string;
		newlyModifiedFiles?: readonly string[];
		evidence: string;
	},
	sessionCwd?: string,
): string | undefined {
	const baseCwd = sessionCwd ?? process.cwd();
	const sessionCandidate = sessionCwd ? locateCandidateRoot(resolve(sessionCwd)) : undefined;
	const hasModifiedFileInSession =
		sessionCandidate !== undefined &&
		(request.newlyModifiedFiles ?? []).some((raw) => {
			const file = cleanExtractedPath(raw);
			if (!file) return false;
			return isWithinSessionScope(locateCandidateRoot(resolveCandidatePath(baseCwd, file)), sessionCandidate);
		});
	const explicit = request.cwd?.trim() || request.scope?.trim();
	if (explicit && !hasModifiedFileInSession) {
		const candidate = locateCandidateRoot(resolveCandidatePath(baseCwd, explicit));
		if (isWithinSessionScope(candidate, sessionCandidate)) return undefined;
		if (!isDisallowedCandidateRoot(candidate)) return candidate.root;
	}
	const counts = new Map<string, number>();
	const recordPath = (rawPath: string, weight: number, fromEvidence: boolean) => {
		if (!rawPath) return;
		const resolved = resolveCandidatePath(baseCwd, rawPath);
		if (fromEvidence && !existsSync(resolved) && !existsSync(dirname(resolved))) {
			const probe = locateCandidateRoot(resolved);
			if (probe.kind !== "repository") return;
		}
		const candidate = locateCandidateRoot(resolved);
		if (isWithinSessionScope(candidate, sessionCandidate)) {
			counts.set(sessionCandidate!.root, (counts.get(sessionCandidate!.root) ?? 0) + weight);
			return;
		}
		if (fromEvidence && candidate.kind !== "repository") return;
		if (!sessionCwd && candidate.kind !== "repository") return;
		if (isDisallowedCandidateRoot(candidate)) return;
		counts.set(candidate.root, (counts.get(candidate.root) ?? 0) + weight);
	};
	for (const file of request.newlyModifiedFiles ?? []) recordPath(cleanExtractedPath(file), 4, false);
	for (const file of extractEvidencePaths(request.evidence)) recordPath(file, 1, true);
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
		if (getRegisteredRoots().some((root) => isSameOrWithinScope(scope, root))) scopes.push(scope);
	}
	return [...new Set(scopes)];
}

function comparableText(text: string): string {
	return text
		.split(/\r?\n/)
		.map((line) => line.replace(/^\s*\d+[:|]\s?/, ""))
		.join(" ")
		.replace(/^(?:artifact|evidence|objective|quote)\s*:\s*/i, "")
		.replace(/[`"']/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

function quoteMatchesHaystack(rawQuote: string, haystack: readonly string[]): boolean {
	const quote = comparableText(rawQuote);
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
export function groundPeerFindings<
	TReport extends {
		verdict: string;
		findings: { summary: string; evidence: string; requiredCheck: string }[];
		limitations: string[];
	},
>(
	report: TReport,
	snapshot: readonly string[],
): { report: TReport; dropped: { summary: string; quotedEvidence: string }[] } {
	const haystack = snapshot.map(comparableText);
	const kept: TReport["findings"] = [];
	const dropped: { summary: string; quotedEvidence: string }[] = [];
	for (const finding of report.findings) {
		if (quoteMatchesHaystack(finding.evidence, haystack)) kept.push(finding);
		else dropped.push({ summary: finding.summary, quotedEvidence: finding.evidence.slice(0, 200) });
	}
	if (dropped.length === 0) return { report, dropped };
	const disclosure = dropped.map((entry) =>
		`Not verified, quote absent from the supplied snapshot: ${entry.summary}`.slice(0, 1000),
	);
	const limitations = [...disclosure, ...report.limitations];
	return {
		report:
			kept.length > 0
				? { ...report, findings: kept, limitations }
				: { ...report, verdict: "insufficient_evidence", findings: [], limitations },
		dropped,
	};
}

/** Exact root, branch, objective and repository lifetime, independent of any evaluator. */
export async function capturePeerReviewContext(
	owner: ContextOwner,
	signal?: AbortSignal,
	options?: { skipDeliveryFingerprint?: boolean; operationCwd?: string },
) {
	const manager = owner.getSessionManager();
	const assertBranch = manager.captureBranchContext();
	const cwd = owner.getCwd();
	const targetCwd = options?.operationCwd ? resolve(cwd, options.operationCwd) : cwd;
	const semanticEnabled = owner.isSystemOneEnabled();
	const objectiveOf = () => {
		const goal = owner.getGoal();
		return goal
			? {
					goalId: goal.goalId,
					objective: goal.userGoal,
					requirements: goal.requirements.map(
						({ status: _status, evidenceIds: _evidence, ...definition }) => definition,
					),
				}
			: undefined;
	};
	const objective = objectiveOf();
	const outcomeEvidence = owner.getGoal()?.evidence ?? [];
	const outcomeDigest = peerReviewDigest(outcomeEvidence);
	const contractDigest = peerReviewDigest(objective ?? null);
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
		if (peerReviewDigest(objectiveOf() ?? null) !== contractDigest)
			throw new Error("Root objective changed; review is stale.");
	};
	assertOwner();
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
	assertOwner();
	const scope: PeerReviewScope = {
		sessionId: manager.getSessionId(),
		...(objective ? { objectiveId: objective.goalId } : {}),
		contractDigest,
		semanticEnabled,
		candidateId: fingerprint ? fingerprint.digest : `snapshot:${peerReviewDigest([targetCwd, outcomeEvidence])}`,
		candidateKind: fingerprint ? "repository" : "snapshot",
		...(fingerprint?.head ? { sourceRevision: fingerprint.head } : {}),
	};
	return {
		scope,
		objective: { ...objective, evidence: outcomeEvidence },
		assertCurrent: async () => {
			assertOwner();
			const current = await capture();
			assertOwner();
			if (fingerprint ? current?.digest !== fingerprint.digest : current !== undefined)
				throw new Error("Root review candidate changed; review is stale.");
			if (!fingerprint && peerReviewDigest(owner.getGoal()?.evidence ?? []) !== outcomeDigest)
				throw new Error("Root outcome evidence changed; review is stale.");
		},
	};
}
