/**
 * The default session directories of a working directory under `<agentDir>/sessions`: the current encoding of the
 * directory's path, then the legacy one when it differs. Computed without creating anything.
 */
import { join } from "node:path";
import { resolvePath } from "../utils/paths.ts";

export function getDefaultSessionDir(cwd: string, agentDir: string): string {
	return getDefaultSessionDirCandidates(cwd, agentDir)[0];
}

export function sessionCwdMatches(cwd: string | undefined, resolvedCwd: string): boolean {
	return cwd !== undefined && cwd !== "" && resolvePath(cwd) === resolvedCwd;
}

/**
 * Migration uses the path as recorded, even if another host wrote it.
 * @deprecated Use getDefaultSessionDir for new sessions. Remove when root transcripts and old namespaces are retired.
 */
export function legacySessionDirName(cwd: string): string {
	return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

/** Current default session directory first, then the legacy-encoded one when it differs. */
export function getDefaultSessionDirCandidates(cwd: string, agentDir: string): [string, ...string[]] {
	return projectSessionDirs(cwd, join(resolvePath(agentDir), "sessions"));
}

/** A caller with an explicit sessions root must keep both project namespaces inside that root. */
export function projectSessionDirs(cwd: string, sessionsBase: string): [string, ...string[]] {
	const project = resolvePath(cwd);
	const current = join(sessionsBase, `--${encodeURIComponent(project)}--`);
	const previous = join(sessionsBase, legacySessionDirName(project));
	return current === previous ? [current] : [current, previous];
}
