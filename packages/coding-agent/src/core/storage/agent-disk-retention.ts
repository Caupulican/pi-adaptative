/** Prunes rebuildable transform files, expired work runs, orphaned cowork run artifacts, and stale state logs/backups. */

import { lstat, opendir, readFile, rm, unlink } from "node:fs/promises";
import { createConnection } from "node:net";
import { join, sep } from "node:path";
import { stateDir } from "../../kernel/storage/paths.ts";
import { getWorkRoot, isPortablePathSegment, pruneWorkTenant } from "../../utils/work-directory.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const lastTransformSweep = new Map<string, number>();
const AGE_ONLY = { maxRuns: Infinity, maxTotalBytes: Infinity, maxScannedEntries: 0 };

type FileEntry = { path: string; mtimeMs: number; size: number };

async function pruneFilesByBudget(
	files: FileEntry[],
	now: number,
	maxAgeMs: number,
	maxFiles: number,
	maxBytes: number,
): Promise<void> {
	files.sort((left, right) => right.mtimeMs - left.mtimeMs);
	let retained = 0;
	let bytes = 0;
	for (const file of files) {
		if (now - file.mtimeMs <= maxAgeMs && retained < maxFiles && bytes + file.size <= maxBytes) {
			retained++;
			bytes += file.size;
			continue;
		}
		// Changed files may have been replaced concurrently after inspection.
		const current = await lstat(file.path).catch(() => undefined);
		if (current?.isFile() && current.mtimeMs === file.mtimeMs && current.size === file.size)
			await unlink(file.path).catch(() => undefined);
	}
}

export function scheduleTransformCacheRetention(dir: string, now = Date.now()): Promise<void> | undefined {
	const last = lastTransformSweep.get(dir);
	if (last !== undefined && now - last < DAY_MS) return;
	return new Promise<void>((resolve) => setImmediate(resolve).unref())
		.then(() => pruneTransformCache(dir, now))
		.catch(() => undefined);
}

async function pruneTransformCache(dir: string, now: number): Promise<void> {
	if (!(await lstat(dir).catch(() => undefined))?.isDirectory()) return;
	const last = lastTransformSweep.get(dir);
	if (last !== undefined && now - last < DAY_MS) return;
	lastTransformSweep.set(dir, now);
	const files: FileEntry[] = [];
	// shortcut: cap metadata work per idle pass, add a saved scan cursor if oversized caches recur.
	let scanned = 0;
	for await (const entry of await opendir(dir)) {
		if (++scanned > 8_192) break;
		if (!entry.isFile()) continue;
		const path = join(dir, entry.name);
		const row = await lstat(path).catch(() => undefined);
		if (row?.isFile()) files.push({ path, mtimeMs: row.mtimeMs, size: row.size });
	}
	await pruneFilesByBudget(files, now, 14 * DAY_MS, 512, 32 * 1024 * 1024);
}

function isPidAlive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return Boolean(error && typeof error === "object" && "code" in error && error.code === "EPERM");
	}
}

function isStaleUnixSocket(socketPath: string): Promise<boolean> {
	return new Promise<boolean>((resolve) => {
		let settled = false;
		const finish = (stale: boolean): void => {
			if (settled) return;
			settled = true;
			socket.destroy();
			resolve(stale);
		};
		const socket = createConnection({ path: socketPath });
		socket.setTimeout(250, () => finish(false));
		socket.once("connect", () => finish(false));
		socket.once("error", (e: NodeJS.ErrnoException) => finish(e.code === "ECONNREFUSED" || e.code === "ENOENT"));
	});
}

async function hasLiveCoworkArtifact(dir: string): Promise<boolean> {
	let scanned = 0;
	for await (const entry of await opendir(dir).catch(() => [])) {
		if (++scanned > 64) return true;
		const path = join(dir, entry.name);
		const info = await lstat(path).catch(() => undefined);
		if (!info) continue;
		if (info.isSocket() && !(await isStaleUnixSocket(path))) return true;
		if (info.isFile() && (entry.name === "pid" || entry.name.endsWith(".pid"))) {
			if (isPidAlive(Number.parseInt((await readFile(path, "utf8").catch(() => "")).trim(), 10))) return true;
		}
	}
	return false;
}

