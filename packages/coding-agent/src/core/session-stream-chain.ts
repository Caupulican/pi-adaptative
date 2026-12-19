import { type AssistantMessage, RequestAuthorityRefusedError } from "@caupulican/pi-ai";
import { createAssistantMessageEventStream } from "@caupulican/pi-ai/event-stream";
import {
	dispatchGuardedProviderRequest,
	streamSimple,
	throwIfAbortedOrAuthorityRefused,
} from "@caupulican/pi-ai/stream";
import { createEmptyUsage } from "@caupulican/pi-ai/usage";
import type { StreamFn } from "../kernel/index.ts";
import { type StreamIdleOptions, withStreamIdleWatchdog } from "../kernel/reliability/index.ts";
import type { SessionManager } from "../kernel/session/session-manager.ts";
import { accountWindowsFor } from "./fleet/capacity/account-window.ts";
import type { ModelAdaptationStore } from "./models/adaptation-store.ts";
import { isLocalExecutionModel } from "./models/model-endpoint.ts";
import { formatModelRef } from "./models/model-identity.ts";
import {
	DEFAULT_ADAPTIVE_STREAM_IDLE_CEILING_MS,
	estimateContextPromptTokens,
	resolveAdaptiveStreamIdleOptions,
	withModelPerfProfile,
} from "./models/perf-profile.ts";
import { resolveProviderAccountKey } from "./provider-admission/account-key.ts";
import { isEmergencyStopEngaged, subscribeEmergencyStop } from "./provider-admission/emergency-stop.ts";
import {
	type ModelExhaustion,
	PROVIDER_ADMISSION_CUSTOM_TYPE,
	type ProviderAdmissionWaitEvent,
	withProviderAdmission,
} from "./provider-admission/gate.ts";
import {
	currentProviderLane,
	type ProviderRequestLane,
	perfAttributionKey,
} from "./provider-admission/lane-context.ts";
import type { ProviderAdmissionLedger } from "./provider-admission/ledger.ts";
import type { ProviderLimitStore } from "./provider-admission/limit-state.ts";
import { transportSessionOptions } from "./provider-session-identity.ts";
import { isCredentialSecretKey } from "./secrets/credential-content-mock.ts";
import { CredentialContentProjectionError } from "./secrets/credential-model-content.ts";
import { CredentialRequestProjection } from "./secrets/credential-request-projection.ts";
import { createTokenShapeRedactor } from "./security/secret-text.ts";
import type {
	ResolvedFleetSettings,
	ResolvedProviderAdmissionSettings,
	StreamStallModelClass,
	StreamStallSettings,
} from "./settings/settings-schema.ts";
import type { AuthCredential } from "./storage/auth-storage.ts";
import { resolveStreamStallBudget } from "./stream-stall-budget.ts";
import { constrainStreamIdleToHttpTimeout } from "./util/http-dispatcher.ts";

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface SessionStreamChainSettingsSource {
	getHttpIdleTimeoutMs(): number;
	getFleetSettings(): ResolvedFleetSettings;
	getProviderAdmissionSettings(): ResolvedProviderAdmissionSettings;
	getStreamStallSettings(modelClass: StreamStallModelClass): StreamStallSettings;
}

/**
 * The session's provider stream chain, innermost first:
 *
 *  1. perf profile: one sample per provider stream (request-to-first-token, stalls);
 *  2. idle watchdog: a silently dead connection is aborted and surfaced as a retryable stall;
 *  3. machine-wide admission: every lane honours a recorded provider limit (a 429 or exhausted
 *     window another process saw), worker and background lanes wait at a provider's configured
 *     in-flight limit and while the emergency stop is engaged; the owner's foreground lane is never
 *     held for capacity or the stop.
 *
 * Admission sits OUTSIDE the watchdog and the profiler on purpose: time spent waiting for a
 * shared-account slot is neither a connect stall nor the model's time to first token. The chain
 * is built once per session and installed exactly once; wrapping breaks the
 * `streamFn === streamSimple` identity the auth-injection checks use, so the result carries a
 * rawness marker (`isRawStreamSimpleFn`) that records whether the base was the raw provider entry.
 */

