/**
 * Tamper detection and attribution for the harness write-protected set.
 *
 * The structural `write`/`edit` tools refuse harness resources (skills, extensions, prompts, profiles, hooks,
 * git config, ...). A worker's `bash`, `python` and `run_process` are host-trust boundaries by design: a shell
 * redirect reaches any file the OS account can write, and no sandbox is available to close that. This module
 * does not try to: it never refuses and never reverts. It fingerprints the protected set (exact path identity,
 * bounded in entry count and depth) around each process-tool call and again across the whole run, and records
 * every change as a finding that names the worker, the path and the before/after fingerprints. The parent
 * receives the findings through the worker claim (blockers, parent review required), so a change the structural
 * boundary could not stop is still seen, attributed and reviewable.
 *
 * What is NOT watched, on purpose: stores the host itself writes continuously (`state/`, `cache/`, `work/`,
 * `sessions/`, `memory/`, ...) and credential/memory files the host rewrites (`auth.json`, `MEMORY.md`,
 * `USER.md`). A baseline over those would flag every check. They stay covered by the structural read/write
 * denials only. A finding says a protected path changed while this worker's command (or run) was in progress;
 * it is evidence for review, not proof of authorship, because the root or another worker may also have written. A host
 * change is discounted only when the bounded transition journal proves the exact path identity chain; timing overlap alone
 * is never attribution.
 */

import { readdirSync } from "node:fs";
import path from "node:path";
import type { WorkerHostFinding } from "../../kernel/autonomy-contracts.ts";
import {
	hostExplainsFileChange,
	hostFileIdentity,
	hostWatchedPathIdentity,
} from "../../utils/host-write-transition.ts";
import {
	AGENT_ROOT_DIRECTORY_NAMES,
	AGENT_ROOT_FILE_NAMES,
	BOTS_DIR_NAME,
	COLLABORATION_DIR_NAME,
	configFile,
	HARNESS_LOG_ROOT_NAME,
	hostTransitionsFile,
	remoteDir,
} from "../storage/agent-paths.ts";
import { quotedSpan } from "../util/bounded-line.ts";
import { hostFinding } from "./host-findings.ts";
import { getHarnessWriteProtectedPaths, projectLaneSettingsPath } from "./lane-private-paths.ts";

/**
 * The link's files a process tool could silently rewrite: this machine's identity, the hub's config, every joined
 * machine's secret, the joins and the link settings. Fingerprinted by name, so the churn inside `remote/` is not.
 */
const WATCHED_REMOTE_FILE_NAMES: readonly string[] = [
	"identity.json",
	"machines.json",
	"joins.json",
	"settings.json",
	"hub.json",
];

/** Agent-root entries the host writes during normal operation; fingerprinting them would only produce noise. */
const HOST_WRITTEN_AGENT_ROOT_ENTRIES: ReadonlySet<string> = new Set<string>([
	"state",
	"cache",
	"work",
	"sessions",
	"memory",
	"okf-memory",
	"runtimes",
	"models",
	"npm",
	"git",
	"worktrees",
	"channels",
	// A bot's home (profile, session files, host lock) is written by the host while a bot runs.
	BOTS_DIR_NAME,
	// The link's directory is watched file by file (see WATCHED_REMOTE_FILE_NAMES): its job stores, chats, host lock and
	// link state churn while any lane runs.
	"remote",
	// The harness's own log and the collaboration backend's managed config are written by the host while any lane runs.
	HARNESS_LOG_ROOT_NAME,
	COLLABORATION_DIR_NAME,
	"auth.json",
	"MEMORY.md",
	"USER.md",
]);

const MAX_ENTRIES = 2_048;
const MAX_DEPTH = 8;
const MAX_FINDINGS = 24;

/**
 * The write-protected set minus what the host itself writes: the configuration and executable surface a process
 * tool could silently rewrite (skills, extensions, prompts, profiles, bin, root config files, project `.pi`
 * files, `.husky`, `.git/config`, `.git/hooks`).
 */
export function protectedPathScope(cwd: string, agentDir: string) {
	const excluded = new Set(
		[...AGENT_ROOT_FILE_NAMES, ...AGENT_ROOT_DIRECTORY_NAMES]
			.filter((name) => HOST_WRITTEN_AGENT_ROOT_ENTRIES.has(name))
			.map((name) => path.join(agentDir, name)),
	);
	const linkFiles = WATCHED_REMOTE_FILE_NAMES.map((name) => path.join(remoteDir(agentDir), name));
	const roots = [
		...getHarnessWriteProtectedPaths(cwd, agentDir).filter((entry) => !excluded.has(entry)),
		...linkFiles,
	];
	const explained = [configFile(agentDir, "settings.json"), projectLaneSettingsPath(cwd), ...linkFiles];
	return {
		paths: roots.map((entry) => path.resolve(entry)),
		explained: new Set(explained.map((entry) => path.resolve(entry))),
		hostJournal: hostTransitionsFile(agentDir),
	};
}

export interface ProtectedPathFinding {
	/** Worker the finding is attributed to (observed while this worker's command or run was in progress). */
	readonly workerId: string;
	readonly path: string;
	/** Fingerprint before: `absent`, exact watched file/directory identity, or symlink identity and target. */
	readonly before: string;
	readonly after: string;
	/** `command`: changed between the start and end of one process-tool call. `run`: changed since the worker started. */
	readonly scope: "command" | "run";
}

type Fingerprints = Map<string, string>;

