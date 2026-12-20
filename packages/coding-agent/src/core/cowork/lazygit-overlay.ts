/**
 * Generates session-scoped lazygit overlay configs (`cowork-overlay.yml`) without touching the
 * user's global lazygit configuration, builds layered `-ucf` arguments, and hashes git diffs.
 */

import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { runBoundedCommand, spawnProcessSync } from "../../utils/child-process.ts";
import { writeFileAtomic } from "../util/atomic-file.ts";
import { normalizeCoworkRelPath } from "./review-state.ts";

export const yamlQuote = (value: string): string => JSON.stringify(value);
export const shSingleQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
const psSingleQuote = (value: string): string => `'${value.replaceAll("'", "''")}'`;

export function defaultLazygitUserConfigPath(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string {
	if (platform === "win32") {
		return join(env.APPDATA?.trim() || join(homedir(), "AppData", "Roaming"), "lazygit", "config.yml");
	}
	if (platform === "darwin") return join(homedir(), "Library", "Application Support", "lazygit", "config.yml");
	return join(env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config"), "lazygit", "config.yml");
}

export interface LazygitOverlayOptions {
	sessionCoworkDir: string;
	repoPath: string;
	piExecutable: string;
	piArgsPrefix?: readonly string[];
	refreshIntervalSeconds?: number;
	platform?: NodeJS.Platform;
}

function buildMenuCommand(piCommand: string, repoPath: string, withFile: boolean, platform: NodeJS.Platform): string {
	const isWin = platform === "win32";
	const repoArg = `--repo ${(isWin ? psSingleQuote : shSingleQuote)(repoPath)}`;
	const fileArg = withFile
		? isWin
			? " --file '{{.SelectedFile.Name}}'"
			: " --file {{.SelectedFile.Name | quote}}"
		: "";
	const run = `${isWin ? "& " : ""}${piCommand} --cowork-verdict --verdict`;
	const noFileMsg = "Select a file in the Files or Staging panel to block.";
	const entries: Array<[string, string]> = [
		["accept", withFile ? `${run} accept ${repoArg}${fileArg}` : `${run} accept_all ${repoArg}`],
		["accept_all", `${run} accept_all ${repoArg}`],
		[
			"block",
			withFile
				? `${run} block ${repoArg}${fileArg} --reason ${isWin ? "$d" : '"$detail"'}`
				: isWin
					? `[Console]::Error.WriteLine('${noFileMsg}'); exit 1`
					: `printf '%s\\n' "${noFileMsg}" >&2; exit 1`,
		],
		["comment", `${run} comment ${repoArg}${fileArg} --note ${isWin ? "$d" : '"$detail"'}`],
		["pause_toggle", `${run} pause --toggle-hold ${repoArg}`],
	];
	if (isWin) {
		const ps = [
			"$a = '{{.Form.Action}}'",
			"$d = '{{.Form.Detail}}'",
			"switch ($a) {",
			...entries.map(([k, body]) => `  '${k}' { ${body} }`),
			"}",
		].join("; ");
		return `powershell -NoProfile -Command ${JSON.stringify(ps)}`;
	}
	return [
		"action={{.Form.Action | quote}}",
		"detail={{.Form.Detail | quote}}",
		'case "$action" in',
		...entries.map(([k, body]) => `${k}) ${body} ;;`),
		"esac",
	].join("\n");
}

function renderCustomCommand(context: "files" | "staging" | "commits", command: string): string {
	return `  - key: "V"
    context: ${yamlQuote(context)}
    description: "Pi Cowork review"
    output: "log"
    prompts:
      - type: "menu"
        key: "Action"
        title: "Pi Cowork"
        options:
          - { name: "Accept selected file", value: "accept" }
          - { name: "Accept all modified files in repo", value: "accept_all" }
          - { name: "Block selected file", value: "block" }
          - { name: "Comment on file & steer Pi live", value: "comment" }
          - { name: "Pause / Resume Pi & Swarm", value: "pause_toggle" }
      - type: "input"
        key: "Detail"
        title: "Reason / Note (for block or comment; Enter to skip)"
        initialValue: ""
    command: ${yamlQuote(command)}`;
}

/** Writes `<sessionCoworkDir>/cowork-overlay-<shortHash>.yml` (mode 0600) and returns its absolute path. */
export async function writeLazygitOverlay(options: LazygitOverlayOptions): Promise<string> {
	mkdirSync(options.sessionCoworkDir, { recursive: true, mode: 0o700 });
	const overlayPath = join(options.sessionCoworkDir, `cowork-overlay-${sha256Hex(options.repoPath).slice(0, 12)}.yml`);
	const platform = options.platform ?? process.platform;
	const refresh = Math.max(1, Math.min(60, Math.round(options.refreshIntervalSeconds ?? 2)));
	const quote = platform === "win32" ? psSingleQuote : shSingleQuote;
	const piCommand = [quote(options.piExecutable), ...(options.piArgsPrefix ?? []).map(quote)].join(" ");
	const fileCmd = buildMenuCommand(piCommand, options.repoPath, true, platform);
	const commitCmd = buildMenuCommand(piCommand, options.repoPath, false, platform);
	const content = [
		"# Session-scoped Pi cowork overlay (auto-generated; never modifies user lazygit config).",
		"refresher:",
		`  refreshInterval: ${refresh}`,
		"customCommands:",
		renderCustomCommand("files", fileCmd),
		renderCustomCommand("staging", fileCmd),
		renderCustomCommand("commits", commitCmd),
		"",
	].join("\n");
	await writeFileAtomic(overlayPath, content, { mode: 0o600 });
	return overlayPath;
}

export interface BuildLazygitArgsInput {
	repoPath: string;
	overlayPath: string;
	userConfigPath?: string;
}

/** Builds layered lazygit invocation arguments (`-ucf <userConfig>,<overlay>` when user config exists). */
export function buildLazygitArgs(input: BuildLazygitArgsInput): string[] {
	const userConfig = input.userConfigPath ?? defaultLazygitUserConfigPath();
	return [
		"-p",
		input.repoPath,
		"-ucf",
		userConfig && existsSync(userConfig) ? `${userConfig},${input.overlayPath}` : input.overlayPath,
	];
}

/** Computes a SHA-256 diff hash for a repo-relative file via `git diff [HEAD] -- <file>`. */
export async function computeFileDiffHash(repoPath: string, file: string): Promise<string | undefined> {
	const rel = normalizeCoworkRelPath(file);
	if (!rel) return undefined;
	for (const ref of [["HEAD"], []]) {
		const res = await runBoundedCommand("git", ["-C", repoPath, "diff", ...ref, "--", rel], { timeoutMs: 5000 });
		if (res.reason === "exited" && res.code === 0) return sha256Hex(res.stdout);
	}
	return undefined;
}

/** Synchronous diff hash helper for completion gates (`CoworkReviewState.isCompletionBlocked`). */
export function computeFileDiffHashSync(repoPath: string, file: string): string | undefined {
	const rel = normalizeCoworkRelPath(file);
	if (!rel) return undefined;
	for (const ref of [["HEAD"], []]) {
		const res = spawnProcessSync("git", ["-C", repoPath, "diff", ...ref, "--", rel], {
			encoding: "utf8",
			timeout: 5000,
			windowsHide: true,
		});
		if (res.status === 0 && typeof res.stdout === "string") return sha256Hex(res.stdout);
	}
	return undefined;
}
