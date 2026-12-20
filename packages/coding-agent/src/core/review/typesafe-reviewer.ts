import { randomUUID } from "node:crypto";
import { combineAbortSignals } from "@caupulican/pi-ai/abort-signals";
import { type ProviderRetryOptions, retryProviderRequest } from "@caupulican/pi-ai/provider-retry";
import type * as Undici from "undici";
import { readBoundedResponse } from "../../kernel/bounded-response.ts";
import {
	type AccountingOrigin,
	isRequestSpendRefusal,
	type RequestSpendBudget,
	RequestSpendRefusal,
} from "../../kernel/cost-contracts.ts";
import { choiceProbability } from "../../kernel/decision/thresholds.ts";
import { awaitPreflight, awaitWithSignal } from "../../kernel/preflight.ts";
import { classifyFailure } from "../../kernel/reliability/index.ts";
import { sha256Hex, sha256Json } from "../../kernel/utils/sha256.ts";
import type { CredentialExposureBoundary } from "../secrets/credential-exposure-guard.ts";
import { redactCredentialContent } from "../secrets/credential-model-content.ts";
import { redactTypeSafeKeys, TYPESAFE_API_CREDENTIAL } from "../security/secret-text.ts";
import { type SystemOneAccessResolver, SystemOneDisabledError } from "../system-one/access.ts";
import { resolveSystemOneDeadlineMs, type SystemOneEvaluationMeta } from "../system-one/config.ts";
import { getSystemOneProviderDriver, type SystemOneProviderDriver } from "../system-one/provider-driver.ts";
import {
	SYSTEM_ONE_RESPONSES_PER_EVALUATION,
	type SystemOneEvaluationRecord,
	SystemOneInvalidResponseError,
	SystemOneObserverError,
	type SystemOneReceipt,
	SystemOneReviewError,
	type SystemOneReviewRecord,
	type SystemOneReviewResponseObserver,
	type SystemOneTransportAttempt,
	type SystemOneUsageLease,
	type SystemOneUsageOutcome,
	SystemOneUsageRefusal,
	type SystemOneUsageSink,
	type TypeSafeUsageReceipt,
} from "./system-one-review-port.ts";
import {
	type EvaluationInput,
	getEvaluationUsage,
	REVIEW_CONFIDENCE,
	type ReviewInput,
	serializeEvaluation,
	TypeSafeInputError,
	validateEvaluationResponse,
	validateTypeSafeInput,
} from "./typesafe-contract.ts";
import { encodeSystemOneImageRequest } from "./typesafe-image-transport.ts";
import { getTypeSafeDispatcher } from "./typesafe-pool.ts";
import { priceTypeSafeUsage, projectTypeSafeRequestCost } from "./typesafe-usage.ts";

export type { SystemOneReceipt, TypeSafeUsageReceipt } from "./system-one-review-port.ts";
export type { ReviewInput } from "./typesafe-contract.ts";

type PooledRequestInit = RequestInit & { dispatcher?: Undici.Dispatcher };

const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 256 * 1024;

interface CoalescedEntry {
	readonly controller: AbortController;
	readonly promise: Promise<SystemOneEvaluationRecord>;
	waiters: number;
}

function coalesceWithSignal(
	inFlight: Map<string, CoalescedEntry>,
	key: string,
	signal: AbortSignal | undefined,
	execute: (sharedSignal: AbortSignal) => Promise<SystemOneEvaluationRecord>,
): Promise<SystemOneEvaluationRecord> {
	signal?.throwIfAborted();
	let entry = inFlight.get(key);
	if (!entry) {
		const controller = new AbortController();
		const promise = Promise.resolve()
			.then(() => {
				controller.signal.throwIfAborted();
				return execute(controller.signal);
			})
			.finally(() => {
				if (inFlight.get(key)?.promise === promise) inFlight.delete(key);
			});
		entry = { controller, promise, waiters: 0 };
		inFlight.set(key, entry);
	}
	const shared = entry;
	shared.waiters++;
	if (!signal) return shared.promise;
	// Leave synchronously, before the queued dispatch or another waiter can join this flight.
	const leave = () => {
		if (--shared.waiters === 0 && inFlight.get(key) === shared) {
			inFlight.delete(key);
			shared.controller.abort(signal.reason);
		}
	};
	signal.addEventListener("abort", leave, { once: true });
	return awaitWithSignal(shared.promise, signal).finally(() => signal.removeEventListener("abort", leave));
}

