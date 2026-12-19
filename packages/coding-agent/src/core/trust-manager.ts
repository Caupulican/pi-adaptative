import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isWorkerSession } from "../kernel/boundary-ports.ts";
import { canonicalizePath, resolvePath } from "../utils/paths.ts";
import { stripBom } from "../utils/text.ts";
import { stateFile } from "./storage/agent-paths.ts";
import { CONFIG_DIR_NAME } from "./storage/runtime-config.ts";
import { acquireFileLockSync, LOW_LATENCY_FILE_LOCK_OPTIONS, writeFileAtomicSync } from "./util/atomic-file.ts";
import { isRecordObject } from "./util/value-guards.ts";

export type ProjectTrustDecision = boolean | null;

export const TRUST_FILE = "trust.json";
type TrustFile = Record<string, ProjectTrustDecision | undefined>;

const CONTEXT_FILE_NAMES = ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD", "GEMINI.md", "GEMINI.MD"];

function normalizeCwd(cwd: string): string {
	return canonicalizePath(resolvePath(cwd));
}

/** Only a new store may start empty. A failed read, including disappearance after the check, never does. */
export function readTrustFile(path: string, missing?: TrustFile): TrustFile | undefined {
	if (!existsSync(path)) return missing;

	let parsed: unknown;
	try {
		parsed = JSON.parse(stripBom(readFileSync(path, "utf-8")));
	} catch {
		return undefined;
	}

	if (!isRecordObject(parsed)) {
		throw new Error(`Invalid trust store ${path}: expected an object`);
	}

	const data: TrustFile = {};
	for (const [key, value] of Object.entries(parsed)) {
		if (value !== true && value !== false && value !== null) {
			throw new Error(`Invalid trust store ${path}: value for ${JSON.stringify(key)} must be true, false, or null`);
		}
		data[key] = value;
	}
	return data;
}

export function writeTrustFile(path: string, data: TrustFile): void {
	const sorted: TrustFile = {};
	for (const key of Object.keys(data).sort()) {
		const value = data[key];
		if (value === true || value === false || value === null) {
			sorted[key] = value;
		}
	}
	writeFileAtomicSync(path, `${JSON.stringify(sorted, null, 2)}\n`);
}

function withTrustFileLock<T>(path: string, fn: () => T): T {
	const release = acquireFileLockSync(path, LOW_LATENCY_FILE_LOCK_OPTIONS);
	try {
		return fn();
	} finally {
		release();
	}
}

export function hasProjectTrustInputs(cwd: string): boolean {
	let currentDir = resolvePath(cwd);
	if (existsSync(join(currentDir, CONFIG_DIR_NAME))) {
		return true;
	}

	const root = resolve("/");
	while (true) {
		for (const filename of CONTEXT_FILE_NAMES) {
			if (existsSync(join(currentDir, filename))) {
				return true;
			}
		}
		if (existsSync(join(currentDir, ".agents", "skills"))) {
			return true;
		}

		if (currentDir === root) {
			return false;
		}

		const parentDir = resolve(currentDir, "..");
		if (parentDir === currentDir) {
			return false;
		}
		currentDir = parentDir;
	}
}

/**
 * Whether a project's own settings, instructions and extensions load: a saved /trust decision wins, then the
 * user's default (trusted). A folder with nothing project-owned in it has nothing to trust.
 */
export function resolveProjectTrust(
	cwd: string,
	store: ProjectTrustStore,
	defaultMode: "trusted" | "untrusted",
): boolean {
	if (!hasProjectTrustInputs(cwd)) return true;
	return store.get(cwd) ?? defaultMode === "trusted";
}

export class ProjectTrustStore {
	private trustPath: string;
	private readonly readOnly: boolean;

	constructor(agentDir: string, options?: { readOnly?: boolean }) {
		// Machine-persisted trust decisions -- state/, not the agentDir root.
		this.trustPath = stateFile(resolvePath(agentDir), TRUST_FILE);
		this.readOnly = options?.readOnly ?? isWorkerSession();
	}

	get(cwd: string): ProjectTrustDecision {
		const read = () => {
			const value = readTrustFile(this.trustPath)?.[normalizeCwd(cwd)];
			return value === true || value === false ? value : null;
		};
		// Atomic publication lets workers read without creating a lockfile or state directory.
		return this.readOnly ? read() : withTrustFileLock(this.trustPath, read);
	}

	set(cwd: string, decision: ProjectTrustDecision): void {
		if (this.readOnly) return;
		withTrustFileLock(this.trustPath, () => {
			const data = readTrustFile(this.trustPath, {});
			if (!data) return;
			const key = normalizeCwd(cwd);
			if (decision === null) {
				delete data[key];
			} else {
				data[key] = decision;
			}
			writeTrustFile(this.trustPath, data);
		});
	}
}
