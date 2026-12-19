/**
 * The environment a session's own commands (bash, python, run_process) run in, decided by the session's private path
 * scope. A session that keeps the owner's credentials out (`credentialExposure: "deny"`, a bot's) runs its commands as a
 * worker's run does (`createWorkerRunEnvironment`): credential-named variables and the owner's vault session stripped
 * except the owner's `PI_WORKER_PASS_ENV` grant, `PI_SESSION_ROLE=worker` so a `pi` it starts is no root, a scratch temp
 * directory, and an ownership marker whose processes still running are ended when the session closes. The credential
 * manager's project environment is never added to such a session's commands. A worker process's own environment was
 * built by its launcher, so it only goes without that project environment. Any other session's commands carry the
 * credential manager's environment for their working directory, and never the vault session.
 */

import { isWorkerSession } from "../../kernel/boundary-ports.ts";
import { interfaceText } from "../../kernel/interface-text-port.ts";
import type { BashSpawnHook } from "../../kernel/tool-catalog-port.ts";
import { getShellEnv, type ShellSessionContext } from "../../utils/shell.ts";
import type { CredentialExposureMode } from "../secrets/credential-exposure-guard.ts";
import { laneRunsOffline } from "./lane-shell-scope.ts";
import { createWorkerRunEnvironment, listReapedProcesses } from "./worker-run-environment.ts";
import type { SessionPrivatePathScope } from "./worker-session-private-scope.ts";

const VAULT_SESSION_VARIABLE = "BW_SESSION";

export interface SessionCommandEnvironment {
	/**
	 * How the session meets an owner credential: a worker process, and a session whose scope says so, never; the owner's
	 * own session sees masked values.
	 */
	readonly credentialExposure: CredentialExposureMode;
	/** The session's identity its shell commands carry (`PI_SESSION_ID`, `PI_MODEL`, ...), read fresh for each command. */
	readonly sessionContext: () => ShellSessionContext;
	/**
	 * The environment a command of the session's own in `cwd` runs in, built as its shell spawns one (`resolveSpawnContext`:
	 * the shell's environment with the session's identity, then `spawnHook`): what a requirement check the harness runs for
	 * the session gets.
	 */
	spawnEnvironment(cwd: string): NodeJS.ProcessEnv;
	/** Apply session policy to a backend's own base. Warm-up has no command directory or project credentials. */
	shellEnvironment(base: NodeJS.ProcessEnv, cwd?: string): NodeJS.ProcessEnv;
	readonly spawnHook: BashSpawnHook;
	readonly python: {
		readonly environment: (cwd: string) => NodeJS.ProcessEnv;
		readonly omitEnvironmentVariables: readonly string[];
	};
	readonly runProcess: {
		readonly environment: (cwd: string) => NodeJS.ProcessEnv;
		readonly attributionEnvironment?: Readonly<NodeJS.ProcessEnv>;
	};
	/**
	 * A command the session's watch runs, built on the watch's own bounded environment `base` as the session's own commands
	 * are built (role, run marker, scratch directory, and its offline and read-only restrictions); absent where the session's
	 * commands carry none of their own, so the watch's environment stays `base`.
	 */
	readonly watchedCommandEnvironment?: (base: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
	/**
	 * End what the session's commands left running and remove their scratch directory; `holdWarning` receives the owner's
	 * notice of the processes that were ended.
	 */
	dispose(holdWarning?: (message: string) => void): void;
}

/**
 * `label` names the run's processes and the commits they make (the session's shell key); `credentialEnvironment` is the
 * credential manager's environment for a working directory, added only where credentials are not denied; `sessionContext`
 * is the session's live shell identity (`buildShellSessionContext`).
 */
export function createSessionCommandEnvironment(
	scope: SessionPrivatePathScope | undefined,
	label: string,
	credentialEnvironment: (cwd: string) => Record<string, string> | undefined,
	sessionContext: () => ShellSessionContext,
): SessionCommandEnvironment {
	const workerProcess = isWorkerSession();
	const credentialExposure: CredentialExposureMode = workerProcess ? "deny" : (scope?.credentialExposure ?? "mock");
	const denied = credentialExposure === "deny";
	const readOnly = scope?.readOnlyShell === true;
	let stopped: readonly string[] = [];
	const run =
		denied && !workerProcess
			? createWorkerRunEnvironment(
					label,
					(processes) => {
						stopped = processes;
					},
					{
						offline: laneRunsOffline({ readOnly, shellReadOnly: readOnly, network: scope?.network === true }),
						readOnly,
					},
				)
			: undefined;
	const added = (cwd: string): NodeJS.ProcessEnv => (denied ? {} : (credentialEnvironment(cwd) ?? {}));
	const shellEnvironment = (base: NodeJS.ProcessEnv, cwd?: string): NodeJS.ProcessEnv => {
		const env = { ...(run ? run.commandEnvironment(base) : base), ...(cwd === undefined ? {} : added(cwd)) };
		delete env[VAULT_SESSION_VARIABLE];
		return env;
	};
	const spawnHook: BashSpawnHook = (context) => ({ ...context, env: shellEnvironment(context.env, context.cwd) });
	return {
		credentialExposure,
		sessionContext,
		shellEnvironment,
		spawnEnvironment: (cwd) =>
			spawnHook({ command: "", cwd, env: { ...getShellEnv(undefined, undefined, sessionContext()) } }).env,
		spawnHook,
		python: {
			environment: (cwd) => ({ ...added(cwd), ...run?.attributionEnvironment }),
			omitEnvironmentVariables: [...new Set([VAULT_SESSION_VARIABLE, ...(run?.omittedEnvironmentVariables ?? [])])],
		},
		runProcess: { environment: added, ...(run ? { attributionEnvironment: run.attributionEnvironment } : {}) },
		...(run ? { watchedCommandEnvironment: run.commandEnvironment } : {}),
		dispose: (holdWarning) => {
			run?.dispose();
			if (stopped.length === 0) return;
			holdWarning?.(interfaceText().notices.sessionProcessesStopped(stopped.length, listReapedProcesses(stopped)));
			stopped = [];
		},
	};
}
