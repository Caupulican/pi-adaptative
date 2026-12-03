/** Session discovery and listing: the most recent session lookup, bounded-concurrency session info loading, and the per-directory session file listing. */
import { createReadStream, existsSync, lstatSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Message, TextContent } from "@caupulican/pi-ai/types";
import { isMissingFileError } from "../storage/atomic-file.ts";
import { BoundedReadError } from "../storage/bounded-file.ts";
import type { AgentMessage } from "../types.ts";
import { normalizePath, resolvePath } from "../utils/paths.ts";
import { isSessionLifecycleEntry } from "./lifecycle-ledger.ts";
import { getDefaultSessionDir, getDefaultSessionDirCandidates } from "./session-default-dirs.ts";
import {
	GOAL_OWNER_CORRECTION_CUSTOM_TYPE,
	GOAL_STATE_CUSTOM_TYPE,
	QUEUED_INPUT_CUSTOM_TYPE,
	type SessionMessageEntry,
} from "./session-entries.ts";
import { getSessionHeaderCwd, parseSessionEntryLine, sessionCwdMatches } from "./session-file-reading.ts";
import { readSessionHeaderResult, type SessionHeader } from "./session-header.ts";
import { isAutoLearnSessionId } from "./session-id-generation.ts";
import type { FileEntry, SessionInfo } from "./session-manager-types.ts";

/** Exported for testing */
export function findMostRecentSession(
	sessionDir: string,
	cwd?: string,
	skip?: (sessionId: string) => boolean,
): string | null {
	const resolvedSessionDir = normalizePath(sessionDir);
	const resolvedCwd = cwd ? resolvePath(cwd) : undefined;
	try {
		return findNewestSessionHeader(resolvedSessionDir, skip, "ignore", { cwd: resolvedCwd })?.path ?? null;
	} catch {
		return null;
	}
}

export function findMostRecentSessionInDirs(
	sessionDirs: string[],
	cwd?: string,
	skip?: (sessionId: string) => boolean,
): string | null {
	let mostRecent: { path: string; mtime: number } | null = null;
	for (const dir of sessionDirs) {
		const sessionPath = findMostRecentSession(dir, cwd, skip);
		if (!sessionPath) continue;
		try {
			const mtime = statSync(sessionPath).mtimeMs;
			if (!mostRecent || mtime > mostRecent.mtime) {
				mostRecent = { path: sessionPath, mtime };
			}
		} catch {
			// Ignore races/deleted files
		}
	}
	return mostRecent?.path ?? null;
}

/**
 * A session file that is a symbolic link where a caller that writes its session reads it: a session's write replaces
 * its file whole (`renameSync`), which would replace the link with a regular file, so such a file is never followed.
 */
export class SessionFileLinkError extends Error {
	readonly path: string;
	constructor(path: string) {
		super(`Session file ${path} is a symbolic link; a session's file is never followed through a link.`);
		this.name = "SessionFileLinkError";
		this.path = path;
	}
}

/**
 * The newest session file in `dir` by modification time, with its header (auto-learn sessions and those `skip` names
 * left out), for a caller that must tell a directory that holds none from one it could not read: a missing directory
 * holds none, and a file removed while it is read, one that is not a regular file and one whose first line is not a
 * session header are passed over. A symbolic link among them is thrown ({@link SessionFileLinkError}) for a caller that
 * writes its session (`links` "refuse"), and read at the path it names for one that only reads (`links` "follow"). Any
 * other failure to read the directory, a candidate header or a file's time is thrown.
 */
export function newestSessionFileIn(
	dir: string,
	skip: ((sessionId: string) => boolean) | undefined,
	links: "refuse" | "follow",
): { path: string; header: SessionHeader } | undefined {
	return findNewestSessionHeader(dir, skip, links);
}

