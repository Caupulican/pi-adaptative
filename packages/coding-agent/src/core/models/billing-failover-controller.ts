import { readFileSync, rmSync } from "node:fs";
import type { Api, AssistantMessage, Model } from "@caupulican/pi-ai";
import { modelsAreEqual } from "@caupulican/pi-ai/models";
import type { Agent } from "../../kernel/agent.ts";
import { type ClassifiedError, classifyFailure } from "../../kernel/reliability/index.ts";
import { interfaceText } from "../language/interface-text.ts";
import type { ModelRouterFailoverStatus } from "../model-router/status.ts";
import { providerExhaustionsDir } from "../provider-admission/ledger.ts";
import { providerRecordPath, providerRecordPaths } from "../provider-admission/record-storage.ts";
import { writeFileAtomicSync } from "../util/atomic-file.ts";
import type { TimerSource } from "../util/timer-port.ts";
import { decideBillingFailover } from "./billing-failover.ts";
import { defaultModelPerProvider, resolveDefaultModelForProvider } from "./model-resolver.ts";

/** The model registry members this module uses, declared by the module itself; the composition root passes the ModelRegistry. */
export interface BillingFailoverControllerModelSource {
	find(provider: string, modelId: string): Model<Api> | undefined;
	getAvailable?(): Model<Api>[];
	hasConfiguredAuth(model: Model<Api>): boolean;
	isUsingSubscription(model: Model<Api>): boolean;
}

/**
 * Which identity an exhaustion invalidates: one model deployment (`model`, the default) or every
 * model reached through the provider's credential (`provider`, recorded as `<provider>/*`).
 */
export type ExhaustionScope = "model" | "provider";

/** Share recorded expiries across processes on the admission clock. */
export function sharedExhaustions(agentDir: string, timers: TimerSource): ExhaustedProviderRegistry {
	const clock = timers.port("provider-admission");
	return new ExhaustedProviderRegistry(providerExhaustionsDir(agentDir), () => clock.now());
}

/**
 * Models and providers known to be exhausted (billing or quota). With a `storeDir` the registry is
 * also file-backed under `state/provider-admission/exhausted/`, so every pi process on the machine
 * shares what one of them learned instead of each rediscovering it against the same account. An
 * entry without an expiry lasts for the process that recorded it and is not shared.
 *
 * Every expiry is read and computed on `now`: the clock of the provider admission gate, which waits out a recorded
 * reset on its own alarms. Two clocks would let the gate's alarm fire at a reset this registry still holds.
 */
export class ExhaustedProviderRegistry {
	private readonly exhausted = new Map<string, number | undefined>();
	private readonly storeDir: string | undefined;
	/** Epoch milliseconds on the clock every expiry here is due on. */
	readonly now: () => number;

	constructor(storeDir?: string, now: () => number = Date.now) {
		this.storeDir = storeDir;
		this.now = now;
	}

	markExhausted(ref: string, until?: number, scope: ExhaustionScope = "model"): void {
		const key = scope === "provider" ? `${ref.split("/")[0]}/*` : ref;
		this.exhausted.set(key, until);
		if (this.storeDir && until !== undefined) {
			try {
				writeFileAtomicSync(
					providerRecordPath(this.storeDir, key, "ref"),
					`${JSON.stringify({ ref: key, until, pid: process.pid, recordedAt: this.now() })}\n`,
					{ mode: 0o600 },
				);
			} catch {
				// A failed share leaves the process-local record intact.
			}
		}
	}

	isExhausted(ref: string): boolean {
		return this.exhaustion(ref) !== undefined;
	}

	/** The exhaustion that holds for `ref` (its model entry, then its provider-wide entry), with its reset time when one was recorded. */
	exhaustion(ref: string): { readonly until: number | undefined } | undefined {
		const providerWide = `${ref.split("/")[0]}/*`;
		for (const key of ref === providerWide ? [ref] : [ref, providerWide]) {
			if (this.isExhaustedKey(key)) return { until: this.exhausted.get(key) };
		}
		return undefined;
	}

