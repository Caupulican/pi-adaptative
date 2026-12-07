/**
 * Stream parser for Pi persistent shell session completion and pre-snapshot sentinel frames.
 *
 * Handles `:pre:`, `v2:`, `v1:`, and unversioned status-only fallback sentinel frames over stdout,
 * including partial chunk holdbacks and recovery past corrupted or truncated frames.
 *
 * Framing authority contract:
 * - A complete length-framed `:pre:`, `v1:`, or `v2:` record whose declared byte lengths reach
 *   `SENTINEL_BYTE` (`0x1e`) is authoritative unless `closeIndex` itself overlaps a following
 *   same-nonce opener (`match` or `partial` at `closeIndex - 1`; for `v1:`, EOF-only `\n\x1e`
 *   still settles immediately because valid `v1:` cwd paths may end in LF).
 * - Valid in-progress length-framed `v1:` and `v2:` terminal fields always wait (`undefined`) for
 *   their declared bytes across chunk splits rather than scanning field interiors.
 * - Raw marker-like bytes strictly inside validated length-framed fields are payload data, not
 *   recovery boundaries.
 * - Overlap and degraded recovery run when declared framing fails (missing header colon,
 *   invalid field length, missing closing `0x1e`), when `closeIndex` overlaps a following opener,
 *   or when an optional `:pre:` snapshot is still incomplete while a later terminal is buffered.
 */

export const SENTINEL_BYTE = 0x1e;

const BASH_SENTINEL_PAYLOAD_PREFIX = Buffer.from("v1:", "latin1");
const BASH_SENTINEL_PAYLOAD_PREFIX_V2 = Buffer.from("v2:", "latin1");
const BASH_SENTINEL_PAYLOAD_PREFIX_PRE = Buffer.from("pre:", "latin1");

export interface ParsedShellSentinel {
	isPre?: boolean;
	resyncOnly?: boolean;
	degraded?: boolean;
	closeIndex: number;
	exitCode: number | null;
	cwd?: string;
	exportsBefore?: Buffer;
	exports?: Buffer;
}

function readLengthFramedField(
	buffer: Buffer,
	lengthStart: number,
	allowAbsent = false,
): { value: Buffer | undefined; end: number } | undefined | null {
	const lengthEnd = buffer.indexOf(0x3a, lengthStart);
	if (lengthEnd === -1) return undefined;
	const lengthText = buffer.subarray(lengthStart, lengthEnd).toString("latin1");
	if (allowAbsent && lengthText === "-1") {
		const end = lengthEnd + 1;
		return buffer.length <= end ? undefined : { value: undefined, end };
	}
	if (!/^\d+$/.test(lengthText)) return null;
	const byteLength = Number.parseInt(lengthText, 10);
	if (!Number.isSafeInteger(byteLength)) return null;
	const valueStart = lengthEnd + 1;
	const end = valueStart + byteLength;
	if (buffer.length <= end) return undefined;
	return { value: buffer.subarray(valueStart, end), end };
}

function matchPrefixAtClose(
	buffer: Buffer,
	closeIndex: number,
	minStart: number,
	sentinelPrefix: Buffer,
): "match" | "partial" | "none" {
	const prefixStart = closeIndex - 1;
	if (closeIndex <= minStart || buffer[prefixStart] !== 0x0a) return "none";
	const avail = buffer.length - prefixStart;
	const cmpLen = Math.min(avail, sentinelPrefix.length);
	if (buffer.compare(sentinelPrefix, 0, cmpLen, prefixStart, prefixStart + cmpLen) !== 0) return "none";
	return avail < sentinelPrefix.length ? "partial" : "match";
}

function resyncAtPrefix(nextPrefix: number): ParsedShellSentinel {
	return { closeIndex: nextPrefix - 1, exitCode: null, degraded: true, resyncOnly: true };
}

function classifyOpenerAt(
	buffer: Buffer,
	prefixPos: number,
	isPowerShell: boolean,
	sentinelPrefix: Buffer,
): "confirmed" | "incomplete" | "rejected" {
	const payloadStart = prefixPos + sentinelPrefix.length;
	const preState = matchSentinelPrefix(
		buffer,
		payloadStart,
		buffer.length - payloadStart,
		BASH_SENTINEL_PAYLOAD_PREFIX_PRE,
	);
	if (preState === "partial") return "incomplete";
	if (preState === "match") return "rejected";
	const candidate = parseShellSentinelInner(buffer, payloadStart, isPowerShell, sentinelPrefix, false);
	if (candidate === undefined) return "incomplete";
	return !candidate.isPre && !candidate.resyncOnly && !candidate.degraded && candidate.exitCode !== null
		? "confirmed"
		: "rejected";
}

