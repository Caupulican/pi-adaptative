import { createReadStream, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

import { projectSessionDirs, sessionCwdMatches } from "../packages/coding-agent/src/kernel/session/session-default-dirs.ts";
import { isSessionIdentity } from "../packages/coding-agent/src/kernel/session/session-identity.ts";
import { resolvePath } from "../packages/coding-agent/src/kernel/utils/paths.ts";
import { runMain } from "./lib/cli-flags.mjs";

export { runMain };
export const DEFAULT_TOP = 20;
export const DEFAULT_SESSIONS_DIR = path.join(homedir(), ".pi/agent/sessions");
export const REPORT_TIME_ZONE = "Europe/Berlin";

export function parseSessionStatsArgs(argv, options, parseSpecific, allowText = true) {
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === "--help" || arg === "-h") options.help = true;
		else if (arg === "--json") options.json = true;
		else if (arg === "--model" && Object.hasOwn(options, "modelFilter")) options.modelFilter = argv[++index];
		else if (arg === "--text" && allowText) options.text = true;
		else if (arg === "--sessions-dir") options.sessionsDir = argv[++index];
		else if (arg === "--all-sessions") options.allSessions = true;
		else if (arg === "--since") options.since = argv[++index];
		else {
			const nextIndex = parseSpecific(arg, index, argv, options);
			if (nextIndex === null) throw new Error(`Unknown argument: ${arg}`);
			index = nextIndex;
		}
	}
	return options;
}

export function parseSessionFileTimestamp(sessionFile) {
	const rawTimestamp = path.basename(sessionFile).split("_")[0];
	if (!rawTimestamp) return null;
	const ms = Date.parse(rawTimestamp.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, "T$1:$2:$3.$4Z"));
	return Number.isFinite(ms) ? ms : null;
}

export async function resolveAutoSinceMs(options) {
	if (options.allSessions) return null;
	if (options.since) {
		const ms = Date.parse(options.since);
		if (!Number.isFinite(ms)) throw new Error(`Invalid --since value: ${options.since}`);
		return { ms, source: `--since ${options.since}` };
	}
	if (!options.autoSincePath) return null;
	try {
		const stats = await fs.stat(options.autoSincePath);
		const ms = Number.isFinite(stats.birthtimeMs) && stats.birthtimeMs > 0 ? stats.birthtimeMs : stats.mtimeMs;
		return Number.isFinite(ms) && ms > 0 ? { ms, source: `birth time of ${options.autoSincePath}` } : null;
	} catch {
		return null;
	}
}

async function* walkJsonlFiles(directory, recursive) {
	const entries = await fs.readdir(directory, { withFileTypes: true });
	entries.sort((left, right) => left.name.localeCompare(right.name));
	for (const entry of entries) {
		const fullPath = path.join(directory, entry.name);
		if (recursive && entry.isDirectory()) yield* walkJsonlFiles(fullPath, true);
		else if (entry.isFile() && entry.name.endsWith(".jsonl")) yield fullPath;
	}
}

export async function scanSessionJsonl({ sessionsDir, recursive = true, sinceMs = null, createSession = () => undefined, onEntry, onSessionEnd = () => {} }) {
	const meta = {
		sessionsDir,
		sessionFilesScanned: 0,
		sessionFilesIncluded: 0,
		sessionFilesSkippedOlderThanSince: 0,
		malformedLines: 0,
	};
	for await (const sessionFile of walkJsonlFiles(sessionsDir, recursive)) {
		meta.sessionFilesScanned++;
		const sessionTimestampMs = parseSessionFileTimestamp(sessionFile);
		if (sinceMs !== null && sessionTimestampMs !== null && sessionTimestampMs < sinceMs) {
			meta.sessionFilesSkippedOlderThanSince++;
			continue;
		}
		meta.sessionFilesIncluded++;
		const session = createSession(sessionFile, sessionTimestampMs);
		const input = createReadStream(sessionFile, { encoding: "utf8" });
		const lines = createInterface({ input, crlfDelay: Infinity });
		for await (const line of lines) {
			if (!line.trim()) continue;
			let entry;
			try {
				entry = JSON.parse(line);
			} catch {
				meta.malformedLines++;
				continue;
			}
			onEntry(entry, session, sessionFile, sessionTimestampMs);
		}
		onSessionEnd(session, sessionFile, sessionTimestampMs);
	}
	return { meta };
}

/** One project's top-level logs, current namespace first. A copied session contributes once.
 * @param {number | null} [sinceMs] Optional filename cutoff, independent of message time.
 */
