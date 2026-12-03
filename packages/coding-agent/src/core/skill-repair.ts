import { createHash } from "node:crypto";
import { type Stats, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { parseFrontmatter } from "../utils/frontmatter.ts";
import { withSkillDefinitionLock } from "./skill-mutation.ts";
import {
	MAX_ACTIVE_SKILL_BODY_BYTES,
	MAX_SKILL_DESCRIPTION_LENGTH,
	MAX_SKILL_FRONTMATTER_BYTES,
	type SkillFrontmatter,
} from "./skills.ts";
import { writeFileAtomicSync } from "./util/atomic-file.ts";
import { readBoundedTextFileSync } from "./util/bounded-file.ts";

export interface SkillInspectSuccess {
	ok: true;
	name: string;
	description: string;
	body: string;
	version: string;
	filePath: string;
}

export type SkillInspectResult =
	| SkillInspectSuccess
	| { ok: false; reason: "not_found" | "read_failed"; message: string };

export interface SkillRepairSuccess {
	ok: true;
	name: string;
	filePath: string;
	version: string;
	warnings?: readonly string[];
}

export const ADVISORY_MAX_SKILL_LINES = 150;
export const FRONT_LOADED_TRIGGER_CHARS = 240;

const SESSION_UUID_GLOBAL_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const PLACEHOLDER_UUIDS = new Set(["00000000-0000-0000-0000-000000000000", "ffffffff-ffff-ffff-ffff-ffffffffffff"]);
const SESSION_IDENTIFIER_RE =
	/\bsession[_-]?id\s*[:=]\s*["']?[A-Za-z0-9_-]{8,}|(?<![A-Za-z0-9_])\/sessions\/[A-Za-z0-9_-]{8,}/i;
const TEMP_DIR_LEAK_RE =
	/(?:\/(?:private\/)?(?:tmp|var\/tmp|var\/folders\/[^\s"'`)]+)|[a-z]:\/(?:users\/[^/\s]+\/appdata\/local\/temp|windows\/temp))\/pi-[^\s"'`)]+/i;

function hasSessionUuidLeak(text: string): boolean {
	for (const match of text.matchAll(SESSION_UUID_GLOBAL_RE)) {
		if (!PLACEHOLDER_UUIDS.has(match[0].toLowerCase())) return true;
	}
	return false;
}

function findHygieneLeakError(
	section: "description" | "body",
	text: string,
	normalizedSystemTmp: string,
): string | undefined {
	if (hasSessionUuidLeak(text) || SESSION_IDENTIFIER_RE.test(text)) {
		return `Repaired skill (${section}) must not embed session UUIDs or session identifiers.`;
	}
	const normalized = text.replaceAll("\\", "/").toLowerCase();
	const hasSystemTempLeak = normalizedSystemTmp.length > 0 && normalized.includes(`${normalizedSystemTmp}/pi-`);
	if (hasSystemTempLeak || TEMP_DIR_LEAK_RE.test(normalized)) {
		return `Repaired skill (${section}) must not embed ephemeral OS temp-directory paths.`;
	}
	return undefined;
}

export interface SkillHygieneAudit {
	error?: string;
	warnings: readonly string[];
}

export function auditSkillHygiene(description: string, body: string): SkillHygieneAudit {
	const normalizedSystemTmp = tmpdir().replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
	const error =
		findHygieneLeakError("description", description, normalizedSystemTmp) ??
		findHygieneLeakError("body", body, normalizedSystemTmp);
	if (error) {
		return {
			error,
			warnings: [],
		};
	}

	const warnings: string[] = [];
	if (description.length > FRONT_LOADED_TRIGGER_CHARS) {
		warnings.push(
			`Description is ${description.length} chars; front-load trigger cues within the first ${FRONT_LOADED_TRIGGER_CHARS} chars used during discovery.`,
		);
	}
	const lineCount = body.trim().length === 0 ? 0 : body.trim().split(/\r?\n/).length;
	if (lineCount > ADVISORY_MAX_SKILL_LINES) {
		warnings.push(
			`Skill body is ${lineCount} lines (advisory target <= ${ADVISORY_MAX_SKILL_LINES} lines); consider keeping procedures concise or moving details to references.`,
		);
	}
	return { warnings };
}

export type SkillRepairResult =
	| SkillRepairSuccess
	| {
			ok: false;
			reason:
				| "invalid_body"
				| "body_too_large"
				| "not_found"
				| "stale_source"
				| "evolution_held"
				| "write_failed"
				| "evolution_disallowed";
			message: string;
	  };

export interface SkillRepairInput {
	name: string;
	body: string;
	expectedVersion: string;
	expectedCanonicalFile?: string;
	description?: string;
}

export function computeSkillDigest(raw: string): string {
	return createHash("sha256").update(raw, "utf8").digest("hex");
}

export function inspectSkillFile(filePath: string, name: string): SkillInspectResult {
	let stat: Stats;
	try {
		stat = statSync(filePath);
	} catch (error) {
		return {
			ok: false,
			reason: "read_failed",
			message: `Failed to stat skill file: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	let raw: string;
	try {
		raw = readBoundedTextFileSync(
			filePath,
			MAX_ACTIVE_SKILL_BODY_BYTES + MAX_SKILL_FRONTMATTER_BYTES,
			`Skill ${JSON.stringify(name)}`,
		);
	} catch (error) {
		return {
			ok: false,
			reason: "read_failed",
			message: `Failed to read skill file: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	const parsed = parseFrontmatter<SkillFrontmatter>(raw);
	const digest = computeSkillDigest(raw);
	const version = `${stat.mtimeMs}:${digest}`;
	return {
		ok: true,
		name,
		description: parsed.frontmatter.description ?? "",
		body: parsed.body,
		version,
		filePath,
	};
}

type SkillRepairFailure = Extract<SkillRepairResult, { ok: false }>;

export interface PreparedSkillRepair {
	ok: true;
	filePath: string;
	previous: string;
	content: string;
	expectedDigest: string;
	warnings: readonly string[];
}

export function prepareSkillRepairFile(
	filePath: string,
	input: SkillRepairInput,
	fallbackDescription?: string,
): PreparedSkillRepair | SkillRepairFailure {
	try {
		return withSkillDefinitionLock(filePath, undefined, (canonicalFile) =>
			prepareSkillRepairLocked(canonicalFile, input, fallbackDescription),
		);
	} catch (error) {
		return { ok: false, reason: "write_failed", message: `Skill mutation lock failed: ${String(error)}` };
	}
}

export function repairSkillFile(
	filePath: string,
	input: SkillRepairInput,
	fallbackDescription?: string,
): SkillRepairResult {
	try {
		return withSkillDefinitionLock(filePath, undefined, (canonicalFile) => {
			const prepared = prepareSkillRepairLocked(canonicalFile, input, fallbackDescription);
			if (!prepared.ok) return prepared;
			writeFileAtomicSync(canonicalFile, prepared.content);
			const { mtimeMs } = statSync(canonicalFile);
			return {
				ok: true,
				name: input.name,
				filePath: canonicalFile,
				version: `${mtimeMs}:${prepared.expectedDigest}`,
				...(prepared.warnings.length ? { warnings: prepared.warnings } : {}),
			};
		});
	} catch (error) {
		return { ok: false, reason: "write_failed", message: `Failed to write skill file: ${String(error)}` };
	}
}

function prepareSkillRepairLocked(
	filePath: string,
	input: SkillRepairInput,
	fallbackDescription?: string,
): PreparedSkillRepair | SkillRepairFailure {
	if (input.expectedCanonicalFile !== undefined && input.expectedCanonicalFile !== filePath) {
		return {
			ok: false,
			reason: "stale_source",
			message: "The skill's physical file changed after comparison review.",
		};
	}
	const trimmedBody = input.body.trim();
	if (!trimmedBody) {
		return { ok: false, reason: "invalid_body", message: "Skill repair requires body content." };
	}
	const bodyBytes = Buffer.byteLength(trimmedBody, "utf8");
	if (bodyBytes > MAX_ACTIVE_SKILL_BODY_BYTES) {
		return {
			ok: false,
			reason: "body_too_large",
			message: `Repaired skill body exceeds ${MAX_ACTIVE_SKILL_BODY_BYTES} bytes.`,
		};
	}
	let currentStat: Stats;
	try {
		currentStat = statSync(filePath);
	} catch (error) {
		return {
			ok: false,
			reason: "write_failed",
			message: `Failed to stat skill file: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	let raw: string;
	try {
		raw = readBoundedTextFileSync(
			filePath,
			MAX_ACTIVE_SKILL_BODY_BYTES + MAX_SKILL_FRONTMATTER_BYTES,
			`Skill ${JSON.stringify(input.name)}`,
		);
	} catch (error) {
		return {
			ok: false,
			reason: "write_failed",
			message: `Failed to read skill file: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	const currentDigest = computeSkillDigest(raw);
	const currentVersion = `${currentStat.mtimeMs}:${currentDigest}`;

	if (input.expectedVersion !== currentVersion) {
		return {
			ok: false,
			reason: "stale_source",
			message: `Skill source has changed on disk since last read (expected version ${JSON.stringify(input.expectedVersion)}, found ${JSON.stringify(currentVersion)}).`,
		};
	}

	const parsed = parseFrontmatter<SkillFrontmatter>(raw);
	const description = input.description?.trim() || parsed.frontmatter.description || fallbackDescription || "";
	if (description.length > MAX_SKILL_DESCRIPTION_LENGTH) {
		return {
			ok: false,
			reason: "invalid_body",
			message: `Repaired skill description exceeds ${MAX_SKILL_DESCRIPTION_LENGTH} characters.`,
		};
	}

	const hygiene = auditSkillHygiene(description, trimmedBody);
	if (hygiene.error) {
		return {
			ok: false,
			reason: "invalid_body",
			message: hygiene.error,
		};
	}

	const frontmatterObj: Record<string, unknown> = {
		...parsed.frontmatter,
		name: input.name,
		description,
	};
	const frontmatterLines = [
		"---",
		...Object.entries(frontmatterObj).map(([key, val]) => `${key}: ${JSON.stringify(val)}`),
		"---",
	];
	const frontmatterText = frontmatterLines.join("\n");
	const frontmatterBytes = Buffer.byteLength(frontmatterText, "utf8");
	if (frontmatterBytes > MAX_SKILL_FRONTMATTER_BYTES) {
		return {
			ok: false,
			reason: "invalid_body",
			message: `Repaired skill frontmatter exceeds ${MAX_SKILL_FRONTMATTER_BYTES} bytes.`,
		};
	}

	const newContent = `${frontmatterText}\n\n${trimmedBody}\n`;
	const totalBytes = Buffer.byteLength(newContent, "utf8");
	if (totalBytes > MAX_ACTIVE_SKILL_BODY_BYTES + MAX_SKILL_FRONTMATTER_BYTES) {
		return {
			ok: false,
			reason: "body_too_large",
			message: `Repaired skill file exceeds ${MAX_ACTIVE_SKILL_BODY_BYTES + MAX_SKILL_FRONTMATTER_BYTES} bytes.`,
		};
	}

	return {
		ok: true,
		filePath,
		previous: raw,
		content: newContent,
		expectedDigest: computeSkillDigest(newContent),
		warnings: hygiene.warnings,
	};
}
