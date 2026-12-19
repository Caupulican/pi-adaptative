/**
 * The environment one in-process worker's commands run in.
 *
 * A worker is zero-footprint: its shell leaves nothing behind outside its own scope and holds none of
 * the owner's secrets. Three structural guarantees live here instead of in a prompt:
 * - scratch: TMPDIR/TMP/TEMP (and the explainer output directory) point at a per-worker directory inside
 *   the leased process scratch run, removed when the worker's tool surface is disposed;
 * - secrets: variables whose name marks them as a credential never reach a worker's commands (a command's
 *   output reaches the transcript, so a secret in its environment is one `env` away from the model);
 * - ownership: every command carries a per-run marker, inherited by every descendant including processes
 *   that re-parent to init after a double fork, so disposal can find and end exactly this worker's tree.
 * The session role and parent pid are exported too, so a `pi` started from a worker's shell is itself a
 * worker (cooperative attribution; an OS-level sandbox is the structural fix for a process that unsets them).
 * Git commits a worker makes carry the worker as their committer (environment only, never git config), so
 * delivery history always shows who committed.
 */

import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PI_SESSION_ROLE_ENV } from "../../kernel/boundary-ports.ts";
import { PI_PARENT_PID_ENV } from "../../kernel/process-identity.ts";
import { killTreeNow } from "../../kernel/reliability/process-tree.ts";
import type { BashSpawnHook } from "../../kernel/tool-catalog-port.ts";
import { boundedLine, boundedText, quotedSpan } from "../util/bounded-line.ts";
import { createProcessScratchDirectory, removeProcessScratchDirectory } from "../util/process-scratch.ts";
import { sanitizeWorkerLabel, WORKER_LABEL_ENV, workerCommitterEnvironment } from "./worker-git-identity.ts";

/** Per-run ownership marker exported to every command a worker runs. */
export const WORKER_RUN_MARKER_ENV = "PI_WORKER_RUN";
/** Directory the explainer skills write their artifacts into; inside the worker's scratch directory. */
export const WORKER_EXPLAINERS_DIR_ENV = "PI_EXPLAINERS_DIR";
export { WORKER_LABEL_ENV };

const SCRATCH_PREFIX = "w";
const SECRET_NAME_PATTERN =
	/(?:^|_)(?:API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|PRIVATE_?KEY|ACCESS_?KEY)(?:_|$)/;

/**
 * The owner's explicit credential grant: a comma-separated list of variable names in the host's launch
 * environment (never a project file, so a repository cannot grant itself a secret) that a worker's
 * commands keep, e.g. `PI_WORKER_PASS_ENV=GH_TOKEN` so a worker can run `gh`. Everything else that names a
 * credential stays stripped.
 */
export const WORKER_PASS_ENV_ENV = "PI_WORKER_PASS_ENV";

function grantedEnvironmentNames(env: NodeJS.ProcessEnv): Set<string> {
	return new Set(
		(env[WORKER_PASS_ENV_ENV] ?? "")
			.split(",")
			.map((name) => name.trim().toUpperCase())
			.filter((name) => name.length > 0),
	);
}

/** Whether an environment variable name marks a credential (matched on whole `_`-separated words). */
export function isSecretEnvironmentName(name: string): boolean {
	return SECRET_NAME_PATTERN.test(name.toUpperCase());
}

/** The names in `env` a worker's commands must not inherit (credential-named, minus the owner's grant). */
export function secretEnvironmentNames(env: NodeJS.ProcessEnv = process.env): string[] {
	const granted = grantedEnvironmentNames(env);
	return Object.keys(env).filter((name) => isSecretEnvironmentName(name) && !granted.has(name.toUpperCase()));
}

/**
 * Variables that load options a command line does not show: ripgrep's configuration file can add `--hidden` or a
 * `--pre` program, so the gates that judge a worker's command by its arguments would judge another command.
 */
const ARGUMENT_STEERING_VARIABLES = ["RIPGREP_CONFIG_PATH"];

/** The owner's own credential vault session: never a worker's, whatever the owner's grant names. */
const OWNER_CONTROL_PLANE_VARIABLES = ["BW_SESSION"];