function findKnownPreOpenerFrom(buffer: Buffer, searchStart: number, sentinelPrefix: Buffer): number {
	for (let pos = searchStart; pos < buffer.length; ) {
		const idx = buffer.indexOf(sentinelPrefix, pos);
		if (idx === -1) return -1;
		const payloadStart = idx + sentinelPrefix.length;
		if (
			matchSentinelPrefix(buffer, payloadStart, buffer.length - payloadStart, BASH_SENTINEL_PAYLOAD_PREFIX_PRE) ===
			"match"
		) {
			return idx;
		}
		pos = idx + 1;
	}
	return -1;
}

function resolveMatchedOpener(
	buffer: Buffer,
	openerPos: number,
	isPowerShell: boolean,
	sentinelPrefix: Buffer,
	allowRecoveryScan: boolean,
): ParsedShellSentinel | "hold" | "skip" {
	if (!allowRecoveryScan) return resyncAtPrefix(openerPos);
	const found = findLaterTerminalFramePrefix(buffer, openerPos, buffer.length, isPowerShell, sentinelPrefix);
	if (found === "wait" || (found === -1 && findKnownPreOpenerFrom(buffer, openerPos, sentinelPrefix) !== -1)) {
		return "hold";
	}
	return found !== -1 ? resyncAtPrefix(found) : "skip";
}

function checkVersionedCloseBoundary(
	buffer: Buffer,
	closeIndex: number,
	exitStart: number,
	isPowerShell: boolean,
	sentinelPrefix: Buffer,
	waitAtEofPartial: boolean,
	allowRecoveryScan: boolean,
): ParsedShellSentinel | "hold" | "ok" {
	const closeBoundary = matchPrefixAtClose(buffer, closeIndex, exitStart, sentinelPrefix);
	if (closeBoundary === "partial" && (waitAtEofPartial || buffer.length > closeIndex + 1)) return "hold";
	if (closeBoundary === "match") {
		const action = resolveMatchedOpener(buffer, closeIndex - 1, isPowerShell, sentinelPrefix, allowRecoveryScan);
		if (action === "hold") return "hold";
		if (action !== "skip") return action;
		if (hasTrailingPartialPrefixBefore(buffer, closeIndex + 1, buffer.length, sentinelPrefix)) return "hold";
	}
	return "ok";
}

function resolveResyncFromOpener(
	buffer: Buffer,
	openerPos: number,
	isPowerShell: boolean,
	sentinelPrefix: Buffer,
	allowRecoveryScan: boolean,
): ParsedShellSentinel | undefined {
	if (!allowRecoveryScan) return resyncAtPrefix(openerPos);
	const found = findLaterTerminalFramePrefix(buffer, openerPos, buffer.length, isPowerShell, sentinelPrefix);
	return typeof found === "number" && found !== -1 ? resyncAtPrefix(found) : undefined;
}

function resolveHeaderColon(
	buffer: Buffer,
	start: number,
	nextPrefix: number,
	isPowerShell: boolean,
	sentinelPrefix: Buffer,
	allowRecoveryScan: boolean,
): number | { done: ParsedShellSentinel | undefined } {
	const index = buffer.indexOf(0x3a, start);
	if (index === -1 || (nextPrefix !== -1 && index >= nextPrefix)) {
		if (nextPrefix === -1) return { done: undefined };
		return { done: resolveResyncFromOpener(buffer, nextPrefix, isPowerShell, sentinelPrefix, allowRecoveryScan) };
	}
	return index;
}

function recoverCorruptVersioned(
	buffer: Buffer,
	exitStart: number,
	recoveryStart: number,
	isPowerShell: boolean,
	sentinelPrefix: Buffer,
	exitCode: number | null,
	allowRecoveryScan: boolean,
): ParsedShellSentinel | undefined {
	if (allowRecoveryScan) {
		const later = findLaterTerminalFramePrefix(buffer, exitStart, recoveryStart, isPowerShell, sentinelPrefix);
		if (later === "wait") return undefined;
		const prePos = findKnownPreOpenerFrom(buffer, exitStart, sentinelPrefix);
		if (prePos !== -1 && prePos < recoveryStart) {
			return later !== -1 ? resyncAtPrefix(later) : undefined;
		}
		if (later !== -1 && later < recoveryStart) return resyncAtPrefix(later);
		if (later === -1 && hasTrailingPartialPrefixBefore(buffer, exitStart, recoveryStart, sentinelPrefix)) {
			return undefined;
		}
	}
	return recoverDegradedTerminalFrame(
		buffer,
		exitStart,
		recoveryStart,
		isPowerShell,
		sentinelPrefix,
		exitCode,
		allowRecoveryScan,
	);
}

