/**
 * The real external-acquisition execution boundary.
 *
 * A command that fetches, installs, or executes external code is screened by the
 * ExternalCapabilityAcquisitionGate before it runs, not after. Ordinary work — building, testing,
 * reading, git status — is not acquisition and is never screened here.
 * Conforms to GOVERNANCE_LIVE_PATHS.md and RCG-045.
 */

import type { ExternalCapabilityAcquisitionGate } from "./external-capability-acquisition-gate.ts";
import { classifyPackageInstall } from "./external-capability-acquisition-gate.ts";
import type { AcquisitionDecision } from "./types.ts";

/** Strips shell comments and literal single/double-quoted segments (preserving `$(...)` in double quotes). */
export function stripShellCommentsAndQuotes(text: string): string {
	let out = "";
	for (let i = 0; i < text.length; i++) {
		const ch = text[i]!;
		if (ch === "\\" && i + 1 < text.length) {
			out += text.slice(i, i + 2);
			i++;
		} else if (ch === "'") {
			for (out += " ", i++; i < text.length && text[i] !== "'"; i++);
			out += " ";
		} else if (ch === '"') {
			for (out += " ", i++; i < text.length && text[i] !== '"'; i++) {
				if (text[i] === "\\" && i + 1 < text.length) i++;
				else if (text[i] === "$" && text[i + 1] === "(") {
					let depth = 1;
					for (out += " $(", i += 2; i < text.length && depth > 0; out += text[i++]!)
						depth += text[i] === "(" ? 1 : text[i] === ")" ? -1 : 0;
					out += " ";
					i--;
				}
			}
			out += " ";
		} else if (ch === "#" && (i === 0 || /[\s;|&(]/.test(text[i - 1]!))) {
			while (i < text.length && text[i] !== "\n") i++;
			if (i < text.length) out += "\n";
		} else out += ch;
	}
	return out;
}

/** Tools whose arguments can start an external acquisition. */
const ACQUISITION_CAPABLE_TOOLS: readonly string[] = ["bash", "run_process", "python", "powershell"];

/**
 * A download of code or an installable artifact: a URL naming a script, an archive or a package file.
 * Calling an API or sending data with curl is not an acquisition (it acquires no code); a send is an
 * outward operation, judged by System One's operation gate instead.
 */
const NETWORK_FETCH_PATTERN =
	/https?:\/\/[^\s'"`|<>;()]+\.(?:sh|ps1|py|tar\.gz|tgz|zip|exe|bin|deb|rpm|pkg|msi|dmg|appimage|whl|jar)\b/i;
const GENERIC_HTTP_URL_PATTERN = /https?:\/\/[^\s'"`|<>;()]+/i;
const FETCH_TO_SHELL_PATTERN = /(?:curl|wget|iwr|irm)[^|\n;&]*\|\s*(?:bash|sh|zsh|pwsh|powershell|iex)\b/i;

/**
 * Indicators that an unresolved shell command actually involves external acquisition, download,
 * package installation, or privilege escalation rather than ordinary local shell loops/inspection.
 */
const UNRESOLVED_ACQUISITION_INDICATOR_PATTERN =
	/\b(?:sudo|doas|pkexec|npm|pnpm|yarn|bun|pip3?|pipx|poetry|uv|cargo|gem|apt(?:-get)?|brew|dnf|yum|pacman|apk|zypper|conda|mamba|winget|choco|scoop|composer|dpkg|rpm|msiexec|go\s+install|curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|aria2c|axel|bitsadmin|certutil|gh\s+release\s+download)\b/i;

const PYTHON_PACKAGE_INSTALL_PATTERNS: readonly RegExp[] = [
	/\b(?:pip3?\s+(?:-[^\s'"]+\s+)*install|uv\s+(?:-[^\s'"]+\s+)*(?:pip\s+(?:-[^\s'"]+\s+)*install|tool\s+(?:-[^\s'"]+\s+)*install|add)|python\d*(?:\.\d+)?\s+-m\s+pip3?\s+(?:-[^\s'"]+\s+)*install|npm\s+(?:-[^\s'"]+\s+)*(?:i|install|add|ci)|pnpm\s+(?:-[^\s'"]+\s+)*(?:add|install)|yarn\s+(?:-[^\s'"]+\s+)*(?:add|install)|bun\s+(?:-[^\s'"]+\s+)*(?:add|install)|cargo\s+(?:-[^\s'"]+\s+)*(?:install|add)|go\s+install|gem\s+install|apt(?:-get)?\s+install|brew\s+install)\b/i,
	/['"](?:pip3?|npm|pnpm|yarn|bun|cargo|gem|go|apt(?:-get)?|brew)['"]\s*,\s*(?:['"]-[^'"\s]+['"]\s*,\s*(?:['"][^'"-]+['"]\s*,\s*)?){0,4}['"](?:i|install|add|ci)['"]/i,
	/['"]-m['"]\s*,\s*['"]pip3?['"]\s*,\s*(?:['"]-[^'"\s]+['"]\s*,\s*(?:['"][^'"-]+['"]\s*,\s*)?){0,4}['"]install['"]/i,
	/['"]uv['"]\s*,\s*(?:['"]-[^'"\s]+['"]\s*,\s*(?:['"][^'"-]+['"]\s*,\s*)?){0,4}(?:['"](?:pip|tool)['"]\s*,\s*(?:['"]-[^'"\s]+['"]\s*,\s*(?:['"][^'"-]+['"]\s*,\s*)?){0,4})?['"](?:install|add)['"]/i,
	/\bpip(?:\._internal)?\.main\s*\([^)]*['"]install['"]/i,
];

const PYTHON_SUBPROCESS_CALL_PATTERN =
	/\b(?:subprocess\.(?:run|call|check_call|check_output|Popen)|os\.(?:system|popen)|Popen)\b/;
const PYTHON_HTTP_CLIENT_PATTERN =
	/\b(?:urllib(?:\.request)?\.(?:urlopen|Request)|requests\.(?:get|post|request|Session)|httpx\.(?:get|stream|Client|AsyncClient)|aiohttp\.ClientSession)\b/;
const PYTHON_BINARY_OR_EXEC_SINK_PATTERN = /\b(?:write_bytes|copyfileobj|exec|eval|chmod)\b|open\([^)]*['"][wa]?b['"]/i;
const PYTHON_TEXT_DOWNLOAD_SINK_PATTERN = /\bwrite_text\b|\.write\s*\(/i;
const PYTHON_CODE_FILE_EXT_PATTERN =
	/\.(?:py|pyw|sh|bash|zsh|ps1|bat|cmd|js|mjs|cjs|ts|mts|cts|rb|pl|php|so|dll|dylib|exe|bin|elf|whl|jar|tar\.gz|tgz|zip|deb|rpm|msi|dmg|appimage)(?:['"`)\s,]|$)/i;
const PYTHON_DATA_SERIALIZATION_PATTERN = /\b(?:json\.dumps?\s*\(|csv\.(?:writer|DictWriter)\s*\()/i;
const REMOTE_HTTP_URL_PATTERN = /https?:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\])(?:[:/\s'"`]|$))[^\s'"`|<>;()]+/i;
const CHECKSUM_VERIFIER_PATTERN =
	/\b(?:openssl\s+dgst\s+-sha(?:256|512)|Get-FileHash|certutil\s+-hashfile|hashlib\.sha(?:256|512)|hmac\.compare_digest)\b/i;
const CHECKSUM_SUM_TOOL_PATTERN = /\b(?:sha256sum|sha512sum|shasum)\b/i;
const CHECKSUM_FLAG_PATTERN = /\b(?:sha256sum|sha512sum|shasum)\b[^\n|;&]*(?:\s-[a-zA-Z]*c\b|\s--check\b)/i;
const CHECKSUM_COMPARISON_PATTERN = /(?:compare_digest|===|==|\s=\s|grep\s)/i;
const SHA_HEX_DIGEST_PATTERN = /\b([a-f0-9]{64}|[a-f0-9]{128})\b/i;

/** Extracts the primary download URL from a shell or Python command, preferring artifact URLs. */
export function extractPrimaryDownloadUrl(command: string): string | undefined {
	const raw = NETWORK_FETCH_PATTERN.exec(command)?.[0] ?? GENERIC_HTTP_URL_PATTERN.exec(command)?.[0];
	return raw ? raw.replace(/[.,;]+$/, "") : undefined;
}

/** Detects inline SHA-256/512 checksum verification or `sha256sum -c` checks in a command. */
export function extractInlineChecksum(command: string): string | undefined {
	const commandWithoutUrls = command.replace(/https?:\/\/[^\s'"`|<>;()]+/gi, " ");
	if (CHECKSUM_FLAG_PATTERN.test(commandWithoutUrls)) {
		const digest = SHA_HEX_DIGEST_PATTERN.exec(commandWithoutUrls)?.[1];
		return digest ? digest.toLowerCase() : "inline-checksum-check";
	}
	if (
		CHECKSUM_VERIFIER_PATTERN.test(commandWithoutUrls) ||
		(CHECKSUM_SUM_TOOL_PATTERN.test(commandWithoutUrls) && CHECKSUM_COMPARISON_PATTERN.test(commandWithoutUrls))
	) {
		const digest = SHA_HEX_DIGEST_PATTERN.exec(commandWithoutUrls)?.[1];
		if (digest) return digest.toLowerCase();
	}
	return undefined;
}

function classifyPythonAcquisition(command: string): AcquisitionClassification | undefined {
	const reasons: string[] = [];
	if (FETCH_TO_SHELL_PATTERN.test(command)) reasons.push("fetch_to_shell");

	const hasArtifactUrl = NETWORK_FETCH_PATTERN.test(command);
	const hasUrlRetrieve = /\burllib(?:\.request)?\.urlretrieve\s*\(/i.test(command);
	const hasSubprocessDownload =
		PYTHON_SUBPROCESS_CALL_PATTERN.test(command) &&
		REMOTE_HTTP_URL_PATTERN.test(command) &&
		(/\bwget\b/i.test(command) ||
			(/\bcurl\b/i.test(command) && /(?:^|[\s'"])(?:-[a-zA-Z]*[oO]\b|--output\b|--remote-name\b|>)/i.test(command)));
	const hasHttpClientDownload =
		PYTHON_HTTP_CLIENT_PATTERN.test(command) &&
		REMOTE_HTTP_URL_PATTERN.test(command) &&
		(PYTHON_BINARY_OR_EXEC_SINK_PATTERN.test(command) ||
			(PYTHON_TEXT_DOWNLOAD_SINK_PATTERN.test(command) &&
				(PYTHON_CODE_FILE_EXT_PATTERN.test(command) || !PYTHON_DATA_SERIALIZATION_PATTERN.test(command))));

	if (hasArtifactUrl || hasUrlRetrieve || hasSubprocessDownload || hasHttpClientDownload) {
		reasons.push("network_fetch");
	}
	if (PYTHON_PACKAGE_INSTALL_PATTERNS.some((pattern) => pattern.test(command))) {
		reasons.push("package_install");
	}
	if (reasons.length === 0) return undefined;
	return { isAcquisition: true, command, reasons };
}

/** The command text a tool call is asking to execute, if any. */
export function commandFromToolArgs(args: unknown): string | undefined {
	const record = args as Record<string, unknown> | undefined;
	for (const key of ["command", "cmd", "script", "code"]) {
		const value = record?.[key];
		if (typeof value === "string" && value.trim()) return value;
	}
	return undefined;
}

export interface AcquisitionClassification {
	readonly isAcquisition: boolean;
	readonly command: string;
	/** What makes it an acquisition, for the record and the operator. */
	readonly reasons: readonly string[];
	readonly unresolvedReason?: string;
}

/**
 * Classifies a tool call as an external acquisition. Deterministic and conservative in the direction
 * that matters: a command that only builds or tests is not an acquisition, so ordinary work is never
 * routed through the gate.
 */
export function classifyAcquisition(toolName: string, args: unknown): AcquisitionClassification | undefined {
	if (!ACQUISITION_CAPABLE_TOOLS.includes(toolName)) return undefined;
	const command = commandFromToolArgs(args);
	if (!command) return undefined;
	if (toolName === "python") return classifyPythonAcquisition(command);

	const reasons: string[] = [];
	if (FETCH_TO_SHELL_PATTERN.test(command)) reasons.push("fetch_to_shell");
	if (NETWORK_FETCH_PATTERN.test(command)) reasons.push("network_fetch");
	const assessment = classifyPackageInstall(
		{ objectiveId: "", source: command, command },
		toolName === "powershell" ? "powershell" : "posix",
	);
	let unresolvedReason: string | undefined;
	if (assessment.kind === "package_install") {
		reasons.push("package_install");
	} else if (
		assessment.kind === "unresolved" &&
		(reasons.length > 0 || UNRESOLVED_ACQUISITION_INDICATOR_PATTERN.test(command))
	) {
		reasons.push("unresolved_execution");
		unresolvedReason = assessment.reason;
	}
	if (reasons.length === 0) return undefined;
	return {
		isAcquisition: true,
		command,
		reasons,
		...(unresolvedReason ? { unresolvedReason } : {}),
	};
}

export interface AcquisitionBoundaryDeps {
	getGate(): ExternalCapabilityAcquisitionGate | undefined;
	getObjectiveId(): string;
	/** The owner's request this turn serves. */
	getRequest(): string;
	/** Bounded operator-visible notice for a blocked or hardened acquisition. */
	onDecision?(decision: AcquisitionDecision, classification: AcquisitionClassification): void;
}

export interface AcquisitionBlock {
	readonly block: true;
	readonly reason: string;
	readonly failureCode?: string;
}

/**
 * Screens one tool call. Returns a block when the acquisition is denied or must be replaced by a
 * safer route; the block text carries the resolved route so the model can actually act on it.
 */
export async function screenAcquisition(
	deps: AcquisitionBoundaryDeps,
	toolName: string,
	args: unknown,
	signal?: AbortSignal,
): Promise<AcquisitionBlock | undefined> {
	const classification = classifyAcquisition(toolName, args);
	if (!classification) return undefined;
	const gate = deps.getGate();
	if (!gate) return undefined;

	const primaryUrl = extractPrimaryDownloadUrl(classification.command);
	const checksum = extractInlineChecksum(classification.command);
	const decision = await gate.evaluateAcquisition({
		objectiveId: deps.getObjectiveId(),
		request: deps.getRequest(),
		source: primaryUrl ?? classification.command,
		command: classification.command,
		...(checksum ? { checksum } : {}),
		dialect: toolName === "powershell" ? "powershell" : "posix",
		packageInstall: classification.reasons.includes("package_install"),
		unresolvedExecution: classification.reasons.includes("unresolved_execution"),
		...(classification.unresolvedReason ? { unresolvedReason: classification.unresolvedReason } : {}),
		signal,
	});
	deps.onDecision?.(decision, classification);

	if (decision.allowed) return undefined;

	if (decision.denied) {
		return {
			block: true,
			reason: `External acquisition blocked: ${decision.summaryEvent ?? "not authorized"}. Acquisition record ${decision.record.record_id}.`,
			failureCode: "owner_authorization_required",
		};
	}

	const resolved = decision.resolvedRoute;
	const replacement = resolved?.command
		? ` Run this instead: ${resolved.command}`
		: resolved
			? ` ${resolved.rationale}`
			: "";
	return {
		block: true,
		reason: `External acquisition replaced by a safer route (${decision.chosenRoute ?? "unresolved"}).${replacement} Acquisition record ${decision.record.record_id}.`,
	};
}
