/** Model eligibility, operator pins and provider boundaries for both peer entry points. */
import { isDeepStrictEqual } from "node:util";
import type { Api, Model } from "@caupulican/pi-ai";
import { getSupportedThinkingLevels, resolveModelThinkingLevel } from "@caupulican/pi-ai/models";
import type { ThinkingLevel } from "../../kernel/index.ts";
import { isValidThinkingLevel, RANKED_THINKING_LEVELS } from "../../kernel/thinking-level.ts";
import { formatModelRef } from "../models/model-identity.ts";
import { sameReviewModel } from "./independence.ts";
import type { PeerReviewRequest } from "./peer-review-contract.ts";

interface LeadSnapshot {
	model: Model<Api>;
	thinkingLevel: ThinkingLevel;
}
export interface PeerAdvisorConfiguration {
	enabled: boolean;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	timeoutMs?: number;
	planThinkingLevel?: ThinkingLevel;
	error?: string;
	revision: number;
}
export interface PeerSelectionSource {
	getLead(): LeadSnapshot | undefined;
	/** Peer selection may include a pinned advisor outside the lead's cycling scope; runtime access policy still applies. */
	getModels(selectedRef?: string): readonly Model<Api>[];
	getAdvisorSettings(): PeerAdvisorConfiguration;
	subscribeAdvisorSettings(listener: () => void): () => void;
	hasAuth(model: Model<Api>): boolean;
	isExhausted(model: Model<Api>): boolean;
}

export interface PeerOption {
	ref: string;
	thinkingLevels: ThinkingLevel[];
	strongerThinkingLevels: ThinkingLevel[];
}
interface EligiblePeer {
	model: Model<Api>;
	option: PeerOption;
}
export interface PeerReviewOptions {
	status: "options";
	lead: { ref: string; thinkingLevel: ThinkingLevel } | undefined;
	strength: "optional_stronger_selection";
	peers: PeerOption[];
	consultation: { ref: string; thinkingLevel: ThinkingLevel } | { reason: string };
	configuration: Omit<PeerAdvisorConfiguration, "revision">;
	reason?: string;
}

export interface PeerSelection {
	ok: true;
	peer: string;
	thinkingLevel: ThinkingLevel;
	lead: LeadSnapshot;
	model: Model<Api>;
}

export class PeerReviewSelection {
	private readonly deps: PeerSelectionSource;
	constructor(deps: PeerSelectionSource) {
		this.deps = deps;
	}

	private eligible(lead: LeadSnapshot, selectedRef?: string, onlyRef = selectedRef): EligiblePeer[] {
		if (!isValidThinkingLevel(lead.thinkingLevel)) return [];
		const level = RANKED_THINKING_LEVELS.indexOf(lead.thinkingLevel);
		return this.deps.getModels(selectedRef).flatMap((model) => {
			const ref = formatModelRef(model);
			if ((onlyRef && onlyRef !== ref) || !this.deps.hasAuth(model) || this.deps.isExhausted(model)) return [];
			const thinkingLevels = getSupportedThinkingLevels(model).filter(isValidThinkingLevel);
			if (thinkingLevels.length === 0) return [];
			// Independence is a separate conversation. A stronger model still needs a different identity.
			const strongerThinkingLevels = sameReviewModel(model.id, lead.model.id)
				? []
				: thinkingLevels.filter((effort) => level >= 0 && RANKED_THINKING_LEVELS.indexOf(effort) > level);
			return [{ model, option: { ref, thinkingLevels, strongerThinkingLevels } }];
		});
	}

	assertAdvisorSettings(expected: PeerAdvisorConfiguration): void {
		const current = this.deps.getAdvisorSettings();
		if (
			current.revision !== expected.revision ||
			current.enabled !== expected.enabled ||
			current.model !== expected.model ||
			current.thinkingLevel !== expected.thinkingLevel ||
			current.timeoutMs !== expected.timeoutMs ||
			current.planThinkingLevel !== expected.planThinkingLevel ||
			current.error !== expected.error
		)
			throw new Error("Peer settings changed; review selection is stale.");
	}

	/** Bind the operator's choice before replay, journaling, or any paid review. */
	bind(
		request: PeerReviewRequest | undefined,
		settings: PeerAdvisorConfiguration,
	): PeerSelection | { ok: false; reason: string } {
		return this.resolve(request, settings, this.deps.getLead());
	}