async function pruneOrphanedCoworkRunArtifacts(agentDir: string, now: number): Promise<void> {
	const runDir = join(agentDir, "run");
	const rootStat = await lstat(runDir).catch(() => undefined);
	if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) return;
	let scanned = 0;
	for await (const entry of await opendir(runDir)) {
		if (++scanned > 64) break;
		if (!entry.name.startsWith("cowork-")) continue;
		const target = join(runDir, entry.name);
		const info = await lstat(target).catch(() => undefined);
		if (!info || info.isSymbolicLink()) continue;
		if (info.isSocket() && now - info.mtimeMs >= 60_000 && (await isStaleUnixSocket(target))) {
			await unlink(target).catch(() => undefined);
		} else if (info.isDirectory() && now - info.mtimeMs >= DAY_MS && !(await hasLiveCoworkArtifact(target))) {
			await rm(target, { recursive: true, force: true }).catch(() => undefined);
		}
	}
}

async function pruneOversizedStateLogsAndBackups(agentDir: string, now: number): Promise<void> {
	const root = stateDir(agentDir);
	const rootStat = await lstat(root).catch(() => undefined);
	if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) return;
	const backupsDir = `${join(root, "backups")}${sep}`;
	const backups: FileEntry[] = [];
	const collect = async (dir: string, depth: number, budget: { left: number }): Promise<void> => {
		if (depth > 2 || budget.left <= 0) return;
		for await (const entry of await opendir(dir).catch(() => [])) {
			if (budget.left-- <= 0) break;
			const path = join(dir, entry.name);
			const info = await lstat(path).catch(() => undefined);
			if (!info || info.isSymbolicLink()) continue;
			if (info.isDirectory()) {
				await collect(path, depth + 1, budget);
				continue;
			}
			if (!info.isFile()) continue;
			if (path.startsWith(backupsDir)) {
				backups.push({ path, mtimeMs: info.mtimeMs, size: info.size });
			} else if (
				(/\.(?:bak|old|tmp)$/.test(entry.name) && now - info.mtimeMs > 14 * DAY_MS) ||
				(entry.name.endsWith(".log") && (now - info.mtimeMs > 14 * DAY_MS || info.size > 64 * 1024 * 1024))
			) {
				await unlink(path).catch(() => undefined);
			}
		}
	};
	await collect(root, 0, { left: 256 });
	await pruneFilesByBudget(backups, now, 30 * DAY_MS, 64, 64 * 1024 * 1024);
}

export function pruneInactiveRuntimeGenerations(agentDir: string, options?: { now?: number; maxRuns?: number }): void {
	pruneWorkTenant(agentDir, "runtime", "generations", {
		...AGE_ONLY,
		maxAgeMs: DAY_MS,
		maxRuns: options?.maxRuns ?? 1,
		now: options?.now,
	});
}

export async function pruneExpiredAgentWork(agentDir: string, now: number): Promise<void> {
	pruneInactiveRuntimeGenerations(agentDir, { now });
	const workRoot = getWorkRoot(agentDir);
	if ((await lstat(workRoot).catch(() => undefined))?.isDirectory()) {
		let categories = 0;
		for await (const category of await opendir(workRoot)) {
			if (++categories > 32) break;
			if (!category.isDirectory() || !isPortablePathSegment(category.name)) continue;
			if (category.name === "runtime" || category.name === "context") continue;
			let tenants = 0;
			for await (const tenant of await opendir(join(workRoot, category.name)).catch(() => [])) {
				if (++tenants > 64) break;
				if (tenant.isDirectory() && isPortablePathSegment(tenant.name))
					pruneWorkTenant(agentDir, category.name, tenant.name, { ...AGE_ONLY, maxAgeMs: 14 * DAY_MS, now });
			}
		}
	}
	await pruneOrphanedCoworkRunArtifacts(agentDir, now).catch(() => undefined);
	await pruneOversizedStateLogsAndBackups(agentDir, now).catch(() => undefined);
}
