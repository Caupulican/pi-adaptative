/** Shared resource profile blocks domain service relocated into its owning L3 package. */

import { isRecordObject } from "../util/value-guards.ts";
import type {
	ProfileDefinitionInput,
	ResourceProfileFilterSettings,
	ResourceProfileKind,
	ResourceProfileSettings,
} from "./settings-schema.ts";
import { RESOURCE_PROFILE_KINDS } from "./settings-schema.ts";

const RESOURCE_PROFILE_TAG_RE = /<resource-profile\b([^>]*)>([\s\S]*?)<\/resource-profile>/gi;
const RESOURCE_PROFILE_NAME_RE = /\bname\s*=\s*(?:"([^"]+)"|'([^']+)')/i;

export interface ParseResourceProfileBlocksOptions {
	/** Parse only these tag names. When omitted or empty, parse every resource-profile tag. */
	profileNames?: string[];
}

export interface ParseResourceProfileBlocksResult {
	profiles: Record<string, ResourceProfileSettings>;
	errors: string[];
}

function mergeStringArrays(target: string[] | undefined, source: string[] | undefined): string[] | undefined {
	if (!source || source.length === 0) return target;
	return [...new Set([...(target ?? []), ...source])];
}

export function mergeResourceProfileSettings(
	base: ResourceProfileSettings | undefined,
	override: ResourceProfileSettings | undefined,
): ResourceProfileSettings {
	const result: ResourceProfileSettings = { ...(base ?? {}) };
	if (!override) return result;
	for (const kind of RESOURCE_PROFILE_KINDS) {
		const incoming = override[kind];
		if (!incoming) continue;
		const existing = result[kind] ?? {};
		result[kind] = {
			allow: mergeStringArrays(existing.allow, incoming.allow),
			block: mergeStringArrays(existing.block, incoming.block),
		};
	}
	return result;
}

export function mergeResourceProfileMap(
	base: Record<string, ResourceProfileSettings> = {},
	override: Record<string, ResourceProfileSettings> = {},
): Record<string, ResourceProfileSettings> {
	const result: Record<string, ResourceProfileSettings> = { ...base };
	for (const [name, profile] of Object.entries(override)) {
		result[name] = mergeResourceProfileSettings(result[name], profile);
	}
	return result;
}

/** Retain only non-empty `block` lists from each profile, stripping all `allow` grants. */
export function extractProfileBlocksOnly(
	profiles: Record<string, ResourceProfileSettings>,
): Record<string, ResourceProfileSettings> {
	const result: Record<string, ResourceProfileSettings> = {};
	for (const [name, profile] of Object.entries(profiles)) {
		const blocksOnly: ResourceProfileSettings = {};
		let hasBlock = false;
		for (const kind of RESOURCE_PROFILE_KINDS) {
			const block = profile[kind]?.block;
			if (block?.length) {
				blocksOnly[kind] = { block: [...block] };
				hasBlock = true;
			}
		}
		if (hasBlock) result[name] = blocksOnly;
	}
	return result;
}

export function asStringArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const values = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
	return values.length > 0 ? values : undefined;
}

/** Normalize one already-validated filter object; callers retain their own invalid-input policy. */
export function normalizeResourceProfileFilter(filter: Record<string, unknown>): ResourceProfileFilterSettings {
	return {
		allow: asStringArray(filter.allow),
		block: asStringArray(filter.block),
	};
}

function normalizeResourceProfileSettings(value: unknown): ResourceProfileSettings {
	if (!isRecordObject(value)) {
		throw new Error("resource profile JSON must be an object");
	}
	const result: ResourceProfileSettings = {};
	for (const [kind, filterValue] of Object.entries(value)) {
		if (!RESOURCE_PROFILE_KINDS.includes(kind as ResourceProfileKind)) continue;
		if (!isRecordObject(filterValue)) continue;
		result[kind as ResourceProfileKind] = normalizeResourceProfileFilter(filterValue);
	}
	return result;
}

function extractProfileName(attrs: string): string | undefined {
	const match = attrs.match(RESOURCE_PROFILE_NAME_RE);
	return (match?.[1] ?? match?.[2])?.trim() || undefined;
}

