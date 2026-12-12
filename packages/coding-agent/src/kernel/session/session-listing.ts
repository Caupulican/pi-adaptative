/** Session discovery and listing: the most recent session lookup, bounded-concurrency session info loading, and the per-directory session file listing. */

import {
	constants,
	type Dirent,
	existsSync,
	lstatSync,
	readdirSync,
	readlinkSync,
	type Stats,
	statSync,
} from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { StreamingLineDecoder } from "@caupulican/pi-ai/streaming-lines";
import type { Message, TextContent } from "@caupulican/pi-ai/types";
import { ignoreMissing, isMissingFileError } from "../storage/atomic-file.ts";
import { BoundedReadError, sameFileVersion } from "../storage/bounded-file.ts";
import type { AgentMessage } from "../types.ts";
import { normalizePath, resolvePath } from "../utils/paths.ts";
import { isRecordObject } from "../utils/value-guards.ts";
import { isSessionLifecycleEntry } from "./lifecycle-ledger.ts";
import { getDefaultSessionDirCandidates, sessionCwdMatches } from "./session-default-dirs.ts";
import {
	GOAL_OWNER_CORRECTION_CUSTOM_TYPE,
	GOAL_STATE_CUSTOM_TYPE,
	QUEUED_INPUT_CUSTOM_TYPE,
	type SessionMessageEntry,
} from "./session-entries.ts";
import { getSessionHeaderCwd, parseSessionEntryLine } from "./session-file-reading.ts";
import { readSessionHeaderFromDescriptor, readSessionHeaderResult, type SessionHeader } from "./session-header.ts";
import { isAutoLearnSessionId } from "./session-id-generation.ts";
import { MAX_SESSION_HEADER_BYTES } from "./session-identity.ts";
import type { FileEntry, SessionInfo } from "./session-manager-types.ts";

/** Explicit directories are searched alone. Only a custom directory can mix working directories. */
export function sessionDirectorySearch(cwd: string, agentDir: string, sessionDir?: string) {
	const dirs = getDefaultSessionDirCandidates(cwd, agentDir);
	if (!sessionDir) return { dirs, filterCwd: undefined };
	const dir = normalizePath(sessionDir);
	return { dirs: [dir] as [string], filterCwd: dirs.includes(dir) ? undefined : cwd };
}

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
		return ignoreMissing(error);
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

const MAX_SESSION_FIRST_MESSAGE_CHARS = 2048;
const MAX_SESSION_SEARCH_TEXT_CHARS = 20_000;
const SESSION_INFO_READ_BUFFER_SIZE = 64 * 1024;
const SESSION_INFO_CACHE_MAX = 2048;
const SESSION_INFO_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const CACHED_SESSION_INFO_BASE_BYTES = 256;
const MAX_SESSION_INFO_READ_ATTEMPTS = 3;
const RACY_MTIME_WINDOW_MS = 1000;
const SESSION_LISTING_READ_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);

interface CachedSessionInfo {
	readonly version: Stats;
	readonly bytes: number;
	readonly info: SessionInfo;
}

const sessionInfoCache = new Map<string, CachedSessionInfo>();
let sessionInfoCacheBytes = 0;

function boundSessionFirstMessage(text: string): string {
	return text.length <= MAX_SESSION_FIRST_MESSAGE_CHARS ? text : text.slice(0, MAX_SESSION_FIRST_MESSAGE_CHARS);
}

function cloneSessionInfo(info: SessionInfo): SessionInfo {
	return {
		...info,
		firstMessage: boundSessionFirstMessage(info.firstMessage),
		created: new Date(info.created.getTime()),
		modified: new Date(info.modified.getTime()),
	};
}

function estimateCachedSessionInfoBytes(filePath: string, info: SessionInfo): number {
	const charCount =
		filePath.length +
		info.path.length +
		info.id.length +
		info.cwd.length +
		(info.name?.length ?? 0) +
		(info.parentSessionPath?.length ?? 0) +
		info.firstMessage.length +
		info.allMessagesText.length;
	return CACHED_SESSION_INFO_BASE_BYTES + charCount * 2;
}

function deleteCachedSessionInfo(filePath: string): void {
	const existing = sessionInfoCache.get(filePath);
	if (!existing) return;
	sessionInfoCache.delete(filePath);
	sessionInfoCacheBytes = Math.max(0, sessionInfoCacheBytes - existing.bytes);
}