/** The names in `env` a worker's commands do not inherit: credentials (minus the grant), the vault session, argument steering. */
function omittedEnvironmentNames(env: NodeJS.ProcessEnv): string[] {
	const fixed = [...OWNER_CONTROL_PLANE_VARIABLES, ...ARGUMENT_STEERING_VARIABLES].filter((name) => name in env);
	return [...new Set([...secretEnvironmentNames(env), ...fixed])];
}

const REAPED_PROCESSES_MAX_LISTED = 5;
const REAPED_PROCESS_MAX_CHARS = 160;

/** The processes a run's disposal ended, as a notice lists them: the first few, each bounded, and how many more. */
export function listReapedProcesses(processes: readonly string[]): string {
	const listed = processes
		.slice(0, REAPED_PROCESSES_MAX_LISTED)
		.map((entry) => boundedLine(entry, REAPED_PROCESS_MAX_CHARS));
	const omitted = processes.length - listed.length;
	return `${listed.join("; ")}${omitted > 0 ? `; and ${omitted} more` : ""}`;
}

/**
 * npm settings for a read-only worker: no update check (a registry request) and no debug log file under the user's
 * npm cache (a write outside scratch), whichever npm subcommand it runs.
 */
const READ_ONLY_NPM_ENVIRONMENT: NodeJS.ProcessEnv = {
	npm_config_update_notifier: "false",
	npm_config_logs_max: "0",
};

export interface WorkerRunEnvironment {
	/** Random per-run marker value (see {@link WORKER_RUN_MARKER_ENV}). */
	readonly marker: string;
	/** Per-worker scratch directory every command uses as its temp directory. */
	readonly scratchDirectory: string;
	/** Names the worker's python commands must not inherit (credentials and argument-steering variables). */
	readonly omittedEnvironmentVariables: readonly string[];
	/** The attribution variables (scratch, marker, role, label, committer identity) for tools that build their own environment. */
	readonly attributionEnvironment: Readonly<NodeJS.ProcessEnv>;
	/** Shell spawn hook that applies scratch, secret stripping, ownership marker and role. */
	readonly spawnHook: BashSpawnHook;
	/** A command's environment built on `base` as the spawn hook builds it: secrets stripped, then the attribution and restrictions. */
	commandEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
	/** End every process still carrying the marker, then remove the scratch directory. */
	dispose(): void;
}

/**
 * Processes (other than this one) whose environment carries `marker`. Linux only: `/proc/<pid>/environ`
 * is readable for this user's own processes, which is exactly the set a worker's commands run as.
 * macOS and Windows end a worker's shell tree through the owned shell handle at disposal; a daemon that
 * re-parents there is the documented residual.
 */
function findMarkedProcessIds(marker: string): number[] {
	if (process.platform !== "linux") return [];
	const needle = `${WORKER_RUN_MARKER_ENV}=${marker}`;
	const found: number[] = [];
	for (const entry of readdirSync("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		const pid = Number(entry);
		if (pid === process.pid) continue;
		try {
			if (readFileSync(`/proc/${pid}/environ`, "latin1").split("\0").includes(needle)) found.push(pid);
		} catch {
			// Another user's process, or one that exited between the listing and the read.
		}
	}
	return found;
}

/**
 * Authority for ending marked processes: the marker is a random per-run value that only this worker's
 * commands inherit, so a process carrying it was started by this worker, and the bare-pid ancestry gate in
 * `killTreeNow` still refuses the host, its ancestors and any target whose ancestry cannot be read.
 */
function reapMarkedProcesses(marker: string): string[] {
	const reaped: string[] = [];
	for (const pid of findMarkedProcessIds(marker)) {
		reaped.push(describeProcess(pid));
		killTreeNow(pid);
	}
	return reaped;
}

/**
 * `pid: command line` (bounded) for a process about to be ended, so the owner can see what a worker left running. An
 * argument with whitespace is one quoted span and the line keeps its head and tail, so a cut never leaves a shorter
 * path that reads as a real one.
 */
function describeProcess(pid: number): string {
	try {
		const command = readFileSync(`/proc/${pid}/cmdline`, "latin1")
			.split("\0")
			.map((argument) => (/\s/.test(argument) ? quotedSpan(argument) : argument))
			.join(" ")
			.trim();
		return `${pid}: ${command ? boundedText(command, 120) : "(no command line)"}`;
	} catch {
		return `${pid}: (exited)`;
	}
}

/**
 * Git settings for a worker that may reach no network: no lazy fetch of a partial clone's missing objects (git 2.44 and
 * later), no credential prompt, no pager program and no filesystem-monitor hook from the repository's config (both run
 * a configured program). The monitor override is appended to any command-line config the environment already carries.
 */
function offlineGitEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const count = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
	const index = Number.isSafeInteger(count) && count > 0 ? count : 0;
	return {
		GIT_NO_LAZY_FETCH: "1",
		GIT_TERMINAL_PROMPT: "0",
		GIT_PAGER: "cat",
		GIT_CONFIG_COUNT: String(index + 1),
		[`GIT_CONFIG_KEY_${index}`]: "core.fsmonitor",
		[`GIT_CONFIG_VALUE_${index}`]: "false",
	};
}