function requestDeadline(ms: number, signal?: AbortSignal) {
	const timeout = new AbortController();
	const timer = setTimeout(() => timeout.abort(), ms);
	const combined = combineAbortSignals([signal, timeout.signal]);
	return {
		signal: combined.signal,
		cleanup() {
			clearTimeout(timer);
			combined.cleanup();
		},
	};
}

function closeUnreadBody(response: Response): Response {
	void response.body?.cancel().catch(() => {});
	return response;
}

type ReviewerInputs = { review: ReviewInput; evaluation: EvaluationInput };

// Own caller evidence before any await. A review projects its private copy directly to choice questions.
function snapshotInput<K extends keyof ReviewerInputs>(
	kind: K,
	input: ReviewerInputs[K],
	signal?: AbortSignal,
): ReviewerInputs[K] {
	signal?.throwIfAborted();
	const snapshot = JSON.parse(serializeEvaluation(input));
	validateTypeSafeInput(kind, snapshot);
	return snapshot;
}

function redactReviewText(text: string, key: string | undefined): string {
	const redacted = key ? text.split(key).join("[REDACTED]") : text;
	return redactTypeSafeKeys(redacted);
}

function preserveEvaluationKey(path: readonly (string | number)[], key: string): boolean {
	if (path.length === 0) return key === "model" || key === "state" || key === "questions" || key === "assets";
	return path.length === 2 && path[0] === "questions" && ["type", "instructions", "criteria"].includes(key);
}

function preserveResponseKey(path: readonly (string | number)[], key: string): boolean {
	if (path.length === 0) return ["model", "answers", "usage"].includes(key);
	if (path[0] === "usage") return true;
	return (
		path.length === 2 &&
		path[0] === "answers" &&
		["type", "confidence", "choice", "score", "noul", "box", "probabilities", "legend"].includes(key)
	);
}

/** Scan original JSON before any projection so duplicate provider members remain adverse evidence. */
function hasDuplicateJsonKeys(text: string): boolean {
	const objects: Set<string>[] = [];
	let duplicateKeys = false;
	text.replace(/"(?:[^"\\]|\\.)*"|[{}[\]]/g, (token: string, offset: number) => {
		if (token === "{" || token === "[") objects.push(new Set());
		else if (token === "}" || token === "]") objects.pop();
		else {
			let next = offset + token.length;
			while (/[ \t\r\n]/.test(text[next] ?? "")) next++;
			if (text[next] === ":") {
				const keys = objects.at(-1)!;
				const decodedKey = JSON.parse(token) as string;
				if (keys.has(decodedKey)) duplicateKeys = true;
				keys.add(decodedKey);
			}
		}
		return token;
	});
	return duplicateKeys;
}

/** Validate original grammar and duplicate keys before projecting decoded string values and keys. */
function decodeReviewResponse(
	text: string,
	key: string | undefined,
	redact: (text: string) => string,
): { raw: unknown; duplicateKeys: boolean } {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { raw: redact(redactReviewText(text, key)), duplicateKeys: false };
	}
	const duplicateKeys = hasDuplicateJsonKeys(text);
	if (duplicateKeys) {
		// Retain both conflicting members in a sanitized receipt rather than letting JSON.parse erase one.
		const projectedText = text.replace(/"(?:[^"\\]|\\.)*"/g, (token: string) => {
			const value = JSON.parse(token) as string;
			return JSON.stringify(redact(redactReviewText(value, key)));
		});
		return { raw: projectedText, duplicateKeys: true };
	}
	return {
		raw: redactCredentialContent(parsed, (value) => redact(redactReviewText(value, key)), preserveResponseKey),
		duplicateKeys: false,
	};
}