function readCachedSessionInfo(filePath: string, version: Stats): SessionInfo | undefined {
	const cached = sessionInfoCache.get(filePath);
	if (!cached) return undefined;
	if (!sameFileVersion(cached.version, version)) {
		deleteCachedSessionInfo(filePath);
		return undefined;
	}
	sessionInfoCache.delete(filePath);
	sessionInfoCache.set(filePath, cached);
	return cloneSessionInfo(cached.info);
}

function writeCachedSessionInfo(filePath: string, version: Stats, info: SessionInfo): void {
	if (Date.now() - version.mtimeMs <= RACY_MTIME_WINDOW_MS) return;
	const cachedInfo = cloneSessionInfo(info);
	const bytes = estimateCachedSessionInfoBytes(filePath, cachedInfo);
	if (bytes > SESSION_INFO_CACHE_MAX_BYTES) {
		deleteCachedSessionInfo(filePath);
		return;
	}
	deleteCachedSessionInfo(filePath);
	while (
		sessionInfoCache.size >= SESSION_INFO_CACHE_MAX ||
		(sessionInfoCache.size > 0 && sessionInfoCacheBytes + bytes > SESSION_INFO_CACHE_MAX_BYTES)
	) {
		const oldest = sessionInfoCache.keys().next().value;
		if (oldest === undefined) break;
		deleteCachedSessionInfo(oldest);
	}
	sessionInfoCache.set(filePath, {
		version,
		bytes,
		info: cachedInfo,
	});
	sessionInfoCacheBytes += bytes;
}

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
	for (let attempt = 0; attempt < MAX_SESSION_INFO_READ_ATTEMPTS; attempt++) {
		let handle: Awaited<ReturnType<typeof open>> | undefined;
		try {
			const pathBefore = await lstat(filePath);
			// Non-regular entries (FIFOs, sockets, directories, symlinks) must not be opened or followed.
			if (!pathBefore.isFile() || pathBefore.isSymbolicLink()) return null;
			handle = await open(filePath, SESSION_LISTING_READ_FLAGS);
			const stats = await handle.stat();
			if (!stats.isFile() || stats.isSymbolicLink()) return null;
			if (!sameFileVersion(pathBefore, stats)) continue;
			const cached = readCachedSessionInfo(filePath, stats);
			if (cached) return cached;

			// The header is admitted exactly as the open path admits it: a file whose header id is not a valid session id is not
			// listed, since opening it would be refused.
			const headerResult = readSessionHeaderFromDescriptor(handle.fd, MAX_SESSION_HEADER_BYTES);
			if (!headerResult.ok) return null;
			const header = headerResult.header;
			if (isAutoLearnSessionId(header.id)) return null;

			let messageCount = 0;
			let firstMessage = "";
			let allMessagesText = "";
			let name: string | undefined;
			let lastActivityTime: number | undefined;
			let sawHeaderLine = false;

			const appendSearchText = (text: string) => {
				if (!text || allMessagesText.length >= MAX_SESSION_SEARCH_TEXT_CHARS) return;
				const prefix = allMessagesText.length === 0 ? "" : " ";
				const remaining = MAX_SESSION_SEARCH_TEXT_CHARS - allMessagesText.length - prefix.length;
				if (remaining <= 0) return;
				allMessagesText += `${prefix}${text.slice(0, remaining)}`;
			};

			const processLine = (rawLine: string): void => {
				const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
				if (!sawHeaderLine) {
					if (!line.trim()) return;
					sawHeaderLine = true;
					return;
				}
				const entry = parseSessionEntryLine(line);
				if (!isRecordObject(entry)) return;

				if (entry.type === "session_info") {
					name = entry.name?.trim() || undefined;
					return;
				}
				if (entry.type !== "message") return;
				const message = entry.message;
				if (!message || typeof message !== "object" || typeof (message as { role?: unknown }).role !== "string") {
					return;
				}
				messageCount++;

				const activityTime = getMessageActivityTime(entry);
				if (typeof activityTime === "number") {
					lastActivityTime = Math.max(lastActivityTime ?? 0, activityTime);
				}

				if (firstMessage && allMessagesText.length >= MAX_SESSION_SEARCH_TEXT_CHARS) return;
				if (!isMessageWithContent(message)) return;
				if (message.role !== "user" && message.role !== "assistant") return;

				const textContent = extractTextContent(message);
				if (!textContent) return;

				appendSearchText(textContent);
				if (!firstMessage && message.role === "user") {
					firstMessage = boundSessionFirstMessage(textContent);
				}
			};

			const buffer = Buffer.allocUnsafe(Math.min(SESSION_INFO_READ_BUFFER_SIZE, Math.max(1, stats.size)));
			const decoder = new StringDecoder("utf8");
			let position = 0;
			const lines = new StreamingLineDecoder(Math.max(1, stats.size), { lineEndings: "lf" });
			while (position < stats.size) {
				const { bytesRead } = await handle.read(
					buffer,
					0,
					Math.min(buffer.length, stats.size - position),
					position,
				);
				if (bytesRead === 0) break;
				position += bytesRead;
				for (const line of lines.push(decoder.write(buffer.subarray(0, bytesRead)))) processLine(line);
			}
			for (const line of lines.push(decoder.end())) processLine(line);
			const tail = lines.finish();
			if (tail !== undefined) processLine(tail);

			const [openedAfter, pathAfter] = await Promise.all([handle.stat(), lstat(filePath)]);
			const stable =
				openedAfter.isFile() &&
				!openedAfter.isSymbolicLink() &&
				pathAfter.isFile() &&
				!pathAfter.isSymbolicLink() &&
				sameFileVersion(stats, openedAfter) &&
				sameFileVersion(pathBefore, pathAfter);
			if (!stable && attempt + 1 < MAX_SESSION_INFO_READ_ATTEMPTS) {
				continue;
			}

			const cwd = typeof header.cwd === "string" ? header.cwd : "";
			const parentSessionPath = header.parentSession;
			const headerTime = typeof header.timestamp === "string" ? new Date(header.timestamp).getTime() : NaN;
			const modified =
				typeof lastActivityTime === "number" && lastActivityTime > 0
					? new Date(lastActivityTime)
					: !Number.isNaN(headerTime)
						? new Date(headerTime)
						: stats.mtime;

			const info: SessionInfo = {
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
			if (stable) {
				writeCachedSessionInfo(filePath, stats, info);
			}
			return info;
		} catch (error) {
			if (isMissingFileError(error)) {
				deleteCachedSessionInfo(filePath);
			}
			return null;
		} finally {
			await handle?.close().catch(() => {});
		}
	}
	return null;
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

function isSessionFileCandidate(entry: Dirent): boolean {
	return (
		entry.name.endsWith(".jsonl") &&
		!entry.isSymbolicLink() &&
		!entry.isDirectory() &&
		!entry.isFIFO() &&
		!entry.isSocket() &&
		!entry.isBlockDevice() &&
		!entry.isCharacterDevice()
	);
}

async function enumerateSessionCandidateFiles(dir: string): Promise<string[]> {
	if (!existsSync(dir)) return [];
	try {
		const dirEntries = await readdir(dir, { withFileTypes: true });
		return dirEntries.filter(isSessionFileCandidate).map((entry) => join(dir, entry.name));
	} catch {
		return [];
	}
}

export async function countSessionFiles(dir: string): Promise<number> {
	return (await enumerateSessionCandidateFiles(dir)).length;
}

export async function listSessionsFromDir(
	dir: string,
	onProgress?: SessionListProgress,
	progressOffset = 0,
	progressTotal?: number,
): Promise<SessionInfo[]> {
	const sessions: SessionInfo[] = [];
	const files = await enumerateSessionCandidateFiles(dir);
	if (files.length === 0) {
		return sessions;
	}

	try {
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
	const { dirs, filterCwd } = sessionDirectorySearch(cwd, agentDir, sessionDir);
	const resolvedCwd = filterCwd === undefined ? undefined : resolvePath(filterCwd);
	const progressCounts = await Promise.all(dirs.map((candidateDir) => countSessionFiles(candidateDir)));
	const progressTotal = progressCounts.reduce((sum, count) => sum + count, 0);
	const allSessions: SessionInfo[] = [];
	let progressOffset = 0;
	for (let i = 0; i < dirs.length; i++) {
		const candidateDir = dirs[i];
		const sessions = (await listSessionsFromDir(candidateDir, onProgress, progressOffset, progressTotal)).filter(
			(session) => !resolvedCwd || sessionCwdMatches(session.cwd, resolvedCwd),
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
		const dirFiles = await Promise.all(dirs.map((dir) => enumerateSessionCandidateFiles(dir)));

		// Process all files with progress tracking
		let loaded = 0;
		const sessions: SessionInfo[] = [];
		const allFiles = dirFiles.flat();
		const totalFiles = allFiles.length;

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