export function parseResourceProfileBlocks(
	content: string,
	options: ParseResourceProfileBlocksOptions = {},
): ParseResourceProfileBlocksResult {
	return collectResourceProfileBlocks(content, options.profileNames, {});
}

/** Append the matching definitions in file order. Discovery callers retain their own file admission rules. */
export function collectResourceProfileBlocks(
	content: string,
	profileNames: readonly string[] | undefined,
	profiles: Record<string, ResourceProfileSettings>,
): ParseResourceProfileBlocksResult {
	const errors: string[] = [];
	const activeNames = profileNames?.length ? new Set(profileNames) : undefined;

	RESOURCE_PROFILE_TAG_RE.lastIndex = 0;
	for (const match of content.matchAll(RESOURCE_PROFILE_TAG_RE)) {
		const name = extractProfileName(match[1] ?? "");
		if (!name) {
			errors.push("resource-profile block is missing a name attribute");
			continue;
		}
		if (activeNames && !activeNames.has(name)) {
			continue;
		}
		try {
			const parsed = JSON.parse((match[2] ?? "").trim());
			profiles[name] = mergeResourceProfileSettings(profiles[name], normalizeResourceProfileSettings(parsed));
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			errors.push(`resource-profile ${name}: ${message}`);
		}
	}

	return { profiles, errors };
}

export function parseResourceProfileJson(json: string): ParseResourceProfileBlocksResult {
	try {
		const parsed: unknown = JSON.parse(json);
		if (!isRecordObject(parsed)) {
			throw new Error("resource profile JSON must be an object");
		}
		const profiles: Record<string, ResourceProfileSettings> = {};
		for (const [name, value] of Object.entries(parsed)) {
			profiles[name] = normalizeResourceProfileSettings(value);
		}
		return { profiles, errors: [] };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { profiles: {}, errors: [message] };
	}
}

export function parseResourceProfileInput(input: string): ParseResourceProfileBlocksResult {
	if (/<resource-profile\b/i.test(input)) {
		return parseResourceProfileBlocks(input);
	}
	return parseResourceProfileJson(input);
}

export function stripResourceProfileBlocks(content: string): string {
	return content.replace(RESOURCE_PROFILE_TAG_RE, "").trim();
}

/** One-shot resource profiles for CLI and SDK launches. These options are never persisted. */
export interface ResourceProfileOptions {
	/** Inline resource filters or complete situation profiles. */
	resourceProfileDefinitions?: Record<string, ResourceProfileSettings | ProfileDefinitionInput>;
	/** Definitions as JSON or <resource-profile> tag text. */
	resourceProfileJson?: string | string[];
	/** An explicit empty list clears the runtime selection. */
	resourceProfiles?: string[];
}

/** Apply options in launch order and report whether a preloaded session needs a reload. */
export function applyResourceProfileOptions(
	settings: {
		addInlineResourceProfileDefinitions(
			profiles: Record<string, ResourceProfileSettings | ProfileDefinitionInput>,
		): void;
		setRuntimeResourceProfiles(profileNames: string[]): void;
	},
	options: ResourceProfileOptions,
	orchestratedNames?: readonly string[],
	reportError?: (message: string) => void,
): boolean {
	const { resourceProfileDefinitions, resourceProfileJson, resourceProfiles } = options;
	if (orchestratedNames) settings.setRuntimeResourceProfiles([...orchestratedNames]);
	if (resourceProfileDefinitions) settings.addInlineResourceProfileDefinitions(resourceProfileDefinitions);
	const inputs = resourceProfileJson ? [resourceProfileJson].flat() : [];
	for (const input of inputs) {
		const { profiles, errors } = parseResourceProfileInput(input);
		if (reportError) for (const message of errors) reportError(message);
		settings.addInlineResourceProfileDefinitions(profiles);
	}
	if (!orchestratedNames && resourceProfiles !== undefined) settings.setRuntimeResourceProfiles(resourceProfiles);
	return (
		orchestratedNames !== undefined ||
		resourceProfileDefinitions !== undefined ||
		resourceProfileJson !== undefined ||
		resourceProfiles !== undefined
	);
}
