/** Watch and worker-mail ledgers live beside the transcript and leave with its session bundle. */
import { readTextIfPresent } from "../util/atomic-file.ts";
import { isPlainRecord } from "../util/value-guards.ts";

export const SESSION_LEDGER_SUFFIX = { watches: ".watches.json", mail: ".worker-mail.json" } as const;

export function sessionLedgerPath(sessionFile: string, kind: keyof typeof SESSION_LEDGER_SUFFIX): string {
	return sessionFile.replace(/\.jsonl$/, "") + SESSION_LEDGER_SUFFIX[kind];
}

/** Missing is writable, malformed needs recovery, newer must be preserved. I/O failures belong to the caller. */
export function readSessionLedger(path: string, version: number): Record<string, unknown> | "newer" | null | undefined {
	const text = readTextIfPresent(path);
	if (text === undefined) return undefined;
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return null;
	}
	if (!isPlainRecord(value) || typeof value.version !== "number") return null;
	if (value.version > version) return "newer";
	return value.version === version ? value : null;
}