/**
 * The variables that close what a worker's grant does not hold in a command's environment `env`: npm's registry check
 * and log file for a worker that edits nothing, git's network and program paths for one that also holds no network.
 */
export function workerCommandRestrictions(
	options: { readonly offline?: boolean; readonly readOnly?: boolean },
	env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
	return {
		...(options.readOnly ? READ_ONLY_NPM_ENVIRONMENT : {}),
		...(options.offline ? offlineGitEnvironment(env) : {}),
	};
}

/**
 * `onReaped` receives a description of every process still running when the worker ended. Workers are
 * zero-footprint, so those processes are ended, but never silently: the owner is told what was left
 * running and that a durable long-running process belongs to the root's own background runs.
 * `offline`: the worker holds no network grant and edits nothing, so git's implicit network and program paths are
 * closed in its commands' environment too (see {@link offlineGitEnvironment}). `readOnly`: the worker edits nothing,
 * so npm neither checks for updates nor writes its log file.
 */
export function createWorkerRunEnvironment(
	label: string,
	onReaped?: (processes: readonly string[]) => void,
	options: { offline?: boolean; readOnly?: boolean } = {},
): WorkerRunEnvironment {
	const workerLabel = sanitizeWorkerLabel(label);
	const marker = randomUUID();
	const scratchDirectory = createProcessScratchDirectory(SCRATCH_PREFIX);
	// Everything a worker's command carries by host decision, whichever tool launches it: scratch, ownership
	// marker, role, label and the committer identity. Never a credential.
	const attributionEnvironment: NodeJS.ProcessEnv = {
		TMPDIR: scratchDirectory,
		TMP: scratchDirectory,
		TEMP: scratchDirectory,
		[WORKER_EXPLAINERS_DIR_ENV]: join(scratchDirectory, "pi-explainers"),
		[WORKER_RUN_MARKER_ENV]: marker,
		[PI_SESSION_ROLE_ENV]: "worker",
		[PI_PARENT_PID_ENV]: String(process.pid),
		[WORKER_LABEL_ENV]: workerLabel,
		...workerCommitterEnvironment(workerLabel),
		...workerCommandRestrictions(options, process.env),
	};
	const commandEnvironment = (base: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
		const env: NodeJS.ProcessEnv = { ...base };
		const stripped = new Set(omittedEnvironmentNames(env));
		for (const name of Object.keys(env)) if (stripped.has(name)) delete env[name];
		return { ...env, ...attributionEnvironment, ...(options.offline ? offlineGitEnvironment(env) : {}) };
	};
	const spawnHook: BashSpawnHook = (context) => ({ ...context, env: commandEnvironment(context.env) });
	return {
		marker,
		scratchDirectory,
		omittedEnvironmentVariables: omittedEnvironmentNames(process.env),
		attributionEnvironment,
		spawnHook,
		commandEnvironment,
		dispose: () => {
			try {
				const reaped = reapMarkedProcesses(marker);
				if (reaped.length > 0) onReaped?.(reaped);
			} finally {
				removeProcessScratchDirectory(scratchDirectory);
			}
		},
	};
}