export async function scanProjectUsage(cwd, sessionsBase, onUsage, sinceMs = null) {
	const project = resolvePath(cwd);
	const candidates = projectSessionDirs(project, sessionsBase);
	// These two reports historically encoded the literal argument and replaced only forward slashes.
	const historical = `--${cwd.replace(/^\//, "").replace(/\//g, "-")}--`;
	const previous = path.join(sessionsBase, historical);
	if (path.basename(historical) === historical && !candidates.includes(previous)) candidates.push(previous);
	const directories = [];
	const seen = new Set();
	for (const sessionsDir of candidates) {
		if (!lstatSync(sessionsDir, { throwIfNoEntry: false })?.isDirectory()) continue;
		directories.push(sessionsDir);
		await scanSessionJsonl({
			sessionsDir, recursive: false, sinceMs,
			createSession: (file) => ({ id: path.basename(file), matches: sessionsDir === candidates[0] || sessionsDir === previous }),
			onEntry(entry, session) {
				if (entry?.type === "session") {
					if (entry.cwd !== undefined) {
						try {
							session.matches = typeof entry.cwd === "string" && sessionCwdMatches(entry.cwd, project);
						} catch {
							session.matches = false;
						}
					}
					if (isSessionIdentity(entry.id)) session.id = `session:${entry.id}`;
					return;
				}
				if (!session.matches || entry?.type !== "message" || entry.message?.role !== "assistant" || !entry.message.usage) return;
				if (!session.counted) {
					if (seen.has(session.id)) return;
					seen.add(session.id);
					session.counted = true;
				}
				onUsage(entry, session.id);
			},
		});
	}
	if (!directories.length) throw new Error(`Sessions directory not found: ${previous}`);
	return directories;
}

export function getReportTimeZoneParts(ms) {
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone: REPORT_TIME_ZONE,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		hourCycle: "h23",
		weekday: "short",
	}).formatToParts(new Date(ms));
	return Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
}

export function formatReportDay(ms) {
	const parts = getReportTimeZoneParts(ms);
	return `${parts.year}-${parts.month}-${parts.day}`;
}

export function formatInt(value) {
	return new Intl.NumberFormat("en-US").format(value);
}

export function formatPartPercent(part, total) {
	return total === 0 ? "n/a" : `${((part / total) * 100).toFixed(1)}%`;
}

export function assistantMessageKey(record) {
	return `${record.sessionFile}::${record.assistantEntryId}`;
}

export function assistantRecordIdentity(entry, message) {
	const provider = typeof message.provider === "string" ? message.provider : "[unknown]";
	const model = typeof message.model === "string" ? message.model : "[unknown]";
	return {
		assistantEntryId: entry.id,
		timestamp: entry.timestamp,
		api: typeof message.api === "string" ? message.api : null,
		provider,
		model,
		providerModel: `${provider}/${model}`,
	};
}

const EMPTY_TOOL_CALLS = Object.freeze([]);

export function assistantToolCalls(message) {
	return message?.role === "assistant" && Array.isArray(message.content) ? message.content : EMPTY_TOOL_CALLS;
}

export function sessionScanHeaderLines(scan) {
	const lines = [`Scanned ${formatInt(scan.sessionFilesIncluded)} session files in ${scan.sessionsDir}`];
	if (scan.since) {
		lines.push(`Session filter: files created at or after ${scan.since.iso} (${scan.since.source})`);
		lines.push(`Skipped older session files: ${formatInt(scan.sessionFilesSkippedOlderThanSince)} of ${formatInt(scan.sessionFilesScanned)}`);
	}
	return lines;
}

