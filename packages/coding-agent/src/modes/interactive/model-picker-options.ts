/** Builds the model choices used by settings, profile, and independent peer pickers. */

import { type Api, type Model, modelsAreEqual } from "@caupulican/pi-ai";
import type { SelectItem } from "@caupulican/pi-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import { sameReviewModel } from "../../core/expert-routing/independence.ts";
import { interfaceText } from "../../core/language/interface-text.ts";
import { formatModelRef } from "../../core/models/model-identity.ts";
import { findExactModelReferenceMatch } from "../../core/models/model-resolver.ts";
import type { AdvisorSettings } from "../../core/settings/settings-schema.ts";
import type { AuthStatus } from "../../core/storage/auth-storage.ts";
import { catalogVisibilityLabel, modelsForDisplay } from "../../presentation/model-catalog.ts";
import { authStatusDetail } from "../../presentation/oauth-status.ts";

type Registry = AgentSession["modelRegistry"];

/** Preserve leading actions and only rebuild the ordered catalog when a saved model is missing. */
export function modelOptionsWithSaved(
	options: readonly SelectItem[],
	current: string | undefined,
	description: string,
	manual?: SelectItem,
): SelectItem[] {
	const seen = new Set<string>(manual ? [manual.value] : []);
	const items = options.filter(({ value }) => {
		if (seen.has(value)) return false;
		seen.add(value);
		return true;
	});
	if (current && !seen.has(current)) {
		// Only catalog choices carry provider/model references.
		const first = items.findIndex((item) => item.value.includes("/"));
		const models = first < 0 ? [] : items.splice(first);
		models.push({ value: current, label: current, description });
		items.push(...modelsForDisplay(models, (item) => item.value));
	}
	if (manual) items.push(manual);
	return items;
}

function settingsAuth(status: AuthStatus, subscription: boolean): [number, string] {
	const { auth } = interfaceText().autoLearn;
	if (status.oauth) return [1, subscription ? auth.subscription : "OAuth"];
	switch (status.source) {
		case "stored":
		case "session":
			return [2, auth.apiKey];
		case "runtime":
			return [3, status.label ? auth.runtime(status.label) : auth.runtimeApiKey];
		case "environment":
			return [4, status.label ? auth.environment(status.label) : auth.environmentApiKey];
		case "models_json_key":
			return [5, auth.modelsJsonKey];
		case "models_json_command":
			return [5, auth.modelsJsonCommand];
		case "fallback":
			return [5, status.label ?? auth.customConfig];
		default:
			return [6, auth.configured];
	}
}

function peerAuth(status: AuthStatus, subscription: boolean, configured: boolean): [number, string] {
	if (status.oauth) return [0, configured ? (subscription ? "Subscription" : "OAuth") : "unauthenticated"];
	const key = status.source === "stored" || status.source === "session";
	const priority = key ? 1 : status.source === "runtime" || status.source === "environment" ? 2 : 3;
	if (!configured) return [priority, "unauthenticated"];
	switch (status.source) {
		case "environment":
			return [priority, status.label ? `Env (${status.label})` : "Env API key"];
		case "stored":
		case "session":
			return [priority, "API key"];
		case "runtime":
			return [priority, status.label ?? "Runtime auth"];
		case "models_json_key":
		case "models_json_command":
			return [priority, "models.json"];
		case "fallback":
			return [priority, status.label ?? "Configured"];
		default:
			return [priority, "Configured"];
	}
}

export function modelPickerOptions(
	registry: Registry,
	lead: Model<Api> | undefined,
	advisor?: AdvisorSettings,
): {
	items: SelectItem[];
	modelsByRef: Map<string, Model<Api>>;
} {
	registry.refresh();
	const available = registry.getAvailable({ includeHidden: true });
	const modelsByRef = new Map<string, Model<Api>>();
	if (advisor) {
		for (const model of available) modelsByRef.set(formatModelRef(model), model);
		if (advisor.model && !modelsByRef.has(advisor.model)) {
			const pinned = findExactModelReferenceMatch(advisor.model, registry.getAll());
			if (pinned) modelsByRef.set(formatModelRef(pinned), pinned);
		}
	}
	const states = new Map<string, { status: AuthStatus; subscription: boolean; detail?: string }>();
	const rows = (advisor ? [...modelsByRef.values()] : available).map((model) => {
		const ref = formatModelRef(model);
		const provider = registry.getProviderDisplayName(model.provider);
		const current = modelsAreEqual(model, lead);
		const active = advisor ? Boolean(advisor.enabled && advisor.model === ref) : current;
		const parts: string[] = [];
		let state = states.get(model.provider);
		if (!state) {
			const status = registry.getProviderAuthStatus(model.provider);
			state = {
				status,
				subscription: !!status.oauth && registry.isUsingSubscription(model),
				detail: authStatusDetail(status)?.text,
			};
			states.set(model.provider, state);
		}
		const [priority, label] = advisor
			? peerAuth(state.status, state.subscription, registry.hasConfiguredAuth(model))
			: settingsAuth(state.status, state.subscription);
		if (advisor) {
			if (active) parts.push(advisor.thinkingLevel ? `✓ active (${advisor.thinkingLevel})` : "✓ active");
			if (sameReviewModel(model.id, lead?.id))
				parts.push(
					current
						? "(lead model · separate reviewer conversation)"
						: "(same model ID as lead · separate reviewer conversation)",
				);
		}
		parts.push(provider, label + (!advisor && current ? interfaceText().autoLearn.current : ""));
		if (state.detail) parts.push(state.detail);
		const visibility = catalogVisibilityLabel(model);
		if (visibility) parts.push(visibility);
		if (model.catalogMinimumPlan) parts.push(interfaceText().selectors.model.catalogPlan(model.catalogMinimumPlan));
		if (model.name && model.name !== model.id) parts.push(model.name);
		return {
			active,
			priority,
			provider,
			id: model.id,
			item: { value: ref, label: ref, description: parts.join(" · ") },
		};
	});
	const ordered = modelsForDisplay(
		rows,
		(row) => row.id,
		(a, b) =>
			Number(b.active) - Number(a.active) ||
			a.priority - b.priority ||
			a.provider.localeCompare(b.provider) ||
			a.id.localeCompare(b.id),
	);
	return { items: ordered.map((row) => row.item), modelsByRef };
}
