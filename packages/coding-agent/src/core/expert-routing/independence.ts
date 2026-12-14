/**
 * Team Independence Validator.
 * Enforces strict diversity and independence constraints across team bindings.
 * Implements DIVERSITY_AND_INDEPENDENCE.md and HM11-040 through HM11-044.
 */

import type { ExpertBinding } from "./contracts.ts";
import type { ExpertIndependenceLevel } from "./vocabulary.ts";

/** Changing providers does not create model diversity. Conversation isolation is a separate property. */
export function sameReviewModel(id: string, otherId: string | undefined): boolean {
	return id === otherId;
}

export interface IndependenceValidationResult {
	readonly valid: boolean;
	readonly reason?: string;
}

export type ModelFamilyResolver = (modelId: string, provider: string) => string | undefined;

/**
 * Built-in heuristic model family resolver for well-known providers.
 */
export function defaultModelFamilyResolver(modelId: string, provider: string): string | undefined {
	const lower = modelId.toLowerCase();
	if (provider === "anthropic" || lower.includes("claude")) {
		if (lower.includes("opus")) return "claude-opus";
		if (lower.includes("sonnet")) return "claude-sonnet";
		if (lower.includes("haiku")) return "claude-haiku";
		if (lower.includes("fable")) return "claude-fable";
		return "claude";
	}
	if (
		provider === "openai" ||
		provider === "openai-codex" ||
		lower.includes("gpt") ||
		lower.startsWith("o1") ||
		lower.startsWith("o3") ||
		lower.startsWith("o4")
	) {
		if (lower.includes("gpt-4o")) return "gpt-4o";
		if (lower.startsWith("o1") || lower.startsWith("o3") || lower.startsWith("o4")) return "openai-reasoning";
		if (lower.includes("astra")) return "gpt-astra";
		if (lower.includes("sol")) return "gpt-sol";
		if (lower.includes("terra")) return "gpt-terra";
		if (lower.includes("luna")) return "gpt-luna";
		return "gpt";
	}
	if (provider === "google" || provider === "google-antigravity" || lower.includes("gemini")) {
		if (lower.includes("neon")) return "gemini-neon";
		if (lower.includes("argon")) return "gemini-argon";
		if (lower.includes("carbon")) return "gemini-carbon";
		if (lower.includes("hydrogen")) return "gemini-hydrogen";
		if (lower.includes("pro")) return "gemini-pro";
		if (lower.includes("flash")) return "gemini-flash";
		return "gemini";
	}
	if (provider === "xai" || lower.includes("grok")) {
		return "grok";
	}
	if (provider === "deepseek" || lower.includes("deepseek")) {
		if (lower.includes("r1")) return "deepseek-reasoner";
		return "deepseek-chat";
	}
	if (provider === "meta" || lower.includes("llama")) {
		return "llama";
	}
	if (provider === "mistral" || lower.includes("mistral") || lower.includes("codestral")) {
		return "mistral";
	}
	return undefined;
}

export class TeamIndependenceValidator {
	private readonly familyResolver?: ModelFamilyResolver;

	constructor(familyResolver?: ModelFamilyResolver) {
		this.familyResolver = familyResolver;
	}

	static validate(
		bindings: readonly ExpertBinding[],
		level: ExpertIndependenceLevel,
		options?: {
			priorBindings?: readonly ExpertBinding[];
			modelFamilyResolver?: ModelFamilyResolver;
		},
	): IndependenceValidationResult {
		const instance = new TeamIndependenceValidator(options?.modelFamilyResolver);
		return instance.validate(bindings, level, options);
	}

	validate(
		bindings: readonly ExpertBinding[],
		level: ExpertIndependenceLevel,
		options?: {
			priorBindings?: readonly ExpertBinding[];
			modelFamilyResolver?: ModelFamilyResolver;
		},
	): IndependenceValidationResult {
		if (level === "none" || level === "fresh_context") {
			return { valid: true };
		}

		// 1. distinct_profile: role/thinking/model or profile_id cannot be identical within team
		if (level === "distinct_profile") {
			const profiles = new Set<string>();
			for (const b of bindings) {
				const key =
					b.profile_id ?? `${b.role ?? "worker"}:${b.thinking_level ?? "off"}:${b.provider}/${b.model_id}`;
				if (profiles.has(key)) {
					return {
						valid: false,
						reason: `Team contains duplicate expert profile '${key}' violating distinct_profile`,
					};
				}
				profiles.add(key);
			}
			return { valid: true };
		}

		const resolver = options?.modelFamilyResolver ?? this.familyResolver;
		if (level === "distinct_family" && !resolver) {
			return {
				valid: false,
				reason: "Model family resolution is unsupported in current configuration; cannot enforce distinct_family",
			};
		}
		const dimension = level === "distinct_model" ? "model" : level === "distinct_provider" ? "provider" : "family";
		const identity = (binding: ExpertBinding) => {
			if (level === "distinct_model") return binding.model_id;
			if (level === "distinct_provider") return binding.provider;
			return resolver?.(binding.model_id, binding.provider);
		};
		const team = new Map<string, string>();
		for (const binding of bindings) {
			const key = identity(binding);
			const ref = `${binding.provider}/${binding.model_id}`;
			if (!key) {
				return {
					valid: false,
					reason: `Could not resolve model family for '${ref}'; distinct_family cannot be validated`,
				};
			}
			const label = level === "distinct_model" ? ref : key;
			if (team.has(key)) {
				const kind = level === "distinct_family" ? "model family" : dimension;
				return { valid: false, reason: `Team contains duplicate ${kind} '${label}' violating ${level}` };
			}
			team.set(key, label);
		}
		if (team.size && options?.priorBindings?.length) {
			const prior = new Set(options.priorBindings.map(identity));
			for (const [key, label] of team) {
				if (prior.has(key)) {
					return {
						valid: false,
						reason: `Binding ${dimension} '${label}' matches prior attempt ${dimension} violating ${level}`,
					};
				}
			}
		}
		return { valid: true };
	}
}