function recoverDegradedTerminalFrame(
	buffer: Buffer,
	minStart: number,
	recoveryStart: number,
	isPowerShell: boolean,
	sentinelPrefix: Buffer,
	exitCode: number | null,
	allowRecoveryScan: boolean,
): ParsedShellSentinel | undefined {
	for (let searchPos = recoveryStart; ; ) {
		const closeIndex = buffer.indexOf(SENTINEL_BYTE, searchPos);
		if (closeIndex === -1) return undefined;
		const boundary = matchPrefixAtClose(buffer, closeIndex, minStart, sentinelPrefix);
		if (boundary === "partial") return undefined;
		if (boundary === "match") {
			const action = resolveMatchedOpener(buffer, closeIndex - 1, isPowerShell, sentinelPrefix, allowRecoveryScan);
			if (action === "hold") return undefined;
			if (action !== "skip") return action;
			searchPos = closeIndex + 1;
			continue;
		}
		return { closeIndex, exitCode, degraded: true };
	}
}

function hasTrailingPartialPrefixBefore(
	buffer: Buffer,
	searchStart: number,
	consumeLimit: number,
	sentinelPrefix: Buffer,
): boolean {
	const start = Math.max(searchStart, buffer.length - sentinelPrefix.length + 1);
	const limit = Math.min(consumeLimit, buffer.length);
	for (let pos = start; pos < limit; pos++) {
		if (buffer[pos] !== 0x0a) continue;
		const tailLen = buffer.length - pos;
		if (buffer.compare(sentinelPrefix, 0, tailLen, pos, buffer.length) === 0) return true;
	}
	return false;
}

function findLaterTerminalFramePrefix(
	buffer: Buffer,
	searchStart: number,
	waitLimit: number,
	isPowerShell: boolean,
	sentinelPrefix: Buffer,
): number | "wait" {
	let hasIncompleteBeforeLimit = false;
	for (let pos = searchStart; pos < buffer.length; ) {
		const nextIdx = buffer.indexOf(sentinelPrefix, pos);
		if (nextIdx === -1) break;
		const status = classifyOpenerAt(buffer, nextIdx, isPowerShell, sentinelPrefix);
		if (status === "confirmed") return nextIdx;
		if (status === "incomplete" && nextIdx < waitLimit) hasIncompleteBeforeLimit = true;
		pos = nextIdx + 1;
	}
	return hasIncompleteBeforeLimit ? "wait" : -1;
}

function parsePreSnapshotFrame(
	buffer: Buffer,
	payloadStart: number,
	isPowerShell: boolean,
	sentinelPrefix: Buffer,
): ParsedShellSentinel | undefined {
	const frameStart = payloadStart + BASH_SENTINEL_PAYLOAD_PREFIX_PRE.length;
	const pre = readLengthFramedField(buffer, frameStart, true);
	if (pre === undefined) {
		const next = findLaterTerminalFramePrefix(buffer, frameStart, buffer.length, isPowerShell, sentinelPrefix);
		return typeof next === "number" && next !== -1
			? { isPre: true, closeIndex: next - 1, exitCode: null }
			: undefined;
	}
	if (pre !== null) {
		if (buffer[pre.end] === SENTINEL_BYTE) {
			const checked = checkVersionedCloseBoundary(
				buffer,
				pre.end,
				frameStart,
				isPowerShell,
				sentinelPrefix,
				true,
				true,
			);
			if (checked === "hold") return undefined;
			if (checked !== "ok") return checked;
			return {
				isPre: true,
				closeIndex: pre.end,
				exitCode: null,
				...(pre.value !== undefined ? { exportsBefore: Buffer.from(pre.value) } : {}),
			};
		}
		const found = findLaterTerminalFramePrefix(buffer, frameStart, pre.end, isPowerShell, sentinelPrefix);
		if (found === "wait") return undefined;
		if (found !== -1 && found < pre.end) return { isPre: true, closeIndex: found - 1, exitCode: null };
		if (found === -1 && hasTrailingPartialPrefixBefore(buffer, frameStart, pre.end, sentinelPrefix)) {
			return undefined;
		}
		return { isPre: true, closeIndex: pre.end - 1, exitCode: null };
	}
	const nextPrefixIndex = buffer.indexOf(sentinelPrefix, frameStart);
	const rawCloseIndex = buffer.indexOf(SENTINEL_BYTE, frameStart);
	if (nextPrefixIndex !== -1 && (rawCloseIndex === -1 || nextPrefixIndex < rawCloseIndex)) {
		return { isPre: true, closeIndex: nextPrefixIndex - 1, exitCode: null };
	}
	if (rawCloseIndex === -1) return undefined;
	if (matchPrefixAtClose(buffer, rawCloseIndex, frameStart, sentinelPrefix) === "partial") return undefined;
	return { isPre: true, closeIndex: rawCloseIndex, exitCode: null };
}