function findNewestSessionHeader(
	dir: string,
	skip: ((sessionId: string) => boolean) | undefined,
	links: "refuse" | "follow" | "ignore",
	bestEffort?: { cwd?: string },
): { path: string; header: SessionHeader } | undefined {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch (error) {
		if (isMissingFileError(error)) return undefined;
		throw error;
	}
	const files = names.flatMap((name) => {
		if (!name.endsWith(".jsonl")) return [];
		const path = join(dir, name);
		try {
			const entry = lstatSync(path, { throwIfNoEntry: false });
			const linked = entry?.isSymbolicLink() === true;
			if (linked && links === "refuse") throw new SessionFileLinkError(path);
			if (linked && links === "ignore") return [];
			const time = linked ? statSync(path, { throwIfNoEntry: false }) : entry;
			return time?.isFile() ? [{ path, mtimeMs: time.mtimeMs, linked }] : [];
		} catch (error) {
			if (!bestEffort) throw error;
			return [];
		}
	});
	files.sort((left, right) => right.mtimeMs - left.mtimeMs);
	for (const { path, linked } of files) {
		let readPath = path;
		if (linked) {
			try {
				readPath = resolve(dir, readlinkSync(path));
			} catch (error) {
				if (bestEffort || isMissingFileError(error)) continue;
				throw error;
			}
		}
		const read = readSessionHeaderResult(readPath);
		if (!read.ok) {
			const passed = read.reason !== "unreadable" || isMissingFileError(read.cause);
			if (bestEffort || passed || (read.cause instanceof BoundedReadError && read.cause.reason === "not_regular"))
				continue;
			throw read.cause;
		}
		if (isAutoLearnSessionId(read.header.id)) continue;
		if (bestEffort?.cwd && !sessionCwdMatches(getSessionHeaderCwd(read.header), bestEffort.cwd)) continue;
		if (skip?.(read.header.id)) continue;
		return { path, header: read.header };
	}
	return undefined;
}

function isMessageWithContent(message: AgentMessage): message is Message {
	return typeof (message as Message).role === "string" && "content" in message;
}

function extractTextContent(message: Message): string {
	const content = message.content;
	if (typeof content === "string") {
		return content;
	}
	return content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join(" ");
}

const MAX_SESSION_SEARCH_TEXT_CHARS = 20_000;

function getMessageActivityTime(entry: SessionMessageEntry): number | undefined {
	const message = entry.message;
	if (!isMessageWithContent(message)) return undefined;
	if (message.role !== "user" && message.role !== "assistant") return undefined;

	const msgTimestamp = (message as { timestamp?: number }).timestamp;
	if (typeof msgTimestamp === "number") {
		return msgTimestamp;
	}

	const t = new Date(entry.timestamp).getTime();
	return Number.isNaN(t) ? undefined : t;
}

async function buildSessionInfo(filePath: string): Promise<SessionInfo | null> {
	try {
		// The header is admitted exactly as the open path admits it: a file whose header id is not a valid session id is not
		// listed, since opening it would be refused.
		if (!readSessionHeaderResult(filePath).ok) return null;
		const stats = await stat(filePath);
		let header: SessionHeader | null = null;
		let messageCount = 0;
		let firstMessage = "";
		let allMessagesText = "";
		let name: string | undefined;
		let lastActivityTime: number | undefined;

		const appendSearchText = (text: string) => {
			if (!text || allMessagesText.length >= MAX_SESSION_SEARCH_TEXT_CHARS) return;
			const prefix = allMessagesText.length === 0 ? "" : " ";
			const remaining = MAX_SESSION_SEARCH_TEXT_CHARS - allMessagesText.length - prefix.length;
			if (remaining <= 0) return;
			allMessagesText += `${prefix}${text.slice(0, remaining)}`;
		};

		const rl = createInterface({
			input: createReadStream(filePath, { encoding: "utf8" }),
			crlfDelay: Infinity,
		});

		for await (const line of rl) {
			const entry = parseSessionEntryLine(line);
			if (!entry) continue;

			if (!header) {
				if (entry.type !== "session") return null;
				header = entry;
				continue;
			}

			// Extract session name (use latest, including explicit clears)
			if (entry.type === "session_info") {
				name = entry.name?.trim() || undefined;
				continue;
			}

			if (entry.type !== "message") continue;
			messageCount++;

			const activityTime = getMessageActivityTime(entry);
			if (typeof activityTime === "number") {
				lastActivityTime = Math.max(lastActivityTime ?? 0, activityTime);
			}

			const message = entry.message;
			if (!isMessageWithContent(message)) continue;
			if (message.role !== "user" && message.role !== "assistant") continue;

			const textContent = extractTextContent(message);
			if (!textContent) continue;

			appendSearchText(textContent);
			if (!firstMessage && message.role === "user") {
				firstMessage = textContent;
			}
		}

		if (!header || isAutoLearnSessionId(header.id)) return null;
		const cwd = typeof header.cwd === "string" ? header.cwd : "";
		const parentSessionPath = header.parentSession;
		const headerTime = typeof header.timestamp === "string" ? new Date(header.timestamp).getTime() : NaN;
		const modified =
			typeof lastActivityTime === "number" && lastActivityTime > 0
				? new Date(lastActivityTime)
				: !Number.isNaN(headerTime)
					? new Date(headerTime)
					: stats.mtime;

		return {
			path: filePath,
			id: header.id,
			cwd,
			name,
			parentSessionPath,
			created: new Date(header.timestamp),
			modified,
			messageCount,
			firstMessage: firstMessage || "(no messages)",
			allMessagesText,
		};
	} catch {
		return null;
	}
}