const RAW_STREAM_MARKER = Symbol.for("pi.rawStreamSimple");
const GUARDED_HANDOFF_MARKER = Symbol.for("pi.guardedProviderHandoff");

/** Marks a harness-owned base stream wrapper that always dispatches through `streamSimple` (physical guard boundary). */
export function markGuardedProviderHandoffStream(fn: StreamFn): StreamFn {
	Object.defineProperty(fn, GUARDED_HANDOFF_MARKER, { value: true });
	return fn;
}

function isGuardedProviderHandoffStream(fn: StreamFn): boolean {
	return fn === streamSimple || (fn as { [GUARDED_HANDOFF_MARKER]?: boolean })[GUARDED_HANDOFF_MARKER] === true;
}

/**
 * True when `fn` is the raw `streamSimple` provider entry, directly or as the base this chain
 * wrapped. Callers use it to decide whether request auth must be injected explicitly.
 */
export function isRawStreamSimpleFn(fn: StreamFn): boolean {
	return fn === streamSimple || (fn as { [RAW_STREAM_MARKER]?: boolean })[RAW_STREAM_MARKER] === true;
}

export interface SessionStreamChainInput {
	baseStreamFn: StreamFn;
	settingsManager: SessionStreamChainSettingsSource;
	sessionManager: SessionManager;
	modelAdaptationStore: ModelAdaptationStore;
	providerAdmissionLedger: ProviderAdmissionLedger;
	providerLimitStore: ProviderLimitStore;
	/** The host's quota exhaustion for a `provider/model` ref, read at each request's admission. */
	modelExhaustion: (modelRef: string) => ModelExhaustion | undefined;
	/** The agent directory whose ESTOP sentinel pauses new worker and background requests. */
	agentDir: string;
	/** Credentials, so limits and in-flight counts key on provider plus account (see account-key.ts). */
	authStorage: {
		get(provider: string): AuthCredential | undefined;
		getOAuthRequestHeaders(provider: string, apiKey: string): Record<string, string> | undefined;
		getOAuthRequestProjection(
			provider: string,
			apiKey: string,
		): {
			credentialHeaders?: Record<string, string>;
			providerRequestContext?: Readonly<Record<string, unknown>>;
		};
	};
	/** The current host credential boundary; looked up lazily for each request. */
	redactSensitiveText?: (text: string, additionalValues?: readonly string[]) => string;
	/** Precomputed exact-value redactor used for every string in this request. */
	createSensitiveTextRedactor?: (additionalValues?: readonly string[]) => (text: string) => string;
	/** Snapshot host credential values once at the request boundary, without refreshing providers. */
	getSensitiveValues?: () => readonly string[] | Promise<readonly string[]>;
	/** Live wait notifications for the operator's activity lane. */
	onWait?: (event: ProviderAdmissionWaitEvent) => void;
	/** The output repetition guard's threshold follows the model's capability tier. */
	getRepetitionGuardRepeats: () => number;
	/** Test-only stream-idle override, read per request (see `setStreamIdleOptionsForTests`). */
	getStreamIdleOptionsOverride: () => Partial<StreamIdleOptions> | undefined;
}

type CredentialRequestOptions = NonNullable<Parameters<StreamFn>[2]> & {
	credentialHeaders?: Record<string, string>;
};

function requestCredentialValues(options: Parameters<StreamFn>[2]): readonly string[] | undefined {
	const values = new Set<string>();
	const credentialOptions = options as CredentialRequestOptions | undefined;
	if (credentialOptions?.apiKey) values.add(credentialOptions.apiKey);
	for (const headers of [credentialOptions?.headers, credentialOptions?.credentialHeaders]) {
		for (const [name, value] of Object.entries(headers ?? {})) {
			if (isCredentialSecretKey(name) && value) {
				values.add(value);
				const bearer = /^\s*Bearer\s+(.+?)\s*$/iu.exec(value);
				if (bearer?.[1]) values.add(bearer[1]);
			}
		}
	}
	return values.size > 0 ? [...values] : undefined;
}