export interface SystemOneReviewerDeps {
	retrySleep?: ProviderRetryOptions["sleep"];
	/**
	 * The session's System One access: provider, pinned model and key, resolved at every call so a
	 * provider switch applies to the next evaluation. Production reviewers take this; the fixed fields
	 * below describe one pinned connection (tests, a single-provider tool).
	 */
	access?: SystemOneAccessResolver;
	getApiKey?(): Promise<string | undefined>;
	fetch?: typeof fetch;
	provider?: string;
	driver?: SystemOneProviderDriver;
	model?: string;
	endpoint?: string;
	modelsEndpoint?: string;
	/**
	 * One durable, provider-priced receipt for every response carrying valid usage, retries included. Each evaluation
	 * leases its slots from this sink before any provider call. A receipt the sink does not record is returned
	 * `unrecorded` with its cause; the answer is still returned, so a received answer is never discarded.
	 */
	usage?: SystemOneUsageSink;
	/** The same host credential boundary that protects model requests and tool output. */
	credentialBoundary?: Pick<
		CredentialExposureBoundary,
		"redactSensitiveText" | "createSensitiveTextRedactor" | "getSensitiveValues"
	>;
}

/** One evaluation's connection: which provider, which model, which key (absent when not configured). */
interface ReviewerConnection {
	readonly driver: SystemOneProviderDriver;
	readonly model: string;
	readonly key: string | undefined;
	readonly setup: string;
	readonly disabled?: boolean;
}

/** Separate judge port: does not generate code, choose tools, or authorize side effects. */
export class SystemOneReviewer {
	readonly requestLifecycle = true;
	readonly requestBudget = true;
	private readonly deps: SystemOneReviewerDeps;
	private readonly inFlight = new Map<string, CoalescedEntry>();
	private readonly driver: SystemOneProviderDriver;
	private verified?: { provider: string; key: string };

	constructor(deps: SystemOneReviewerDeps) {
		this.deps = deps;
		this.driver = deps.driver ?? getSystemOneProviderDriver(deps.provider);
		if (!deps.access && !deps.getApiKey) throw new Error("A System One reviewer needs an access resolver or a key");
	}

	private async connection(): Promise<ReviewerConnection> {
		let driver = this.driver;
		let model = this.deps.model ?? this.driver.model;
		let key: string | undefined;
		let setup = this.driver.formatSetupHelp();
		try {
			if (this.deps.access) {
				const outcome = await this.deps.access.resolve();
				if (outcome.kind === "disabled")
					return { driver, model, key: undefined, setup: outcome.setup, disabled: true };
				if (outcome.kind === "ready") {
					({ driver, model } = outcome.access);
					key = outcome.access.apiKey;
					setup = driver.formatSetupHelp();
				} else setup = outcome.setup;
			} else key = (await this.deps.getApiKey?.())?.trim();
		} catch {
			throw new Error(`${driver.displayName} credential lookup failed; check ${setup}`);
		}
		if (key && !/^[\x21-\x7e]+$/.test(key)) throw new Error(`Invalid ${driver.displayName} credential`);
		return { driver, model, key: key || undefined, setup };
	}

	private isVerified(provider: string, key: string): boolean {
		return this.verified?.provider === provider && this.verified.key === key;
	}

	private authenticationRejected(status: number, provider: string, key: string): boolean {
		if (status !== 401 && status !== 403) return false;
		// An old request can fail after another provider or key was verified.
		if (this.isVerified(provider, key)) this.verified = undefined;
		return true;
	}