export type SessionListProgress = (loaded: number, total: number) => void;

const MAX_CONCURRENT_SESSION_INFO_LOADS = 10;

export async function buildSessionInfosWithConcurrency(
	files: string[],
	onLoaded: () => void,
): Promise<(SessionInfo | null)[]> {
	const results: (SessionInfo | null)[] = new Array(files.length).fill(null);
	const inFlight = new Set<Promise<void>>();
	let nextIndex = 0;

	const startNext = (): void => {
		const index = nextIndex++;
		const file = files[index];
		if (!file) return;

		let task: Promise<void>;
		task = buildSessionInfo(file)
			.then((info) => {
				results[index] = info;
			})
			.catch(() => {
				results[index] = null;
			})
			.finally(() => {
				inFlight.delete(task);
				onLoaded();
			});
		inFlight.add(task);
	};

	while (nextIndex < files.length || inFlight.size > 0) {
		while (nextIndex < files.length && inFlight.size < MAX_CONCURRENT_SESSION_INFO_LOADS) {
			startNext();
		}
		if (inFlight.size > 0) {
			await Promise.race(inFlight);
		}
	}

	return results;
}

export async function countSessionFiles(dir: string): Promise<number> {
	if (!existsSync(dir)) return 0;
	try {
		const dirEntries = await readdir(dir);
		return dirEntries.filter((f) => f.endsWith(".jsonl")).length;
	} catch {
		return 0;
	}
}

export async function listSessionsFromDir(
	dir: string,
	onProgress?: SessionListProgress,
	progressOffset = 0,
	progressTotal?: number,
): Promise<SessionInfo[]> {
	const sessions: SessionInfo[] = [];
	if (!existsSync(dir)) {
		return sessions;
	}

	try {
		const dirEntries = await readdir(dir);
		const files = dirEntries.filter((f) => f.endsWith(".jsonl")).map((f) => join(dir, f));
		const total = progressTotal ?? files.length;

		let loaded = 0;
		const results = await buildSessionInfosWithConcurrency(files, () => {
			loaded++;
			onProgress?.(progressOffset + loaded, total);
		});
		for (const info of results) {
			if (info) {
				sessions.push(info);
			}
		}
	} catch {
		// Return empty list on error
	}

	return sessions;
}

/**
 * Entries that require physical persistence before publication. Owner input must be durable before its
 * delivery releases recovery custody, even when the session has no reply yet.
 */
