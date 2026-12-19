/** Session-role identity distinguishing main sessions from lane-bound or child worker sessions. */

import { getSessionRole, PI_SESSION_ROLE_ENV, type SessionRole } from "../kernel/boundary-ports.ts";

export { getSessionRole, PI_SESSION_ROLE_ENV, type SessionRole };
export type TerminalSessionMode = "user" | "worker";

export function isTerminalSessionMode(value: string): value is TerminalSessionMode {
	return value === "user" || value === "worker";
}

/** Apply the terminal audience declaration without bypassing worker inference or UAC ceilings. */
export function setTerminalSessionMode(mode: TerminalSessionMode, env: NodeJS.ProcessEnv = process.env): void {
	if (mode === "worker") env[PI_SESSION_ROLE_ENV] = "worker";
	else if (env[PI_SESSION_ROLE_ENV] !== "worker") env[PI_SESSION_ROLE_ENV] = "main";
}

/** True iff this process is a worker session (lane-bound or explicitly declared). */
export function isWorkerSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return getSessionRole(env) === "worker";
}