/** Censuses retain the complete sample, including unknown measurements. An empty sample yields NaN. */
export function censusMedian(values) {
	if (values.length === 0) return Number.NaN;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Census ranks select observed samples, including the upper middle observation for an even population. */
export function discreteQuantiles(values, ...ranks) {
	const sorted = [...values].sort((a, b) => a - b);
	return ranks.map((q) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : Number.NaN);
}

export function quantiles(values, ...ranks) {
	const finite = values.filter(Number.isFinite).sort((left, right) => left - right);
	return ranks.map((rank) => {
		if (!finite.length) return null;
		const position = (finite.length - 1) * rank;
		const lower = Math.floor(position);
		const weight = position - lower;
		if (!weight) return finite[lower];
		return finite[lower] * (1 - weight) + finite[lower + 1] * weight;
	});
}

export function median(values) {
	return quantiles(values, 0.5)[0];
}

export function escapeHtml(text) {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function printSessionReportHtml(title, text) {
	console.log(`<!doctype html>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<style>
body { margin: 24px; background: #fff; color: #111; }
pre { font: 13px/1.35 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; white-space: pre; }
</style>
<pre>${escapeHtml(text)}</pre>`);
}

export function runToolStatsCli({ defaults, parseSpecific, printHelp, scanSessions, includeRecord, buildSummary, printHumanReport, printHtmlReport }) {
	runMain(async () => {
		const options = parseSessionStatsArgs(process.argv.slice(2), {
			sessionsDir: DEFAULT_SESSIONS_DIR, top: DEFAULT_TOP, modelFilter: undefined, ...defaults,
		}, (arg, index, argv, options) => {
			if (arg === "--include-records") options.includeRecords = true;
			else if (arg === "--auto-since-path") options.autoSincePath = argv[++index];
			else if (arg === "--top") {
				const value = Number.parseInt(argv[++index] ?? "", 10);
				if (!Number.isFinite(value) || value <= 0) throw new Error("--top must be a positive integer");
				options.top = value;
			} else return parseSpecific(arg, index, argv, options);
			return index;
		}, Boolean(printHtmlReport));
		if (options.help) return printHelp();
		const sessionsDir = path.resolve(options.sessionsDir);
		await fs.access(sessionsDir);
		const since = await resolveAutoSinceMs(options);
		const { records: all, meta } = await scanSessions(sessionsDir, since && { ms: since.ms, iso: new Date(since.ms).toISOString(), source: since.source });
		const model = options.modelFilter?.toLowerCase();
		const records = all.filter((record) =>
			(!model || record.providerModel.toLowerCase().includes(model)) && (!includeRecord || includeRecord(record, options))
		);
		const summary = buildSummary(records, meta, options);
		if (options.json) console.log(JSON.stringify(options.includeRecords ? { summary, records } : { summary }, null, 2));
		else if (printHtmlReport && !options.text) printHtmlReport(summary);
		else printHumanReport(summary);
	});
}

/** Text of a message `content` value: a string as-is, text parts joined by `separator`. */
export function messageText(content, separator = "") {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part) => part && part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join(separator);
}

/**
 * The harness failure a recorded tool result carries, as `{ diagnostic, nextAction, failureCode }`, or undefined when the result
 * is not one. The failure is read from `details`: the failure ledger record (`piToolFailureMemory`) or a discarded
 * attempt's directive (`piToolFailureDirective`). A result with an engine receipt and neither is not a harness
 * failure, whatever its text says.
 */
export function toolFailureOf(message, resultText) {
	if (message?.role !== "toolResult" || message.isError !== true) return undefined;
	const details = message.details && typeof message.details === "object" ? message.details : {};
	const memory = details.piToolFailureMemory;
	const directive = details.piToolFailureDirective;
	const code = memory?.failureCode ?? directive?.failureCode;
	const failureCode = typeof code === "string" ? code : undefined;
	if (memory && typeof memory === "object") return { diagnostic: memory.diagnostic, nextAction: memory.correction, failureCode };
	if (directive && typeof directive === "object") return { diagnostic: directive.diagnostic, nextAction: directive.nextAction, failureCode };
	if (details.piToolInvocation !== undefined || memory !== undefined || directive !== undefined) return undefined;
	// comms-legacy-decoder: a session recorded before failures carried their record in `details` (and before engine
	// receipts) is read by its `[harness] {json}` text; an unparsable envelope is still a failure, without fields.
	const text = resultText ?? messageText(message.content, " ");
	if (!text.startsWith("[harness] ")) return undefined;
	try {
		const record = JSON.parse(text.slice("[harness] ".length));
		return { diagnostic: record.diagnostic, nextAction: record.next_action, failureCode: typeof record.failure_code === "string" ? record.failure_code : undefined };
	} catch {
		return {};
	}
}

/** Every `.jsonl` under `target` (a file is returned as-is), sorted by name, recursively. */
export function listSessionFiles(target) {
	if (statSync(target).isFile()) return [target];
	const out = [];
	for (const name of readdirSync(target).sort()) {
		const full = path.join(target, name);
		if (statSync(full).isDirectory()) out.push(...listSessionFiles(full));
		else if (name.endsWith(".jsonl")) out.push(full);
	}
	return out;
}

/** Census readers tolerate torn JSONL records and retain the caller’s file access and error policy. */
export function* sessionEntriesFromText(text) {
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		let entry;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		yield entry;
	}
}

export function parseSessionEntries(file) {
	return [...sessionEntriesFromText(readFileSync(file, "utf8"))];
}