export function requiresSessionFile(entry: FileEntry): boolean {
	if (entry.type === "session") return false;
	return (
		(entry.type === "message" &&
			(entry.ownerInputId !== undefined ||
				entry.message.role === "assistant" ||
				entry.message.role === "bashExecution")) ||
		isSessionLifecycleEntry(entry) ||
		(entry.type === "custom" &&
			(entry.customType === QUEUED_INPUT_CUSTOM_TYPE ||
				entry.customType === "continuous_chat_work_report" ||
				entry.customType === GOAL_STATE_CUSTOM_TYPE ||
				entry.customType === GOAL_OWNER_CORRECTION_CUSTOM_TYPE))
	);
}

/**
 * Every session of `cwd`, newest first (`SessionManager.list`): those in `sessionDir` whose cwd matches when it is a
 * custom directory, else those in the default session directories of `cwd` under `agentDir`.
 */
export async function listCwdSessions(
	cwd: string,
	agentDir: string,
	sessionDir?: string,
	onProgress?: SessionListProgress,
): Promise<SessionInfo[]> {
	const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd, agentDir);
	const defaultDirs = getDefaultSessionDirCandidates(cwd, agentDir);
	const filterCwd = sessionDir !== undefined && !defaultDirs.includes(dir);
	const resolvedCwd = resolvePath(cwd);
	const dirs = sessionDir ? [dir] : defaultDirs;
	const progressCounts = await Promise.all(dirs.map((candidateDir) => countSessionFiles(candidateDir)));
	const progressTotal = progressCounts.reduce((sum, count) => sum + count, 0);
	const allSessions: SessionInfo[] = [];
	let progressOffset = 0;
	for (let i = 0; i < dirs.length; i++) {
		const candidateDir = dirs[i];
		const sessions = (await listSessionsFromDir(candidateDir, onProgress, progressOffset, progressTotal)).filter(
			(session) => !filterCwd || sessionCwdMatches(session.cwd, resolvedCwd),
		);
		progressOffset += progressCounts[i];
		allSessions.push(...sessions);
	}
	allSessions.sort((a, b) => b.modified.getTime() - a.modified.getTime());
	return allSessions;
}

/**
 * Every session under the sessions root `sessionsDir` (each project's directory), or in `customSessionDirOrOnProgress`
 * when it names one directory, newest first (`SessionManager.listAll`); an unreadable root lists none.
 */
export async function listAllSessionFiles(
	sessionsDir: string,
	customSessionDirOrOnProgress?: string | SessionListProgress,
	onProgress?: SessionListProgress,
): Promise<SessionInfo[]> {
	const customSessionDir =
		typeof customSessionDirOrOnProgress === "string" ? normalizePath(customSessionDirOrOnProgress) : undefined;
	const progress = typeof customSessionDirOrOnProgress === "function" ? customSessionDirOrOnProgress : onProgress;
	if (customSessionDir) {
		const sessions = await listSessionsFromDir(customSessionDir, progress);
		sessions.sort((a, b) => b.modified.getTime() - a.modified.getTime());
		return sessions;
	}

	const resolvedSessionsDir = normalizePath(sessionsDir);

	try {
		if (!existsSync(resolvedSessionsDir)) {
			return [];
		}
		const entries = await readdir(resolvedSessionsDir, { withFileTypes: true });
		const dirs = entries.filter((e) => e.isDirectory()).map((e) => join(resolvedSessionsDir, e.name));

		// Count total files first for accurate progress
		let totalFiles = 0;
		const dirFiles: string[][] = [];
		for (const dir of dirs) {
			try {
				const files = (await readdir(dir)).filter((f) => f.endsWith(".jsonl"));
				dirFiles.push(files.map((f) => join(dir, f)));
				totalFiles += files.length;
			} catch {
				dirFiles.push([]);
			}
		}

		// Process all files with progress tracking
		let loaded = 0;
		const sessions: SessionInfo[] = [];
		const allFiles = dirFiles.flat();

		const results = await buildSessionInfosWithConcurrency(allFiles, () => {
			loaded++;
			progress?.(loaded, totalFiles);
		});

		for (const info of results) {
			if (info) {
				sessions.push(info);
			}
		}

		sessions.sort((a, b) => b.modified.getTime() - a.modified.getTime());
		return sessions;
	} catch {
		return [];
	}
}
