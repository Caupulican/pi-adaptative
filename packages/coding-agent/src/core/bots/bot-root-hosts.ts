/**
 * The root sessions that host bots in live processes: `state/bots/root-hosts/<id>.json`, one per root session attached
 * to its process's bot session host once it opened the bots owed work (`BotSessionAttachment.hostOwed`), removed as it
 * detaches. The bot daemon reads them (`readBotRootHostPlaces`): a bot working in a root's directory is that root's to
 * open, so the daemon opens none there and closes an idle one it hosts, which the root then opens for what it is owed.
 * A record whose process is proven gone on this machine is removed by the reader; one whose process cannot be judged
 * alive (another system's, an unreadable record) is not counted, nor one proven gone whose removal the file system
 * refused (told to the reader's owner once per cause, its removal tried again at each read). Builds up to 0.104.65 write none: the daemon keeps
 * hosting while one of their roots is open, and that root's messages reach the bot through its inbox, as they reach any
 * host in another process.
 */

import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { realPathIdentity } from "../../kernel/path-scope.ts";
import { isProcessAlive } from "../../kernel/process-liveness.ts";
import {
	isOwnerProvenDeadOnThisMachine,
	isProcessOwnerRecord,
	judgeOwner,
	ownProcessOwner,
	type ProcessOwner,
} from "../../kernel/reliability/owner-identity.ts";
import { interfaceText } from "../language/interface-text.ts";
import { botRootHostsDir } from "../storage/agent-paths.ts";
import { atomicTemporaryOwnerPid, isMissingFileError, writeFileAtomicSync } from "../util/atomic-file.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import { errorText } from "./bot-error-text.ts";
import { botFailureCause } from "./bot-failure-words.ts";

/** One root session hosting bots: its process and the directory it works in. */
interface BotRootHostRecord {
	readonly version: 1;
	readonly owner: ProcessOwner;
	readonly cwd: string;
}

/**
 * Records that a root session working in `cwd` hosts bots in this process; returns the removal, which never throws: it
 * returns why the record could not be removed (undefined once it is gone), and a record left names this process, which
 * the reader removes once the process is gone.
 */
export function publishBotRootHost(agentDir: string, cwd: string): () => unknown {
	const file = join(botRootHostsDir(agentDir), `${randomBytes(8).toString("hex")}.json`);
	const record: BotRootHostRecord = { version: 1, owner: ownProcessOwner(), cwd };
	writeFileAtomicSync(file, `${JSON.stringify(record, null, 1)}\n`, { mode: 0o600, flush: true });
	pruneDeadBotRootHosts(agentDir);
	return () => {
		try {
			rmSync(file, { force: true });
			return undefined;
		} catch (error) {
			return error;
		}
	};
}

type ReadRecordResult =
	| { readonly kind: "ok"; readonly record: BotRootHostRecord }
	| { readonly kind: "missing" }
	| { readonly kind: "future" }
	| { readonly kind: "corrupt" };

function readRecord(file: string): ReadRecordResult {
	let value: unknown;
	try {
		value = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		return isMissingFileError(error) ? { kind: "missing" } : { kind: "corrupt" };
	}
	if (isPlainRecord(value) && typeof value.version === "number" && value.version > 1) return { kind: "future" };
	return isPlainRecord(value) &&
		value.version === 1 &&
		isProcessOwnerRecord(value.owner) &&
		typeof value.cwd === "string"
		? { kind: "ok", record: { version: 1, owner: value.owner, cwd: value.cwd } }
		: { kind: "corrupt" };
}

/**
 * The directories (`realPathIdentity`) live root sessions host bots in, read now; corrupt records, records of processes
 * proven gone, and dead-PID atomic temp files are removed, and one whose removal fails is skipped and handed to
 * `notRemoved`. Future record versions (`version > 1`) are preserved. Throws when the directory exists and cannot be listed.
 */
function readBotRootHostPlaces(agentDir: string, notRemoved: (file: string, error: unknown) => void): Set<string> {
	const dir = botRootHostsDir(agentDir);
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch (error) {
		if (isMissingFileError(error)) return new Set();
		throw error;
	}
	const removeBestEffort = (file: string): void => {
		try {
			rmSync(file, { force: true });
		} catch (error) {
			notRemoved(file, error);
		}
	};
	const places = new Set<string>();
	for (const name of names) {
		const file = join(dir, name);
		if (name.endsWith(".json")) {
			const result = readRecord(file);
			if (result.kind === "missing" || result.kind === "future") continue;
			if (result.kind === "corrupt") {
				removeBestEffort(file);
				continue;
			}
			if (judgeOwner(result.record.owner) === "alive") places.add(realPathIdentity(result.record.cwd));
			else if (isOwnerProvenDeadOnThisMachine(result.record.owner)) removeBestEffort(file);
			continue;
		}
		const pid = atomicTemporaryOwnerPid(name);
		if (pid !== undefined && pid !== process.pid && !isProcessAlive(pid)) removeBestEffort(file);
	}
	return places;
}

/** Best-effort startup/publish cleanup of corrupt root-host records, dead-owner records, and dead-PID temp files. */
export function pruneDeadBotRootHosts(agentDir: string): void {
	try {
		readBotRootHostPlaces(agentDir, () => {});
	} catch {
		// Best-effort cleanup; readers surface listing failures directly.
	}
}

/**
 * One reader's view of the root hosts' records (`readBotRootHostPlaces`): a record of a process proven gone that the file
 * system does not let it remove (EPERM, EBUSY) is skipped, its process being gone, and told through `warn` once per file
 * and cause (`botRootHostDeadNotRemoved`).
 */
export class BotRootHostReader {
	private readonly agentDir: string;
	private readonly warn: (message: string) => void;
	private readonly told = new Set<string>();

	constructor(agentDir: string, warn: (message: string) => void) {
		this.agentDir = agentDir;
		this.warn = warn;
	}

	/** The directories live root sessions host bots in, read now. Throws when the records' directory does not list. */
	places(): Set<string> {
		return readBotRootHostPlaces(this.agentDir, (file, error) => {
			const cause = botFailureCause("remove-root-host", file, error);
			if (this.told.has(cause)) return;
			this.told.add(cause);
			this.warn(interfaceText().botTeam.botRootHostDeadNotRemoved(file, errorText(error)));
		});
	}
}
