/**
 * Spend-state validation and bounded canonical-transcript scan helpers for continuous-chat summary accounting.
 */

import { closeSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { isProcessOwnerRecord, type ProcessOwner } from "../../kernel/reliability/owner-identity.ts";
import { isSessionIdentity } from "../../kernel/session/session-identity.ts";
import { readOptionalBoundedTextFileSync } from "../../kernel/storage/bounded-file.ts";
import type { SemanticUsageLedgerIdentity } from "../cost/session-ledger-port.ts";
import { isMissingFileError } from "../util/atomic-file.ts";
import { hasOnlyKeys, isPlainRecord } from "../util/value-guards.ts";

export const MAX_CIRCUITS = 256;
export const MAX_STATE_BYTES = 256 * 1024;
export const KEY_PATTERN = /^[a-f0-9]{64}$/;
export const TOKEN_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export interface PendingAck {
	identity: SemanticUsageLedgerIdentity;
	costUsd: number;
	observedAtMs: number;
	ackStarted: boolean;
}

export interface PendingCancel {
	token: string;
	identity: SemanticUsageLedgerIdentity;
}

export type Circuit =
	| {
			status: "held";
			until: number;
			token: string;
			pendingAck?: PendingAck;
			pendingCancel?: SemanticUsageLedgerIdentity;
	  }
	| { status: "flight"; token: string; owner: ProcessOwner; identity?: SemanticUsageLedgerIdentity }
	| { status: "reserved"; token: string; owner: ProcessOwner; identity?: SemanticUsageLedgerIdentity }
	| { status: "unknown"; token: string; identity?: SemanticUsageLedgerIdentity }
	| { status: "settled"; token: string; pendingAck?: PendingAck };

export interface SpendState {
	schemaVersion: 3;
	day: string;
	usd: number;
	/** Known measured charges outside `day`; not a reconstruction of lifetime provider billing. */
	archivedMeasuredUsd: number;
	circuits: Record<string, Circuit>;
	pendingCancels?: PendingCancel[];
}

export function isUtcDay(value: unknown): value is string {
	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
	const time = Date.parse(`${value}T00:00:00.000Z`);
	return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

export function isObservationTime(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isSafeInteger(value) &&
		value >= 0 &&
		Number.isFinite(new Date(value).getTime())
	);
}

export function recoveryIdentity(value: unknown): SemanticUsageLedgerIdentity | undefined {
	if (
		!isPlainRecord(value) ||
		!hasOnlyKeys(value, ["sessionId", "sessionFile", "headerTimestamp", "persisted"]) ||
		value.persisted !== true ||
		typeof value.sessionId !== "string" ||
		!isSessionIdentity(value.sessionId) ||
		typeof value.sessionFile !== "string" ||
		value.sessionFile.length > 4096 ||
		!isAbsolute(value.sessionFile) ||
		/[\u0000-\u001f\u007f]/u.test(value.sessionFile) ||
		typeof value.headerTimestamp !== "string" ||
		value.headerTimestamp.length === 0 ||
		value.headerTimestamp.length > 200
	)
		return undefined;
	return {
		sessionId: value.sessionId,
		sessionFile: value.sessionFile,
		headerTimestamp: value.headerTimestamp,
		persisted: true,
	};
}

function pendingAckOf(value: unknown): PendingAck | undefined {
	if (!isPlainRecord(value) || !hasOnlyKeys(value, ["identity", "costUsd", "observedAtMs", "ackStarted"]))
		return undefined;
	const identity = recoveryIdentity(value.identity);
	if (
		!identity ||
		typeof value.costUsd !== "number" ||
		!Number.isFinite(value.costUsd) ||
		value.costUsd < 0 ||
		!isObservationTime(value.observedAtMs) ||
		typeof value.ackStarted !== "boolean"
	)
		return undefined;
	return { identity, costUsd: value.costUsd, observedAtMs: value.observedAtMs, ackStarted: value.ackStarted };
}

/**
 * Streams a persisted session JSONL file in bounded 64 KiB chunks to check whether any `semantic_usage`
 * entry carries `reportId === token`. Returns `true` on transient read errors so real recovery is preserved.
 */
export function hasCanonicalSummaryCandidate(sessionFile: string, token: string): boolean {
	let fd: number | undefined;
	try {
		fd = openSync(sessionFile, "r");
		const buf = Buffer.allocUnsafe(65_536);
		const decoder = new StringDecoder("utf8");
		let carry = "";
		for (let bytesRead = 1; bytesRead > 0; ) {
			bytesRead = readSync(fd, buf, 0, buf.length, null);
			const chunk = carry + (bytesRead === 0 ? decoder.end() : decoder.write(buf.subarray(0, bytesRead)));
			const cut = bytesRead === 0 ? chunk.length : chunk.lastIndexOf("\n");
			const complete = cut >= 0 ? chunk.slice(0, cut) : "";
			carry = cut >= 0 ? chunk.slice(cut + 1) : chunk;
			if (!complete.includes('"semantic_usage"') || !complete.includes(token)) continue;
			for (const line of complete.split("\n")) {
				if (!line.includes('"semantic_usage"') || !line.includes(token)) continue;
				try {
					const parsed: unknown = JSON.parse(line);
					if (
						isPlainRecord(parsed) &&
						parsed.type === "custom" &&
						parsed.customType === "semantic_usage" &&
						isPlainRecord(parsed.data) &&
						parsed.data.reportId === token
					)
						return true;
				} catch {}
			}
		}
		return false;
	} catch (error) {
		return !isMissingFileError(error);
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

export function readContinuousChatSpendState(file: string, getToday: () => string): SpendState {
	const text = readOptionalBoundedTextFileSync(file, MAX_STATE_BYTES, "Continuous-chat spend");
	if (text === undefined) return { schemaVersion: 3, day: getToday(), usd: 0, archivedMeasuredUsd: 0, circuits: {} };
	const value: unknown = JSON.parse(text);
	if (!isPlainRecord(value)) throw new Error("Continuous-chat spend state is invalid.");
	const v = value.schemaVersion;
	const keysBySchema: Record<number, readonly string[]> = {
		1: ["schemaVersion", "day", "usd", "circuits"],
		2: ["schemaVersion", "day", "usd", "archivedMeasuredUsd", "circuits"],
		3: ["schemaVersion", "day", "usd", "archivedMeasuredUsd", "circuits", "pendingCancels"],
	};
	const expectedKeys = v === undefined ? ["day", "usd"] : typeof v === "number" ? keysBySchema[v] : undefined;
	const validSchema =
		expectedKeys !== undefined &&
		hasOnlyKeys(value, expectedKeys) &&
		(v === undefined ? value.circuits === undefined : isPlainRecord(value.circuits)) &&
		(v === undefined ||
			v === 1 ||
			(typeof value.archivedMeasuredUsd === "number" &&
				Number.isFinite(value.archivedMeasuredUsd) &&
				value.archivedMeasuredUsd >= 0));
	if (
		!validSchema ||
		!isUtcDay(value.day) ||
		typeof value.usd !== "number" ||
		!Number.isFinite(value.usd) ||
		value.usd < 0
	)
		throw new Error("Continuous-chat spend state is invalid.");
	const failState = (): never => {
		throw new Error("Continuous-chat accounting state is invalid.");
	};
	const circuits: Record<string, Circuit> = {};
	const pendingCancels: PendingCancel[] = [];
	const seenCancelTokens = new Set<string>();
	if (value.pendingCancels !== undefined) {
		if (!Array.isArray(value.pendingCancels)) failState();
		for (const entry of value.pendingCancels as unknown[]) {
			const cancelToken =
				isPlainRecord(entry) &&
				hasOnlyKeys(entry, ["token", "identity"]) &&
				typeof entry.token === "string" &&
				TOKEN_PATTERN.test(entry.token)
					? entry.token
					: undefined;
			const cancelIdentity = cancelToken && isPlainRecord(entry) ? recoveryIdentity(entry.identity) : undefined;
			if (!cancelToken || !cancelIdentity) throw new Error("Continuous-chat accounting state is invalid.");
			if (!seenCancelTokens.has(cancelToken)) {
				seenCancelTokens.add(cancelToken);
				pendingCancels.push({ token: cancelToken, identity: cancelIdentity });
			}
		}
	}
	const entries = Object.entries(value.circuits ?? {});
	if (entries.length > MAX_CIRCUITS) throw new Error("Continuous-chat accounting state exceeds its bound.");
	for (const [key, item] of entries) {
		if (
			!KEY_PATTERN.test(key) ||
			!isPlainRecord(item) ||
			typeof item.token !== "string" ||
			!TOKEN_PATTERN.test(item.token)
		)
			failState();
		const identity = item.identity === undefined ? undefined : recoveryIdentity(item.identity);
		const pendingAck = item.pendingAck === undefined ? undefined : pendingAckOf(item.pendingAck);
		const pendingCancel = item.pendingCancel === undefined ? undefined : recoveryIdentity(item.pendingCancel);
		if (v !== 3 && (identity || pendingAck || pendingCancel || item.status === "unknown")) failState();
		if (
			(item.identity !== undefined && !identity) ||
			(item.pendingAck !== undefined && !pendingAck) ||
			(item.pendingCancel !== undefined && !pendingCancel)
		)
			failState();
		if (
			item.status === "held" &&
			hasOnlyKeys(item, ["status", "token", "until", "pendingAck", "pendingCancel"]) &&
			typeof item.until === "number" &&
			Number.isSafeInteger(item.until) &&
			item.until >= 0
		) {
			circuits[key] = {
				status: "held",
				token: item.token,
				until: item.until,
				...(pendingAck ? { pendingAck } : {}),
				...(pendingCancel ? { pendingCancel } : {}),
			};
		} else if (item.status === "settled" && hasOnlyKeys(item, ["status", "token", "pendingAck"])) {
			circuits[key] = { status: "settled", token: item.token, ...(pendingAck ? { pendingAck } : {}) };
		} else if (
			(item.status === "flight" || (v === 3 && item.status === "reserved")) &&
			hasOnlyKeys(item, ["status", "token", "owner", "identity"]) &&
			isPlainRecord(item.owner) &&
			hasOnlyKeys(item.owner, ["pid", "startTime", "hostname", "machineId"]) &&
			isProcessOwnerRecord(item.owner) &&
			typeof item.owner.hostname === "string" &&
			item.owner.hostname.length > 0
		) {
			circuits[key] = {
				status: item.status,
				token: item.token,
				owner: item.owner,
				...(identity ? { identity } : {}),
			};
		} else if (item.status === "unknown" && hasOnlyKeys(item, ["status", "token", "identity"])) {
			circuits[key] = { status: item.status, token: item.token, ...(identity ? { identity } : {}) };
		} else failState();
	}
	return {
		schemaVersion: 3,
		day: value.day,
		usd: value.usd,
		archivedMeasuredUsd: v === 2 || v === 3 ? (value.archivedMeasuredUsd as number) : 0,
		circuits,
		...(pendingCancels.length > 0 ? { pendingCancels } : {}),
	};
}