	async status(signal?: AbortSignal) {
		const { driver, model, key, setup, disabled } = await awaitPreflight(() => this.connection(), signal);
		signal?.throwIfAborted();
		const providerName = driver.displayName;
		const capabilities = {
			images: Boolean(driver.visionModel),
			boxes: Boolean(driver.visionModel),
			...(driver.visionModel ? { visionModel: driver.visionModel } : {}),
			experimentalVision: true,
		};
		const status = {
			enabled: Boolean(key),
			capabilities,
			model,
			confidence: REVIEW_CONFIDENCE,
			setup,
			authenticationVerified: false,
		};
		if (!key) {
			return {
				...status,
				message: disabled ? setup : `${providerName} is not configured. Use ${setup}.`,
			};
		}
		if (!this.isVerified(driver.id, key)) {
			const combined = requestDeadline(10_000, signal);
			const modelsEndpoint = this.deps.modelsEndpoint ?? driver.modelsEndpoint;
			try {
				const init: PooledRequestInit = {
					method: "GET",
					headers: { Authorization: `Bearer ${key}` },
					redirect: "error",
					signal: combined.signal,
				};
				if (!this.deps.fetch) {
					const dispatcher = getTypeSafeDispatcher(modelsEndpoint);
					if (dispatcher) init.dispatcher = dispatcher;
				}
				const pending = (this.deps.fetch ?? fetch)(modelsEndpoint, init).then(closeUnreadBody);
				const response = await awaitWithSignal(pending, combined.signal);
				if (response.ok) {
					this.verified = { provider: driver.id, key };
				} else if (this.authenticationRejected(response.status, driver.id, key)) {
					return { ...status, message: `${providerName} authentication failed. Check ${setup}.` };
				}
			} catch {
				return { ...status, message: `${providerName} endpoint unreachable.` };
			} finally {
				combined.cleanup();
			}
		}
		const authenticationVerified = this.isVerified(driver.id, key);
		return {
			...status,
			authenticationVerified,
			message: authenticationVerified
				? `${providerName} authenticated and verified.`
				: `${providerName} key configured but verification failed.`,
		};
	}

	captureUsageOrigin(): AccountingOrigin | undefined {
		return this.deps.usage?.captureOrigin?.();
	}

	async review(
		input: ReviewInput,
		signal?: AbortSignal,
		onResponse?: SystemOneReviewResponseObserver,
		origin?: AccountingOrigin,
		budget?: RequestSpendBudget,
	): Promise<SystemOneReviewRecord> {
		const snapshot = snapshotInput("review", input, signal);
		const result = await this.evaluateSnapshot(
			{
				state: snapshot.state,
				questions: Object.fromEntries(
					Object.entries(snapshot.questions).map(([id, question]) => [
						id,
						{ type: "choice", instructions: question.instructions, criteria: question.criteria },
					]),
				),
			},
			signal,
			onResponse,
			origin,
			budget,
		);
		const threshold = REVIEW_CONFIDENCE[snapshot.confidence ?? "high"];
		const safeQuestionIds = Object.keys(result.request.questions);
		const expected = Object.fromEntries(
			Object.entries(snapshot.questions).map(([id, question], index) => {
				const safeId = safeQuestionIds[index] ?? id;
				const criteriaKeys = Object.keys(question.criteria);
				const safeQuestion = result.request.questions[safeId];
				const safeCriteriaKeys = safeQuestion?.type === "choice" ? Object.keys(safeQuestion.criteria) : [];
				const expectedIndex = criteriaKeys.indexOf(question.expected);
				return [safeId, safeCriteriaKeys[expectedIndex] ?? question.expected];
			}),
		);
		const failures = Object.entries(result.response.answers)
			.filter(
				([id, answer]) =>
					answer.type !== "choice" ||
					answer.choice !== expected[id] ||
					(choiceProbability(answer, expected[id]) ?? 0) < threshold,
			)
			.map(([id]) => id);
		return { ...result, threshold, expected, accepted: failures.length === 0, failures };
	}

	async evaluate(
		input: EvaluationInput,
		signal?: AbortSignal,
		onResponse?: SystemOneReviewResponseObserver,
		origin?: AccountingOrigin,
		budget?: RequestSpendBudget,
		onRequestAdmitted?: (requestId: string) => void,
		meta?: SystemOneEvaluationMeta,
	) {
		const prepared = meta?.prepared;
		if (prepared && input.assets === undefined) {
			signal?.throwIfAborted();
			const snapshot: EvaluationInput = {
				...(input.model !== undefined ? { model: input.model } : {}),
				state: prepared.redactedState as EvaluationInput["state"],
				questions: input.questions,
			};
			validateTypeSafeInput("evaluation", snapshot);
			return this.evaluateSnapshot(snapshot, signal, onResponse, origin, budget, onRequestAdmitted, meta, true);
		}
		return this.evaluateSnapshot(
			snapshotInput("evaluation", input, signal),
			signal,
			onResponse,
			origin,
			budget,
			onRequestAdmitted,
			meta,
			true,
		);
	}