	/** Preview and dispatch apply the same admission rules. Only a preview has already enumerated the pool. */
	private resolve(
		request: PeerReviewRequest | undefined,
		settings: PeerAdvisorConfiguration,
		lead: LeadSnapshot | undefined,
		pool?: readonly EligiblePeer[],
	): PeerSelection | { ok: false; reason: string } {
		if (settings.error) return { ok: false, reason: `Invalid peer settings: ${settings.error}` };
		if (!settings.enabled) return { ok: false, reason: "Peer is disabled. Enable it in /settings > Peer." };
		if (settings.model && request?.peer && request.peer !== settings.model)
			return { ok: false, reason: `Peer is set to ${settings.model}; omit peer or use the configured model.` };
		const isPlanOrConsult = !request || request.stage === "plan";
		const pinnedThinking =
			isPlanOrConsult && settings.planThinkingLevel !== undefined
				? settings.planThinkingLevel
				: settings.thinkingLevel;
		if (pinnedThinking && request?.thinkingLevel && request.thinkingLevel !== pinnedThinking)
			return {
				ok: false,
				reason: `Peer thinking is set to ${pinnedThinking}; omit thinkingLevel or use that level.`,
			};
		if (!lead) return { ok: false, reason: "No foreground model is available for an independent review." };
		// An unpinned consultation stays on the current lead. Never grant it the pinned-model pool exception.
		const peer = settings.model ?? (request ? request.peer : formatModelRef(lead.model));
		if (!peer) return { ok: false, reason: "Select a peer in /settings, or use peer options to choose one." };
		const candidate = (pool ?? this.eligible(lead, settings.model, peer)).find(({ option }) => option.ref === peer);
		if (!candidate)
			return {
				ok: false,
				reason: `Peer ${peer} is unavailable: it must be an authenticated model allowed by the current model scope, policy and quota.`,
			};
		if (
			!request &&
			(candidate.model.provider !== lead.model.provider ||
				candidate.model.api !== lead.model.api ||
				candidate.model.baseUrl !== lead.model.baseUrl)
		)
			return {
				ok: false,
				reason:
					"Automatic context cannot cross the lead provider, API or endpoint. Use peer review with explicitly selected evidence.",
			};
		const thinkingLevel =
			pinnedThinking ??
			request?.thinkingLevel ??
			(!request && !settings.model ? lead.thinkingLevel : resolveModelThinkingLevel(candidate.model, undefined));
		if (request?.selection === "stronger" && sameReviewModel(lead.model.id, candidate.model.id))
			return {
				ok: false,
				reason: "Same-model review uses an independent session. Stronger selection requires a distinct model.",
			};
		const levels =
			request?.selection === "stronger" ? candidate.option.strongerThinkingLevels : candidate.option.thinkingLevels;
		if (!levels.includes(thinkingLevel))
			return {
				ok: false,
				reason: `Peer ${peer} does not support the requested ${thinkingLevel} effort for this selection.`,
			};
		return { ok: true, peer, thinkingLevel, lead, model: candidate.model };
	}

	/** Check every authority and identity again after a wait before replaying or publishing a result. */
	currentFailure(
		requested: PeerReviewRequest | undefined,
		bound: PeerSelection,
		settings: PeerAdvisorConfiguration,
	): string | undefined {
		try {
			this.assertAdvisorSettings(settings);
		} catch (error) {
			return error instanceof Error ? error.message : "Peer settings changed.";
		}
		const current = this.bind(requested, settings);
		if (!current.ok) return current.reason;
		if (
			current.peer !== bound.peer ||
			current.thinkingLevel !== bound.thinkingLevel ||
			!isDeepStrictEqual(current.lead, bound.lead) ||
			!isDeepStrictEqual(current.model, bound.model)
		)
			return "Peer model, effort or foreground binding changed; review selection is stale.";
	}

	options(): PeerReviewOptions {
		const lead = this.deps.getLead();
		const settings = this.deps.getAdvisorSettings();
		const { revision: _revision, ...configuration } = settings;
		const pool =
			!configuration.error && configuration.enabled && lead ? this.eligible(lead, configuration.model) : [];
		const consultation = this.resolve(undefined, settings, lead, pool);
		const peers = pool
			.map(({ option }) => ({
				...option,
				thinkingLevels: configuration.thinkingLevel
					? option.thinkingLevels.filter((level) => level === configuration.thinkingLevel)
					: option.thinkingLevels,
				strongerThinkingLevels: configuration.thinkingLevel
					? option.strongerThinkingLevels.filter((level) => level === configuration.thinkingLevel)
					: option.strongerThinkingLevels,
			}))
			.filter((option) => option.thinkingLevels.length > 0);
		return {
			status: "options",
			lead: lead ? { ref: formatModelRef(lead.model), thinkingLevel: lead.thinkingLevel } : undefined,
			strength: "optional_stronger_selection",
			configuration,
			consultation: consultation.ok
				? { ref: consultation.peer, thinkingLevel: consultation.thinkingLevel }
				: { reason: consultation.reason },
			peers,
			...(configuration.error
				? { reason: `Invalid peer settings: ${configuration.error}` }
				: !configuration.enabled
					? { reason: "Peer is disabled. Enable it in /settings > Peer." }
					: !lead
						? { reason: "No foreground model is available for an independent review." }
						: peers.length === 0
							? {
									reason: configuration.model
										? `Configured peer ${configuration.model} is not currently eligible; check scope, policy, quota, authentication and effort.`
										: "No authenticated reviewer is eligible. Check model scope, access and quota.",
								}
							: {}),
		};
	}
}
