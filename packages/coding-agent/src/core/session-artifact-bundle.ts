import { spawnSync } from "node:child_process";
import { lstat, rm, unlink } from "node:fs/promises";
import { readSessionHeaderResult } from "../kernel/session/session-manager.ts";
import { accountingProjectionPath } from "./cost/accounting-evidence.ts";
import { accountingFragmentPath } from "./cost/accounting-fragments.ts";
import { sessionJournalPaths } from "./cost/semantic-usage-journal.ts";
import { canDeleteReservedWorkerBundle } from "./delegation/worker-bundle-deletion.ts";
import { reserveSessionBundleDeletion, settleSessionBundleDeletion } from "./orchestration/session-bundle-lifecycle.ts";
import { type OrchestrationHome, orchestrationSessionDir } from "./storage/agent-paths.ts";
import { SESSION_LEDGER_SUFFIX, sessionLedgerPath } from "./storage/session-ledger.ts";
import { atomicFileFamily, ignoreMissing, isMissingFileError } from "./util/atomic-file.ts";

export type SessionArtifactDeletionMethod = "trash" | "unlink" | "preserved";

export interface SessionArtifactPathDeletion {
	ok: boolean;
	method: SessionArtifactDeletionMethod;
	error?: string;
}

type SessionArtifactBundlePart =
	| SessionArtifactPathDeletion
	| { ok: true; method: "absent" }
	| { ok: false; method: "preserved" };

export interface ForegroundSessionBundleDeletion {
	foreground: SessionArtifactPathDeletion;
	/** The session's usage-journal sidecars: they record spend into this file and cannot outlive it. */
	journal: SessionArtifactBundlePart;
	/**
	 * The session's own ledgers beside its transcript: its watches (`watches/session-watch-ledger.ts`) and its workers' mail
	 * (`delegation/worker-mail-ledger.ts`), which end with it.
	 */
	watches: SessionArtifactBundlePart;
	workerArtifacts: SessionArtifactBundlePart;
	complete: boolean;
}

export interface DeleteForegroundSessionBundleOptions {
	agentDir: string;
	/** The home holding the session's orchestration bundle. */
	orchestrationHome: OrchestrationHome;
	parentSessionId: string;
	sessionPath: string;
	removePath?: (path: string) => Promise<SessionArtifactPathDeletion>;
}

function describeTrashError(result: ReturnType<typeof spawnSync>): string | undefined {
	const parts: string[] = [];
	if (result.error) parts.push(result.error.message);
	const stderr = typeof result.stderr === "string" ? result.stderr.trim() : undefined;
	if (stderr) parts.push(stderr.split("\n")[0] ?? stderr);
	return parts.length > 0 ? `trash: ${parts.join(" · ").slice(0, 200)}` : undefined;
}

/**
 * Move a managed path to the platform trash when available. Permanent removal is a documented
 * fallback only when trash cannot complete the individual path.
 */
export async function removePathWithTrashFallback(path: string): Promise<SessionArtifactPathDeletion> {
	const trashArgs = path.startsWith("-") ? ["--", path] : [path];
	const trashResult = spawnSync("trash", trashArgs, { encoding: "utf-8", timeout: 10_000 });
	if (trashResult.status === 0) return { ok: true, method: "trash" };

	try {
		const stat = await lstat(path).catch(ignoreMissing);
		if (stat === undefined) return { ok: true, method: "trash" };
		if (stat.isDirectory()) {
			await rm(path, { recursive: true, force: false });
		} else {
			await unlink(path);
		}
		return { ok: true, method: "unlink" };
	} catch (error) {
		const fallbackError = error instanceof Error ? error.message : String(error);
		const trashError = describeTrashError(trashResult);
		return {
			ok: false,
			method: "unlink",
			error: trashError ? `${fallbackError} (${trashError})` : fallbackError,
		};
	}
}

/** Finish listing a family before touching it. Preserve it on listing errors and stop at the first failed removal. */
async function removeSidecars(
	sessionPath: string,
	kind: "journal" | "ledgers",
	removePath: (path: string) => Promise<SessionArtifactPathDeletion>,
): Promise<SessionArtifactBundlePart> {
	let paths: string[];
	try {
		if (kind === "journal") {
			paths = sessionJournalPaths(sessionPath);
			for (const accounting of [accountingProjectionPath(sessionPath), accountingFragmentPath(sessionPath)]) {
				if (await lstat(accounting).catch(ignoreMissing)) paths.push(accounting);
			}
		} else {
			paths = (Object.keys(SESSION_LEDGER_SUFFIX) as (keyof typeof SESSION_LEDGER_SUFFIX)[]).flatMap((kind) =>
				atomicFileFamily(sessionLedgerPath(sessionPath, kind)),
			);
		}
	} catch {
		return { ok: false, method: "preserved" };
	}
	let last: SessionArtifactBundlePart = { ok: true, method: "absent" };
	for (const path of paths) {
		last = await removePath(path);
		if (!last.ok) break;
	}
	return last;
}

/** One deletion reservation spans foreground, journal, session-ledger and optional worker-artifact removal. */
export async function deleteForegroundSessionBundle(
	options: DeleteForegroundSessionBundleOptions,
): Promise<ForegroundSessionBundleDeletion> {
	const removePath = options.removePath ?? removePathWithTrashFallback;
	const reservation = reserveSessionBundleDeletion(
		options.orchestrationHome,
		options.parentSessionId,
		"permanent",
		(existingPolicy) => {
			const read = readSessionHeaderResult(options.sessionPath);
			// A prior admitted deletion can retry its remaining sidecars after the foreground is gone.
			if (
				!read.ok &&
				read.reason === "unreadable" &&
				isMissingFileError(read.cause) &&
				existingPolicy === "permanent"
			)
				return true;
			if (!read.ok || read.header.id !== options.parentSessionId)
				throw new Error("Selected session identity changed or could not be read; refresh the session list.");
			return true;
		},
	);
	const result: ForegroundSessionBundleDeletion = {
		foreground: { ok: false, method: "preserved", error: "Session is active or another deletion owns it." },
		journal: { ok: false, method: "preserved" },
		watches: { ok: false, method: "preserved" },
		workerArtifacts: { ok: false, method: "preserved" },
		complete: false,
	};
	if (!reservation) return result;

	const workerArtifactsPath = orchestrationSessionDir(options.orchestrationHome, options.parentSessionId);
	const failures: unknown[] = [];
	try {
		result.foreground = await removePath(options.sessionPath);
		if (result.foreground.ok) {
			result.journal = await removeSidecars(options.sessionPath, "journal", removePath);
			result.watches = await removeSidecars(options.sessionPath, "ledgers", removePath);
			if (canDeleteReservedWorkerBundle(options.agentDir, options.orchestrationHome, reservation)) {
				result.workerArtifacts = (await lstat(workerArtifactsPath).catch(ignoreMissing))
					? await removePath(workerArtifactsPath)
					: { ok: true, method: "absent" };
				result.complete = result.journal.ok && result.watches.ok && result.workerArtifacts.ok;
			}
		}
	} catch (error) {
		failures.push(error);
	}
	try {
		settleSessionBundleDeletion(
			options.orchestrationHome,
			reservation,
			result.workerArtifacts.ok ? "removed" : "retained",
		);
	} catch (settlementError) {
		failures.push(settlementError);
	}
	if (failures.length === 1) throw failures[0];
	if (failures.length > 1) throw new AggregateError(failures, "Session deletion and reservation settlement failed.");
	return result;
}