	private async evaluateSnapshot(
		snapshot: EvaluationInput,
		signal?: AbortSignal,
		onResponse?: SystemOneReviewResponseObserver,
		origin?: AccountingOrigin,
		budget?: RequestSpendBudget,
		onRequestAdmitted?: (requestId: string) => void,
		meta?: SystemOneEvaluationMeta,
		snapshotValidated = false,
	): Promise<SystemOneEvaluationRecord> {
		const source = origin ?? this.captureUsageOrigin();
		const initiatingOrigin = source && { ...source };
		const {
			driver,
			model: scalarModel,
			key,
			setup,
			disabled,
		} = await awaitPreflight(() => this.connection(), signal);
		if (disabled) throw new SystemOneDisabledError();
		const vision =
			snapshot.assets !== undefined || Object.values(snapshot.questions).some((question) => question.type === "box");
		if (vision && budget)
			throw new RequestSpendRefusal("Image decision requests have no supported spending projection.");
		if (vision && !driver.visionModel)
			throw new TypeSafeInputError(
				`${driver.displayName} image evaluation is unsupported; configure TypeSafe explicitly for vision`,
			);
		const model = vision ? driver.visionModel! : scalarModel;
		const sensitiveValues = await awaitPreflight(
			() => Promise.resolve(this.deps.credentialBoundary?.getSensitiveValues?.() ?? []),
			signal,
		);
		signal?.throwIfAborted();
		const providerName = driver.displayName;
		const endpoint = this.deps.endpoint ?? driver.decisionsEndpoint;
		// Each capability pins its own engine: scalar1.13 and experimental vision1.14.
		if ((vision || this.deps.access) && snapshot.model !== undefined && !driver.matchesModel(model, snapshot.model))
			throw new Error(`System One runs ${model}; ${snapshot.model} was requested`);
		const request =
			this.deps.access || vision ? { ...snapshot, model } : { model: snapshot.model ?? model, ...snapshot };
		const prepared = !vision ? meta?.prepared : undefined;
		const rawBody = prepared
			? `{"model":${JSON.stringify(request.model)},"state":${prepared.canonicalStateJson},"questions":${JSON.stringify(request.questions)}}`
			: JSON.stringify(request);
		const serializedKey = key ? JSON.stringify(key).slice(1, -1) : undefined;
		if (key && (rawBody.includes(key) || rawBody.includes(serializedKey!)))
			throw new Error(`${providerName} evidence contains the selected API credential`);
		const redactSensitive =
			this.deps.credentialBoundary?.createSensitiveTextRedactor?.(sensitiveValues) ??
			((text: string) => this.deps.credentialBoundary?.redactSensitiveText(text, sensitiveValues) ?? text);
		const redact = (text: string): string => {
			return redactReviewText(redactSensitive(text), key);
		};
		const safeRequest = redactCredentialContent(
			request,
			redact,
			preserveEvaluationKey,
			(path) => path.length === 1 && path[0] === "assets",
		);
		if (
			vision &&
			(Object.keys(request.questions).some((id, index) => Object.keys(safeRequest.questions)[index] !== id) ||
				Object.keys(request.assets ?? {}).some((reference) => redact(reference) !== reference))
		)
			throw new TypeSafeInputError(
				"System One image/question identities must not contain credentials; choose nonsensitive IDs",
			);
		const wasRedacted = safeRequest !== request;
		if (wasRedacted || !snapshotValidated) validateTypeSafeInput("evaluation", safeRequest);
		const body = wasRedacted ? JSON.stringify(safeRequest) : rawBody;
		if (!vision && Buffer.byteLength(body) > MAX_REQUEST_BYTES)
			throw new Error(
				`${providerName} request exceeds 2 MiB; partition with explicit coverage, never truncate evidence`,
			);
		if (!key) throw new Error(`${providerName} is not configured. Use ${setup}`);
		if (TYPESAFE_API_CREDENTIAL.test(body)) throw new Error(`${providerName} evidence contains an API credential`);
		const imageRequest = vision ? await encodeSystemOneImageRequest(safeRequest) : undefined;
		signal?.throwIfAborted();
		const requestSha256 = sha256Hex(body);
		const deadlineMs = resolveSystemOneDeadlineMs(meta?.tier ?? "gating", meta?.timeoutMs);
		const execute = async (execSignal: AbortSignal | undefined): Promise<SystemOneEvaluationRecord> => {
			const evaluationId = randomUUID();
			const capturedOrigin = initiatingOrigin
				? Object.freeze({ ...initiatingOrigin, operationId: initiatingOrigin.operationId ?? evaluationId })
				: undefined;
			const receipts: SystemOneReceipt[] = [];
			// A receipt the sink does not record stays unrecorded for its owner to retry; the answer it priced is still returned.
			const recordReceipt = (lease: SystemOneUsageLease, payload: TypeSafeUsageReceipt): SystemOneReceipt => {
				let outcome: SystemOneUsageOutcome;
				try {
					outcome = lease.record(payload);
				} catch (error) {
					outcome = { kind: "unretained", cause: error instanceof Error ? error.message : String(error) };
				}
				if (outcome.kind === "physically_recorded") {
					return { status: "recorded", reportId: payload.receiptId, attempt: payload.attempt, payload };
				}
				return {
					status: "unrecorded",
					reportId: payload.receiptId,
					attempt: payload.attempt,
					cause: redact(outcome.cause).slice(0, 200) || "usage was not recorded",
					payload,
				};
			};
			const combined = requestDeadline(deadlineMs, execSignal);
			const started = Date.now();
			let attempts = 0;
			const transportAttempts: SystemOneTransportAttempt[] = [];
			let raw: unknown;
			const invalidResponse = (message: string) =>
				new SystemOneInvalidResponseError(message, requestSha256, safeRequest, raw, transportAttempts, receipts);
			let lease: SystemOneUsageLease | undefined;
			let unmeasuredAttempt = false;
			let unresolvedRequestId: string | undefined;
			try {
				// Before any provider call: a refused lease is a typed evaluation failure with nothing paid.
				lease = this.deps.usage?.begin(undefined, capturedOrigin);
				if (
					(budget || onRequestAdmitted) &&
					(!lease?.beginRequest || !lease.cancelUndispatchedRequest || !capturedOrigin)
				)
					throw new SystemOneUsageRefusal("Budgeted semantic requests require durable request accounting");
				raw = await retryProviderRequest(
					async () => {
						combined.signal?.throwIfAborted();
						this.deps.access?.assertEnabled();
						// This callback runs for every retry, using all charges from earlier attempts.
						if (unmeasuredAttempt) budget?.fail("A previous semantic attempt has no valid priced usage.");
						budget?.assertAffordable(projectTypeSafeRequestCost(driver.id, request.model, body));
						const receiptId = `${evaluationId}:${attempts + 1}`;
						const dispatchedAt = Date.now();
						const reserveRequest = (phase?: "dispatched") => {
							if (!lease?.beginRequest || !capturedOrigin) return;
							lease.beginRequest(
								{
									requestId: receiptId,
									provider: driver.id,
									model: request.model,
									origin: capturedOrigin,
									startedAt: new Date(dispatchedAt).toISOString(),
								},
								phase,
							);
							unresolvedRequestId = receiptId;
						};
						if (budget || onRequestAdmitted) reserveRequest();
						try {
							budget?.beginRequest(receiptId);
							onRequestAdmitted?.(receiptId);
						} catch {
							// No fetch has been invoked: retire the reservation, never fabricate a zero-cost response.
							try {
								if (unresolvedRequestId === receiptId) {
									lease!.cancelUndispatchedRequest!(receiptId);
									unresolvedRequestId = undefined;
								}
							} finally {
								budget?.endRequest(receiptId);
							}
							throw new SystemOneUsageRefusal("Semantic request checkpoint failed before dispatch");
						}
						attempts++;
						unmeasuredAttempt = true;
						raw = undefined;
						const attempt: SystemOneTransportAttempt = { attempt: attempts };
						transportAttempts.push(attempt);
						const consume = async (response: Response, late = false) => {
							if (!response.body) throw new Error(`Empty ${providerName} response`);
							const settlement = late ? requestDeadline(deadlineMs) : undefined;
							let responseBytes: Buffer;
							try {
								responseBytes = await readBoundedResponse(
									response,
									MAX_RESPONSE_BYTES,
									() => new Error(`${providerName} response exceeds 256 KiB`),
									settlement?.signal ?? combined.signal,
								);
							} finally {
								settlement?.cleanup();
							}
							const decoded = decodeReviewResponse(responseBytes.toString("utf8"), key, redact);
							// Valid usage is priced and recorded even for a rejected body: the provider charged for it.
							const reportedUsage = getEvaluationUsage(decoded.raw);
							if (reportedUsage) {
								const priced = priceTypeSafeUsage(driver.id, request.model, reportedUsage);
								if (priced.costStatus === "catalog_priced") {
									if (!late) unmeasuredAttempt = false;
									budget?.record(receiptId, priced.usage.cost.total, priced.usage.totalTokens);
								}
								if (lease) {
									const receipt = recordReceipt(lease, {
										...priced,
										receiptId,
										provider: driver.id,
										model: request.model,
										attempt: attempt.attempt,
										...(capturedOrigin ? { origin: capturedOrigin } : {}),
									});
									if (!late) receipts.push(receipt);
									if (receipt.status === "unrecorded")
										budget?.fail("Semantic usage persistence is not confirmed.");
								}
							}
							return decoded;
						};
						let pending: Promise<Response> | undefined;
						let response: Response | undefined;
						let decoded: ReturnType<typeof decodeReviewResponse>;
						try {
							const init: PooledRequestInit = {
								method: "POST",
								headers: {
									Authorization: `Bearer ${key}`,
									"Content-Type": imageRequest?.contentType ?? "application/json",
									...(vision ? { "TypeSafe-Danger-Zone-Images": "true" } : {}),
								},
								body: imageRequest?.body ?? body,
								redirect: "error",
								signal: combined.signal,
							};
							if (!this.deps.fetch) {
								const dispatcher = getTypeSafeDispatcher(endpoint);
								if (dispatcher) init.dispatcher = dispatcher;
							}
							pending = (this.deps.fetch ?? fetch)(endpoint, init);
							response = await awaitWithSignal(pending, combined.signal);
							attempt.status = response.status;
							decoded = await consume(response);
						} catch (error) {
							if (pending && combined.signal?.aborted) {
								// A late response may settle its charge, but never publish a verdict or trigger retry.
								if (!response) {
									const settlement = lease
										? pending.then((late) => consume(late, true))
										: pending.then(closeUnreadBody);
									void settlement.catch(() => {});
								}
								if (!unresolvedRequestId) reserveRequest("dispatched");
								throw error;
							}
							if (response) throw error;
							const failure = classifyFailure({
								message: error instanceof Error ? error.message : String(error),
								aborted: combined.signal?.aborted,
								provider: driver.id,
							});
							if (!failure.retryable || failure.reason !== "network") throw error;
							// Native fetch errors lack SDK status/header fields. Normalize only classified
							// network failures into the existing provider retry owner; never replay a
							// malformed response, credential error, or local persistence failure.
							throw Object.assign(new Error(`${providerName} network error`, { cause: error }), {
								status: undefined,
								headers: undefined,
							});
						}
						raw = decoded.raw;
						attempt.response = raw;
						if (unmeasuredAttempt) budget?.fail("A semantic response has no valid priced usage.");
						budget?.endRequest(receiptId);
						try {
							onResponse?.(transportAttempts, { provider: driver.id, model: request.model });
						} catch (error) {
							throw new SystemOneObserverError(`${providerName} response observer failed`, error, receipts);
						}
						// A received answer is kept even if its measured charge failed the budget. The failed budget refuses the
						// next attempt (`assertAffordable`), so a received response is never thrown away and bought again.
						if (decoded.duplicateKeys)
							throw invalidResponse(`Invalid ${providerName} response: duplicate JSON member`);
						if (!response.ok) {
							this.authenticationRejected(response.status, driver.id, key);
							const error = Object.assign(new Error(`${providerName} HTTP ${response.status}`), {
								status: response.status,
								headers: response.headers,
							});
							throw error;
						}
						return raw;
					},
					{
						maxRetries: vision ? 0 : SYSTEM_ONE_RESPONSES_PER_EVALUATION - 1,
						maxRetryDelayMs: 15_000,
						sleep: this.deps.retrySleep,
						signal: combined.signal,
					},
				);
				combined.signal?.throwIfAborted();
				try {
					validateEvaluationResponse(raw, safeRequest);
					if (vision && !driver.matchesModel(request.model, raw.model))
						throw new Error("Invalid TypeSafe response: image model drift");
				} catch (error) {
					throw invalidResponse(error instanceof Error ? error.message : String(error));
				}
				this.verified = { provider: driver.id, key };
				return {
					request: safeRequest,
					requestSha256,
					response: raw,
					attempts,
					transportAttempts,
					elapsedMs: Date.now() - started,
					receipts,
				};
			} catch (caught) {
				let error = caught;
				if (unmeasuredAttempt) budget?.fail("A dispatched semantic request has no valid priced usage.");
				try {
					budget?.assertHealthy();
				} catch (refusal) {
					error = refusal;
				}
				if (isRequestSpendRefusal(error)) {
					if (receipts.length > 0)
						throw new SystemOneObserverError("Semantic request spending suspended", error, receipts);
					throw error;
				}
				// Typed contract failures and observer failures keep their class; their receipts are already attached.
				if (error instanceof SystemOneInvalidResponseError || error instanceof SystemOneObserverError) throw error;
				// A refused lease is a typed pre-payment failure: it passes through unwrapped so the adapter can classify it as not sent.
				if (error instanceof SystemOneUsageRefusal) throw error;
				if (error instanceof SystemOneDisabledError && receipts.length === 0) throw error;
				// Keep arbitrary transport messages out; sanitize the accepted diagnostic with the request snapshot.
				const errorRegex =
					/^(Invalid (?:TypeSafe|OpenRouter|SystemOne|[A-Za-z0-9_-]+) response|(?:TypeSafe|OpenRouter|SystemOne|[A-Za-z0-9_-]+) HTTP|(?:TypeSafe|OpenRouter|SystemOne|[A-Za-z0-9_-]+) network error|(?:TypeSafe|OpenRouter|SystemOne|[A-Za-z0-9_-]+) response exceeds|Empty (?:TypeSafe|OpenRouter|SystemOne|[A-Za-z0-9_-]+) response|Server requested)/;
				const message =
					error instanceof SystemOneDisabledError
						? error.message
						: combined.signal?.aborted
							? `${providerName} review cancelled or timed out`
							: error instanceof Error && errorRegex.test(error.message)
								? error.message
								: `${providerName} request failed`;
				throw new SystemOneReviewError(
					redact(message),
					requestSha256,
					safeRequest,
					raw,
					transportAttempts,
					receipts,
				);
			} finally {
				if (unresolvedRequestId) {
					budget?.endRequest(unresolvedRequestId);
					this.deps.usage?.reportUnresolvedRequest?.(unresolvedRequestId);
				}
				combined.cleanup();
				lease?.release();
			}
		};
		if (!vision && !budget && !onRequestAdmitted && !onResponse) {
			// Only share the same wire request under the same account, usage owner and deadline.
			const coalesceKey = sha256Json([driver.id, endpoint, key, requestSha256, initiatingOrigin, deadlineMs]);
			return coalesceWithSignal(this.inFlight, coalesceKey, signal, execute);
		}
		return execute(signal);
	}
}