function fingerprintOf(target: string, explained: ReadonlySet<string>): string {
	if (explained.has(path.resolve(target))) {
		const exact = hostFileIdentity(target);
		if (exact !== undefined) return exact;
	}
	return hostWatchedPathIdentity(target) ?? "absent";
}

/** Bounded, deterministic depth-first fingerprint of every watched root. Returns whether the bound cut it short. */
function fingerprint(
	roots: readonly string[],
	explained: ReadonlySet<string>,
): { entries: Fingerprints; truncated: boolean } {
	const entries: Fingerprints = new Map();
	let truncated = false;
	const visit = (target: string, depth: number): void => {
		if (entries.size >= MAX_ENTRIES) {
			truncated = true;
			return;
		}
		const print = fingerprintOf(target, explained);
		entries.set(target, print);
		if (!print.startsWith("dir:")) return;
		if (depth >= MAX_DEPTH) {
			truncated = true;
			return;
		}
		let names: string[];
		try {
			names = readdirSync(target).sort();
		} catch {
			return;
		}
		for (const name of names) visit(path.join(target, name), depth + 1);
	};
	for (const root of roots) visit(root, 0);
	return { entries, truncated };
}

function changesBetween(before: Fingerprints, after: Fingerprints): { path: string; before: string; after: string }[] {
	const changes: { path: string; before: string; after: string }[] = [];
	for (const [target, was] of before) {
		const now = after.get(target) ?? "absent";
		if (was !== now) changes.push({ path: target, before: was, after: now });
	}
	for (const [target, now] of after) {
		if (!before.has(target)) changes.push({ path: target, before: "absent", after: now });
	}
	return changes;
}

export class ProtectedPathWatch {
	private readonly workerId: string;
	private readonly scope: ReturnType<typeof protectedPathScope>;
	private readonly recorded: ProtectedPathFinding[] = [];
	private readonly seen = new Set<string>();
	private omitted = 0;
	private readonly runBaseline: Fingerprints;
	private readonly runBaselineAt: number;
	private coverage: "within_bounds" | "truncated" | "reported" = "within_bounds";

	constructor(workerId: string, cwd: string, agentDir: string) {
		this.workerId = workerId;
		this.scope = protectedPathScope(cwd, agentDir);
		this.runBaselineAt = Date.now();
		this.runBaseline = this.snapshot();
	}

	private snapshot(): Fingerprints {
		const { entries, truncated } = fingerprint(this.scope.paths, this.scope.explained);
		if (truncated && this.coverage === "within_bounds") this.coverage = "truncated";
		return entries;
	}

	private record(change: { path: string; before: string; after: string }, scope: ProtectedPathFinding["scope"]): void {
		const key = `${scope}\0${change.path}`;
		if (this.seen.has(key)) return;
		this.seen.add(key);
		if (this.recorded.length >= MAX_FINDINGS) {
			this.omitted += 1;
			return;
		}
		this.recorded.push({ workerId: this.workerId, scope, ...change });
	}

	/**
	 * Run one process-tool call between two snapshots. A change in between is recorded against this worker's
	 * command; the call's own result and error always pass through untouched, and a failure to fingerprint can
	 * never fail the call.
	 */
	async guard<T>(run: () => Promise<T>): Promise<T> {
		let before: Fingerprints | undefined;
		const startedAt = Date.now();
		try {
			before = this.snapshot();
		} catch {
			before = undefined;
		}
		try {
			return await run();
		} finally {
			if (before) this.recordChanges(before, startedAt, "command");
		}
	}

	/** A command failure must survive a failed snapshot. The run also covers changes between commands. */
	private recordChanges(before: Fingerprints, from: number, scope: ProtectedPathFinding["scope"]): void {
		try {
			const reported = scope === "run" ? new Set(this.recorded.map((finding) => finding.path)) : undefined;
			const to = Date.now();
			for (const change of changesBetween(before, this.snapshot())) {
				if (reported?.has(change.path)) continue;
				if (!hostExplainsFileChange(change.path, change.before, change.after, from, to, this.scope.hostJournal))
					this.record(change, scope);
			}
		} catch {
			// Observation is best effort. Preserve all earlier findings.
		}
	}

	/**
	 * The end-of-run comparison against the lane-start baseline, which also catches a change made by a process
	 * the worker left running between calls. Returns every finding recorded so far (command and run scopes).
	 */
	finishFindings(warn: (message: string) => void): WorkerHostFinding[] {
		this.recordChanges(this.runBaseline, this.runBaselineAt, "run");
		// A bounded observation is a coverage warning. Only observed changes enter the review gate.
		if (this.coverage === "truncated") {
			this.coverage = "reported";
			try {
				warn(`Worker ${this.workerId} reached a protected-path snapshot limit. Some paths were not checked.`);
			} catch {
				// A disposed warning sink cannot prevent a claim from carrying its observed findings.
			}
		}
		const findings = this.recorded.map((finding) =>
			hostFinding(
				"protected_path",
				`${quotedSpan(finding.path)} (${finding.before} -> ${finding.after}) changed while worker ${finding.workerId}'s ${finding.scope === "command" ? "command was running" : "run was in progress"}. A process tool can write harness files the structural write tool refuses: review it and revert it if unintended. Not proof of authorship; the root or another worker may also have written.`,
			),
		);
		if (this.omitted > 0) {
			findings.push(hostFinding("protected_path", `${this.omitted} further protected-path change(s) not listed.`));
		}
		return findings;
	}
}
