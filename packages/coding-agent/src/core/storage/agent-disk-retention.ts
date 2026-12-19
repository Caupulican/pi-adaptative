/** Prunes rebuildable transform files and expired work runs through their existing owners. */

import { lstat, opendir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { getWorkRoot, isPortablePathSegment, pruneWorkTenant } from "../../utils/work-directory.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const lastTransformSweep = new Map<string, number>();
const MAX_TRANSFORM_FILES = 512;
const MAX_TRANSFORM_BYTES = 32 * 1024 * 1024;

export function scheduleTransformCacheRetention(dir: string, now = Date.now()): Promise<void> | undefined {
	const last = lastTransformSweep.get(dir);
	if (last !== undefined && now - last < DAY_MS) return;
	return new Promise<void>((resolve) => {
		setImmediate(resolve).unref();
	})
		.then(() => pruneTransformCache(dir, now))
		.catch(() => undefined);
}

async function pruneTransformCache(dir: string, now: number): Promise<void> {
	if (!(await lstat(dir).catch(() => undefined))?.isDirectory()) return;
	const last = lastTransformSweep.get(dir);
	if (last !== undefined && now - last < DAY_MS) return;
	lastTransformSweep.set(dir, now);
	const files: { path: string; mtimeMs: number; size: number }[] = [];
	// shortcut: cap metadata work per idle pass, add a saved scan cursor if oversized caches recur.
	let scanned = 0;
	for await (const entry of await opendir(dir)) {
		if (++scanned > 8_192) break;
		if (!entry.isFile()) continue;
		const path = join(dir, entry.name);
		const row = await lstat(path).catch(() => undefined);
		if (row?.isFile()) files.push({ path, mtimeMs: row.mtimeMs, size: row.size });
	}
	files.sort((left, right) => right.mtimeMs - left.mtimeMs);
	let retained = 0;
	let bytes = 0;
	for (const file of files) {
		if (
			now - file.mtimeMs <= 14 * DAY_MS &&
			retained < MAX_TRANSFORM_FILES &&
			bytes + file.size <= MAX_TRANSFORM_BYTES
		) {
			retained++;
			bytes += file.size;
			continue;
		}
		// Changed files may have been replaced by a concurrent transform after they were inspected.
		const current = await lstat(file.path).catch(() => undefined);
		if (current?.isFile() && current.mtimeMs === file.mtimeMs && current.size === file.size)
			await unlink(file.path).catch(() => undefined);
	}
}

const AGE_ONLY = { maxRuns: Infinity, maxTotalBytes: Infinity, maxScannedEntries: 0 };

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
	const builds = join(getWorkRoot(agentDir), "builds");
	if (!(await lstat(builds).catch(() => undefined))?.isDirectory()) return;
	let scanned = 0;
	for await (const tenant of await opendir(builds)) {
		if (++scanned > 64) break;
		if (tenant.isDirectory() && isPortablePathSegment(tenant.name))
			pruneWorkTenant(agentDir, "builds", tenant.name, { ...AGE_ONLY, maxAgeMs: 14 * DAY_MS, now });
	}
}