	private isExhaustedKey(key: string): boolean {
		if (this.exhausted.has(key)) {
			const until = this.exhausted.get(key);
			if (until === undefined || this.now() < until) return true;
			this.exhausted.delete(key);
		}
		if (!this.storeDir) return false;
		const path = providerRecordPath(this.storeDir, key, "ref");
		const record = this.readShared(path);
		// Escaped file names can collide. A different model's record never proves exhaustion for this one.
		if (record?.ref !== key) return false;
		const shared = record.until;
		if (typeof shared !== "number" || !Number.isFinite(shared)) return false;
		if (this.now() < shared) {
			this.exhausted.set(key, shared);
			return true;
		}
		rmSync(path, { force: true });
		return false;
	}

	private readShared(path: string): { ref: string; until?: unknown } | undefined {
		try {
			const record = JSON.parse(readFileSync(path, "utf-8"));
			if (typeof record?.ref === "string") return record;
		} catch {
			// A missing or half-written entry names nothing yet.
		}
		return undefined;
	}

	private *sharedEntries() {
		if (!this.storeDir) return;
		for (const path of providerRecordPaths(this.storeDir)) {
			const record = this.readShared(path);
			if (record) yield { path, ref: record.ref };
		}
	}

	/**
	 * Forget every exhaustion recorded for a provider (its models and its provider-wide entry), in
	 * this process and the shared store: the account's limits were reset, so none of them holds.
	 */
	clearProvider(provider: string): void {
		const matches = (key: string) => key.split("/")[0] === provider;
		for (const key of [...this.exhausted.keys()]) if (matches(key)) this.exhausted.delete(key);
		for (const { path, ref } of this.sharedEntries()) {
			if (!matches(ref)) continue;
			try {
				rmSync(path, { force: true });
			} catch {
				// A reset still clears other models when one file cannot be removed.
			}
		}
	}

	snapshot(): string[] {
		const keys = new Set(this.exhausted.keys());
		for (const { ref } of this.sharedEntries()) keys.add(ref);
		return [...keys].filter((key) => this.isExhaustedKey(key)).sort();
	}
}

export interface BillingFailoverControllerDeps {
	agent: Agent;
	/**
	 * Moves work off the exhausted model: a routed turn's model inside that turn, otherwise the session
	 * model, recorded like any other session model change. A routed turn's model is never the session's.
	 * Returns the model the work actually continues on, or undefined when nothing could take it.
	 */
	applyFailoverModel(failed: Model<Api>, hop: Model<Api>): Model<Api> | undefined;
	/** The router's usable model for the work when there is no same-provider hop (see `BillingFailoverInput.fallback`). */
	resolveFallbackModel?(failed: Model<Api>): Model<Api> | undefined;
	/** The session never leaves its model (`pinnedModel`): its quota failure halts instead of moving the work. */
	isModelPinned?(): boolean;
	modelRegistry: BillingFailoverControllerModelSource;
	emit(event: { type: "warning"; message: string }): void;
	exhausted: ExhaustedProviderRegistry;
	subscriptionHop?: boolean;
	recordFailure?(args: {
		provider?: string;
		modelId?: string;
		message: string;
		classified: ReturnType<typeof classifyFailure>;
	}): void;
}

/** Whether a billing/quota failure was handled, and where the work continues when it moved to another model. */
export interface BillingFailoverOutcome {
	handled: boolean;
	continuedOn?: string;
}

export class BillingFailoverController {
	private readonly deps: BillingFailoverControllerDeps;
	private lastNotice: string | undefined;

	constructor(deps: BillingFailoverControllerDeps) {
		this.deps = deps;
	}

	isExhausted(ref: string): boolean {
		return this.deps.exhausted.isExhausted(ref);
	}

	exhaustion(ref: string): { readonly until: number | undefined } | undefined {
		return this.deps.exhausted.exhaustion(ref);
	}

	clearProviderExhaustion(provider: string): void {
		this.deps.exhausted.clearProvider(provider);
	}

	/** A lane other than the foreground (a worker) ran the model out of quota: nothing routes to it again. */
	markModelExhausted(ref: string, retryAfterMs?: number): void {
		this.deps.exhausted.markExhausted(ref, expiryFromRetryAfter(retryAfterMs, this.deps.exhausted.now()));
	}