function parseBashSentinelExitCode(text: string): number | null {
	if (!/^\d{1,3}$/u.test(text)) return null;
	const parsed = Number.parseInt(text, 10);
	return parsed >= 0 && parsed <= 255 ? parsed : null;
}

function parseLegacySentinelExitCode(text: string): number | null {
	if (!/^-?\d+$/u.test(text)) return null;
	const parsed = Number.parseInt(text, 10);
	return Number.isSafeInteger(parsed) ? parsed : null;
}

/** Parse v2 bash frame (`<exit>:<pwd>:<baseline>:<listing>`); degrades fields on corruption. */
function parseVersionedFrameV2(
	buffer: Buffer,
	payloadStart: number,
	sentinelPrefix: Buffer,
	allowRecoveryScan: boolean,
): ParsedShellSentinel | undefined {
	const exitStart = payloadStart + BASH_SENTINEL_PAYLOAD_PREFIX_V2.length;
	const nextHeaderPrefix = buffer.indexOf(sentinelPrefix, exitStart);
	const exitEnd = resolveHeaderColon(buffer, exitStart, nextHeaderPrefix, false, sentinelPrefix, allowRecoveryScan);
	if (typeof exitEnd !== "number") return exitEnd.done;
	const exitCode = parseBashSentinelExitCode(buffer.subarray(exitStart, exitEnd).toString("latin1"));
	let recoveryStart = exitEnd + 1;
	const cwd = readLengthFramedField(buffer, recoveryStart);
	if (cwd === undefined) return undefined;
	if (cwd !== null && cwd.value !== undefined) {
		recoveryStart = cwd.end;
		if (buffer[cwd.end] === 0x3a) {
			const before = readLengthFramedField(buffer, cwd.end + 1, true);
			if (before === undefined) return undefined;
			if (before !== null) {
				recoveryStart = before.end;
				if (buffer[before.end] === 0x3a) {
					const listing = readLengthFramedField(buffer, before.end + 1, true);
					if (listing === undefined) return undefined;
					if (listing !== null) recoveryStart = listing.end;
					if (listing !== null && buffer[listing.end] === SENTINEL_BYTE) {
						const checked = checkVersionedCloseBoundary(
							buffer,
							listing.end,
							exitStart,
							false,
							sentinelPrefix,
							true,
							allowRecoveryScan,
						);
						if (checked === "hold") return undefined;
						if (checked !== "ok") return checked;
						return {
							closeIndex: listing.end,
							exitCode,
							...(cwd.value.length > 0 ? { cwd: cwd.value.toString("utf8") } : {}),
							...(before.value !== undefined ? { exportsBefore: Buffer.from(before.value) } : {}),
							...(listing.value !== undefined ? { exports: Buffer.from(listing.value) } : {}),
						};
					}
				}
			}
		}
	}
	return recoverCorruptVersioned(buffer, exitStart, recoveryStart, false, sentinelPrefix, exitCode, allowRecoveryScan);
}

