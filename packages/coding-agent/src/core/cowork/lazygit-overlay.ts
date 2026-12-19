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

/** Quotes a scalar safely for YAML (every JSON string is a valid YAML double-quoted scalar). */
export function yamlQuote(value: string): string {
	return JSON.stringify(value);
}

/** Quotes a single POSIX shell argument safely. */
export function shSingleQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

export function defaultLazygitUserConfigPath(env: NodeJS.ProcessEnv = process.env): string {
	const xdg = env.XDG_CONFIG_HOME?.trim();
	const base = xdg || join(homedir(), ".config");
	return join(base, "lazygit", "config.yml");
}

export interface LazygitOverlayOptions {
	sessionCoworkDir: string;
	repoPath: string;
	piExecutable: string;
	piArgsPrefix?: readonly string[];
	refreshIntervalSeconds?: number;
}

function buildMenuCommand(piCommand: string, repoPath: string, withFile: boolean): string {
	const repoFlag = `--repo ${shSingleQuote(repoPath)}`;
	const fileFlag = withFile ? " --file {{.SelectedFile.Name | quote}}" : "";
	return [
		"action={{.Form.Action | quote}}",
		"detail={{.Form.Detail | quote}}",
		'case "$action" in',
		withFile
			? `accept) ${piCommand} --cowork-verdict --verdict accept ${repoFlag}${fileFlag} ;;`
			: `accept) ${piCommand} --cowork-verdict --verdict accept_all ${repoFlag} ;;`,
		`accept_all) ${piCommand} --cowork-verdict --verdict accept_all ${repoFlag} ;;`,
		withFile
			? `block) ${piCommand} --cowork-verdict --verdict block ${repoFlag}${fileFlag} --reason "$detail" ;;`
			: `block) printf '%s\\n' "Select a file in the Files or Staging panel to block." >&2; exit 1 ;;`,
		`comment) ${piCommand} --cowork-verdict --verdict comment ${repoFlag}${fileFlag} --note "$detail" ;;`,
		`pause_toggle) ${piCommand} --cowork-verdict --verdict pause --toggle-hold ${repoFlag} ;;`,
		"esac",
	].join("\n");
}

function renderCustomCommand(context: "files" | "staging" | "commits", command: string): string {
	return [
		`  - key: "V"`,
		`    context: ${yamlQuote(context)}`,
		`    description: "Pi Cowork review"`,
		`    output: "log"`,
		`    prompts:`,
		`      - type: "menu"`,
		`        key: "Action"`,
		`        title: "Pi Cowork"`,
		`        options:`,
		`          - name: "Accept selected file"`,
		`            value: "accept"`,
		`          - name: "Accept all modified files in repo"`,
		`            value: "accept_all"`,
		`          - name: "Block selected file"`,
		`            value: "block"`,
		`          - name: "Comment on file & steer Pi live"`,
		`            value: "comment"`,
		`          - name: "Pause / Resume Pi & Swarm"`,
		`            value: "pause_toggle"`,
		`      - type: "input"`,
		`        key: "Detail"`,
		`        title: "Reason / Note (for block or comment; Enter to skip)"`,
		`        initialValue: ""`,
		`    command: ${yamlQuote(command)}`,
	].join("\n");
}

/** Writes `<sessionCoworkDir>/cowork-overlay.yml` (mode 0600) and returns its absolute path. */
export async function writeLazygitOverlay(options: LazygitOverlayOptions): Promise<string> {
	mkdirSync(options.sessionCoworkDir, { recursive: true, mode: 0o700 });
	const overlayPath = join(options.sessionCoworkDir, "cowork-overlay.yml");
	const refresh = Math.max(1, Math.min(60, Math.round(options.refreshIntervalSeconds ?? 2)));
	const prefix = (options.piArgsPrefix ?? []).map(shSingleQuote);
	const piCommand = [shSingleQuote(options.piExecutable), ...prefix].join(" ");
	const fileCmd = buildMenuCommand(piCommand, options.repoPath, true);
	const commitCmd = buildMenuCommand(piCommand, options.repoPath, false);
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
	const configArg = userConfig && existsSync(userConfig) ? `${userConfig},${input.overlayPath}` : input.overlayPath;
	return ["-p", input.repoPath, "-ucf", configArg];
}

/** Computes a SHA-256 diff hash for a repo-relative file via `git diff -- <file>`. */
export async function computeFileDiffHash(repoPath: string, file: string): Promise<string | undefined> {
	const rel = normalizeCoworkRelPath(file);
	if (!rel) return undefined;
	const result = await runBoundedCommand("git", ["-C", repoPath, "diff", "HEAD", "--", rel], {
		timeoutMs: 5000,
	});
	if (result.reason !== "exited" || result.code !== 0) {
		const fallback = await runBoundedCommand("git", ["-C", repoPath, "diff", "--", rel], {
			timeoutMs: 5000,
		});
		if (fallback.reason !== "exited" || fallback.code !== 0) return undefined;
		return sha256Hex(fallback.stdout);
	}
	return sha256Hex(result.stdout);
}

/** Synchronous diff hash helper for completion gates (`CoworkReviewState.isCompletionBlocked`). */
export function computeFileDiffHashSync(repoPath: string, file: string): string | undefined {
	const rel = normalizeCoworkRelPath(file);
	if (!rel) return undefined;
	const result = spawnProcessSync("git", ["-C", repoPath, "diff", "HEAD", "--", rel], {
		encoding: "utf8",
		timeout: 5000,
		windowsHide: true,
	});
	if (result.status === 0 && typeof result.stdout === "string") return sha256Hex(result.stdout);
	const fallback = spawnProcessSync("git", ["-C", repoPath, "diff", "--", rel], {
		encoding: "utf8",
		timeout: 5000,
		windowsHide: true,
	});
	if (fallback.status === 0 && typeof fallback.stdout === "string") return sha256Hex(fallback.stdout);
	return undefined;
}