function combineCredentialValues(
	hostValues: readonly string[],
	requestValues: readonly string[] | undefined,
): readonly string[] | undefined {
	if (hostValues.length === 0 && !requestValues?.length) return undefined;
	const values = new Set(hostValues);
	for (const value of requestValues ?? []) values.add(value);
	return [...values];
}

function failedRedactionStream(
	model: Parameters<StreamFn>[0],
	error: unknown,
): ReturnType<typeof createAssistantMessageEventStream> {
	const message = error instanceof Error ? error.message : String(error);
	const failure: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: createEmptyUsage(),
		stopReason: "error",
		errorMessage: `Credential redaction failed; request withheld (${message})`,
		timestamp: Date.now(),
	};
	Object.defineProperty(failure, "cause", {
		value: error instanceof Error ? (error.cause ?? error) : error,
		enumerable: false,
	});
	const stream = createAssistantMessageEventStream();
	stream.push({ type: "error", reason: "error", error: failure });
	stream.end();
	return stream;
}

export function buildSessionStreamFn(input: SessionStreamChainInput): StreamFn {
	const { baseStreamFn, settingsManager, sessionManager, modelAdaptationStore, providerAdmissionLedger } = input;
	const projection = new CredentialRequestProjection();
	const maskTokenShapes = createTokenShapeRedactor();
	const redactedBase: StreamFn = async (model, context, options) => {
		let redactedContext = context;
		let redactedOptions = options;
		try {
			const hostValues = (await input.getSensitiveValues?.()) ?? [];
			throwIfAbortedOrAuthorityRefused(model, options?.signal, options?.requestGuard, options?.apiKey);
			const additionalValues = combineCredentialValues(hostValues, requestCredentialValues(options));
			const redactKnown =
				input.createSensitiveTextRedactor?.(additionalValues) ??
				((text: string) => input.redactSensitiveText?.(text, additionalValues) ?? text);
			// Known values are exact; token shapes are the floor for keys the host has never seen. Both are
			// unconditional: a session without a credential boundary still never sends a recognizable key.
			const redact = (text: string) => maskTokenShapes(redactKnown(text));
			const projected = projection.prepare(model, context, redactKnown, redact, options?.onPayload);
			redactedContext = projected.context;
			redactedOptions = projected.onPayload ? { ...options, onPayload: projected.onPayload } : options;
		} catch (error) {
			if (options?.signal?.aborted || error instanceof RequestAuthorityRefusedError) throw error;
			const reason =
				error instanceof CredentialContentProjectionError
					? error.failure === "signed-content"
						? "signed thinking contains credentials and cannot be replayed unchanged"
						: error.failure
					: "credential source unavailable";
			return failedRedactionStream(model, new Error(reason, { cause: error }));
		}
		if (isGuardedProviderHandoffStream(baseStreamFn)) {
			const transportOptions = transportSessionOptions(model, redactedOptions, sessionManager);
			return dispatchGuardedProviderRequest(
				model,
				transportOptions ? { ...transportOptions, providerResponseObserver: undefined } : undefined,
				() => baseStreamFn(model, redactedContext, transportOptions),
				"middleware",
			);
		}
		// Provider failures retain the transport owner's classification and retry behavior.
		return dispatchGuardedProviderRequest(
			model,
			redactedOptions,
			(providerOptions) => baseStreamFn(model, redactedContext, providerOptions),
			"middleware",
		);
	};
	const credentialed: StreamFn =
		baseStreamFn === streamSimple
			? (model, context, options) => {
					const oauthRequest = options?.apiKey
						? input.authStorage.getOAuthRequestProjection(model.provider, options.apiKey)
						: {};
					return redactedBase(model, context, {
						...options,
						credentialHeaders: options?.credentialHeaders ?? oauthRequest.credentialHeaders,
						credentialHeadersFor: (apiKey: string) =>
							input.authStorage.getOAuthRequestHeaders(model.provider, apiKey),
						providerRequestContext: options?.providerRequestContext ?? oauthRequest.providerRequestContext,
					});
				}
			: redactedBase;
	// Perf profiling is attributed per provider lane. The lane is read once, where the request
	// starts, because the samples are recorded later from stream callbacks.
	const profiledByLane = new Map<ProviderRequestLane, StreamFn>();
	const profiled: StreamFn = (model, context, options) => {
		const lane = currentProviderLane();
		let profile = profiledByLane.get(lane);
		if (!profile) {
			profile = withModelPerfProfile(credentialed, {
				modelKey: (target) => perfAttributionKey(formatModelRef(target), lane),
				recordSample: (modelKey, sample) => {
					modelAdaptationStore.recordPerfSample(modelKey, sample);
				},
			});
			profiledByLane.set(lane, profile);
		}
		return profile(model, context, options);
	};
	const watched = withStreamIdleWatchdog(profiled, (model, context) => {
		const stallBudget = resolveStreamStallBudget(model, settingsManager);
		const testOverride = input.getStreamIdleOptionsOverride();
		const configured = {
			// Local/managed models and cloud providers draw on separate budgets; see resolveStreamStallBudget.
			...stallBudget.base,
			outputRepetitionRepeats: input.getRepetitionGuardRepeats(),
			...testOverride,
		};
		const httpIdleTimeoutMs = settingsManager.getHttpIdleTimeoutMs();
		const httpBounded = constrainStreamIdleToHttpTimeout(configured, httpIdleTimeoutMs);
		const modelKey = formatModelRef(model);
		const lane = currentProviderLane();
		// A worker request reads its own lane's profile once it has one, else the model's.
		const profile =
			(lane === "worker" ? modelAdaptationStore.get(perfAttributionKey(modelKey, lane)).perf : undefined) ??
			modelAdaptationStore.get(modelKey).perf;
		const adaptive = resolveAdaptiveStreamIdleOptions({
			base: httpBounded.options,
			profile,
			promptTokens: estimateContextPromptTokens(context),
			localClass: isLocalExecutionModel(model),
			provider: model.provider,
			allowCloudConnectReduction:
				stallBudget.modelClass === "cloud" &&
				!stallBudget.connectConfigured &&
				testOverride?.connectMs === undefined,
			ceilingMs: httpBounded.adaptiveCeilingMs ?? DEFAULT_ADAPTIVE_STREAM_IDLE_CEILING_MS,
		});
		return { ...httpBounded.options, ...adaptive };
	});
	const admitted = withProviderAdmission(watched, {
		ledger: providerAdmissionLedger,
		limits: input.providerLimitStore,
		modelExhaustion: input.modelExhaustion,
		isEmergencyStopEngaged: () => isEmergencyStopEngaged(input.agentDir),
		subscribeEmergencyStop: (onChange) => subscribeEmergencyStop(input.agentDir, onChange),
		getAccountKey: (provider, apiKey) => resolveProviderAccountKey(input.authStorage, provider, apiKey),
		...(input.onWait ? { onWait: input.onWait } : {}),
		getPolicy: () => settingsManager.getProviderAdmissionSettings(),
		// Every settled request teaches its account's adaptive fleet window (the foreground's too).
		observeRequest: (accountKey) =>
			accountWindowsFor(input.agentDir).begin(accountKey, {
				now: () => providerAdmissionLedger.timers.now(),
				ceiling: () => settingsManager.getFleetSettings().ceiling.running,
			}),
		record: (record) => {
			void sessionManager
				.queueMutation(() => sessionManager.appendCustomEntry(PROVIDER_ADMISSION_CUSTOM_TYPE, record))
				.catch(() => undefined);
		},
	});
	Object.defineProperty(admitted, RAW_STREAM_MARKER, { value: baseStreamFn === streamSimple });
	return admitted;
}