	snapshotExhausted(): string[] {
		return this.deps.exhausted.snapshot();
	}

	getLastNotice(): string | undefined {
		return this.lastNotice;
	}

	getStatus(): ModelRouterFailoverStatus {
		return { exhausted: this.snapshotExhausted(), lastNotice: this.lastNotice };
	}

	async handleAssistantError(
		message: AssistantMessage,
		classified?: ClassifiedError,
	): Promise<BillingFailoverOutcome> {
		if (message.stopReason !== "error") return { handled: false };
		classified ??= classifyFailure({ message: message.errorMessage ?? "", provider: message.provider });
		if (classified.reason !== "billing_or_quota") return { handled: false };
		const identity = { provider: message.provider, id: message.model };
		const failedRef = `${identity.provider}/${identity.id}`;
		this.deps.exhausted.markExhausted(
			failedRef,
			expiryFromRetryAfter(classified.retryAfterMs, this.deps.exhausted.now()),
		);

		const current = this.deps.agent.state.model;
		const { notice, continuedOn } = modelsAreEqual(current, identity)
			? this.resolveFailover(current, failedRef)
			: { notice: interfaceText().notices.billingFailover.halted(failedRef) };
		this.lastNotice = notice;
		this.deps.emit({ type: "warning", message: notice });
		return continuedOn
			? { handled: true, continuedOn: `${continuedOn.provider}/${continuedOn.id}` }
			: { handled: true };
	}

	private resolveFailover(failedModel: Model<Api>, failedRef: string): { notice: string; continuedOn?: Model<Api> } {
		const pinned = this.deps.isModelPinned?.() === true;
		const available = this.deps.modelRegistry.getAvailable?.();
		const dynamicDefault = available ? resolveDefaultModelForProvider(failedModel.provider, available) : undefined;
		const defaultModelId =
			dynamicDefault?.id ??
			(Object.hasOwn(defaultModelPerProvider, failedModel.provider)
				? defaultModelPerProvider[failedModel.provider as keyof typeof defaultModelPerProvider]
				: undefined);
		const hop =
			dynamicDefault ??
			(defaultModelId ? this.deps.modelRegistry.find(failedModel.provider, defaultModelId) : undefined);
		// Resolved after the failed model is marked exhausted, so the router never hands it back.
		const fallback = pinned ? undefined : this.deps.resolveFallbackModel?.(failedModel);
		const action = decideBillingFailover({
			pinned,
			failedModel: { provider: failedModel.provider, id: failedModel.id },
			billingClass: this.deps.modelRegistry.isUsingSubscription(failedModel) ? "subscription" : "metered",
			providerDefaultModelId: defaultModelId,
			hopResolvesWithAuth: Boolean(hop && this.deps.modelRegistry.hasConfiguredAuth(hop)),
			hopExhausted: hop ? this.deps.exhausted.isExhausted(`${hop.provider}/${hop.id}`) : false,
			subscriptionHop: this.deps.subscriptionHop,
			...(fallback ? { fallback: { provider: fallback.provider, modelId: fallback.id } } : {}),
		});
		let continuedOn: Model<Api> | undefined;
		if (action.action === "failover") {
			const target = hop && action.to.provider === hop.provider && action.to.modelId === hop.id ? hop : fallback;
			continuedOn = target ? this.deps.applyFailoverModel(failedModel, target) : undefined;
		}
		// The notice names where the work actually continues: inside a routed turn that is the turn's own
		// replacement, not necessarily the model the decision proposed. A move nothing took halts the work.
		const notices = interfaceText().notices.billingFailover;
		const notice = continuedOn
			? notices.continuing(failedModel.id, `${continuedOn.provider}/${continuedOn.id}`)
			: action.action === "failover"
				? notices.halted(failedRef)
				: action.notice;
		return { notice, continuedOn };
	}
}

/** When a recorded exhaustion ends: `retryAfterMs` from `nowMs`, or undefined when the provider gave no reset. */
export function expiryFromRetryAfter(retryAfterMs: number | undefined, nowMs: number): number | undefined {
	return retryAfterMs === undefined ? undefined : nowMs + retryAfterMs;
}