function parseVersionedFrameV1(
	buffer: Buffer,
	payloadStart: number,
	isPowerShell: boolean,
	sentinelPrefix: Buffer,
	parseExitCode: (text: string) => number | null,
	allowRecoveryScan: boolean,
): ParsedShellSentinel | undefined {
	const exitStart = payloadStart + BASH_SENTINEL_PAYLOAD_PREFIX.length;
	const nextHeaderPrefix = buffer.indexOf(sentinelPrefix, exitStart);
	const exitEnd = resolveHeaderColon(
		buffer,
		exitStart,
		nextHeaderPrefix,
		isPowerShell,
		sentinelPrefix,
		allowRecoveryScan,
	);
	if (typeof exitEnd !== "number") return exitEnd.done;
	const lengthEnd = resolveHeaderColon(
		buffer,
		exitEnd + 1,
		nextHeaderPrefix,
		isPowerShell,
		sentinelPrefix,
		allowRecoveryScan,
	);
	if (typeof lengthEnd !== "number") return lengthEnd.done;
	const exitCodeText = buffer.subarray(exitStart, exitEnd).toString("latin1");
	const cwdLengthText = buffer.subarray(exitEnd + 1, lengthEnd).toString("latin1");
	const cwdByteLength = /^\d+$/.test(cwdLengthText) ? Number.parseInt(cwdLengthText, 10) : Number.NaN;
	let recoveryStart = lengthEnd + 1;
	if (Number.isSafeInteger(cwdByteLength)) {
		const cwdStart = lengthEnd + 1;
		const closeIndex = cwdStart + cwdByteLength;
		if (buffer.length <= closeIndex) return undefined;
		recoveryStart = closeIndex;
		if (buffer[closeIndex] === SENTINEL_BYTE) {
			const checked = checkVersionedCloseBoundary(
				buffer,
				closeIndex,
				exitStart,
				isPowerShell,
				sentinelPrefix,
				false,
				allowRecoveryScan,
			);
			if (checked === "hold") return undefined;
			if (checked !== "ok") return checked;
			return {
				closeIndex,
				exitCode: parseExitCode(exitCodeText),
				...(cwdByteLength > 0 ? { cwd: buffer.subarray(cwdStart, closeIndex).toString("utf8") } : {}),
			};
		}
	}
	return recoverCorruptVersioned(
		buffer,
		exitStart,
		recoveryStart,
		isPowerShell,
		sentinelPrefix,
		parseExitCode(exitCodeText),
		allowRecoveryScan,
	);
}

function matchSentinelPrefix(
	buffer: Buffer,
	payloadStart: number,
	available: number,
	prefix: Buffer,
): "match" | "partial" | "mismatch" {
	const cmpLen = Math.min(available, prefix.length);
	if (cmpLen === 0 || buffer.compare(prefix, 0, cmpLen, payloadStart, payloadStart + cmpLen) !== 0) {
		return "mismatch";
	}
	return available < prefix.length ? "partial" : "match";
}

/** Parse versioned `:pre:`/`v2:`/`v1:` bash frames plus unversioned status-only fallback frames. */
export function parseShellSentinel(
	buffer: Buffer,
	payloadStart: number,
	isPowerShell: boolean,
	sentinelPrefix: Buffer,
): ParsedShellSentinel | undefined {
	return parseShellSentinelInner(buffer, payloadStart, isPowerShell, sentinelPrefix, true);
}

function parseShellSentinelInner(
	buffer: Buffer,
	payloadStart: number,
	isPowerShell: boolean,
	sentinelPrefix: Buffer,
	allowRecoveryScan: boolean,
): ParsedShellSentinel | undefined {
	const available = buffer.length - payloadStart;
	const parseExitCode = isPowerShell ? parseLegacySentinelExitCode : parseBashSentinelExitCode;
	const preState = matchSentinelPrefix(buffer, payloadStart, available, BASH_SENTINEL_PAYLOAD_PREFIX_PRE);
	if (preState === "partial") return undefined;
	if (preState === "match") {
		return allowRecoveryScan ? parsePreSnapshotFrame(buffer, payloadStart, isPowerShell, sentinelPrefix) : undefined;
	}

	const v2State = matchSentinelPrefix(buffer, payloadStart, available, BASH_SENTINEL_PAYLOAD_PREFIX_V2);
	if (v2State === "partial") return undefined;
	if (v2State === "match") return parseVersionedFrameV2(buffer, payloadStart, sentinelPrefix, allowRecoveryScan);

	const v1State = matchSentinelPrefix(buffer, payloadStart, available, BASH_SENTINEL_PAYLOAD_PREFIX);
	if (v1State === "partial") return undefined;
	if (v1State === "match") {
		return parseVersionedFrameV1(
			buffer,
			payloadStart,
			isPowerShell,
			sentinelPrefix,
			parseExitCode,
			allowRecoveryScan,
		);
	}

	const closeIndex = buffer.indexOf(SENTINEL_BYTE, payloadStart);
	if (closeIndex === -1) return undefined;
	const boundary = matchPrefixAtClose(buffer, closeIndex, payloadStart, sentinelPrefix);
	if (boundary === "partial") return undefined;
	if (boundary === "match") {
		return resolveResyncFromOpener(buffer, closeIndex - 1, isPowerShell, sentinelPrefix, allowRecoveryScan);
	}
	const exitCodeText = buffer.subarray(payloadStart, closeIndex).toString("latin1");
	return { closeIndex, exitCode: parseExitCode(exitCodeText) };
}
