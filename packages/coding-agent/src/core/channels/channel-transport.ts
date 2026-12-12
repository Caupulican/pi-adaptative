/**
 * The pieces every shipped channel transport shares: its secret files, its HTTPS calls, its retry pacing, its receive
 * loop's lifecycle and the way it tells the core that it lost or regained its connection. Every text built here is Pi's own words: a token, a URL or
 * an error the runtime or the remote side produced never enters one.
 */

import { statSync } from "node:fs";
import { harnessLog } from "../../kernel/harness-log.ts";
import type { EffectFailureDisposition } from "../../kernel/outbox-machine.ts";
import { computeRetryDelayMs } from "../../kernel/reliability/retry.ts";
import type { ChannelInboundHandler, ChannelMessage, ChannelStatusReporter } from "../gateways/channel-provider.ts";
import { readOptionalBoundedTextFileSync } from "../util/bounded-file.ts";
import { SYSTEM_TIMER_PORT, type TimerPort } from "../util/timer-port.ts";
import { isPlainRecord } from "../util/value-guards.ts";

const MAX_TOKEN_FILE_BYTES = 256;
const MAX_RETRY_AFTER_MS = 5 * 60_000;
/** The wait after a 429 that named none. */
export const DEFAULT_RETRY_AFTER_MS = 5000;
const MAX_SEND_ATTEMPTS = 3;
const MAX_PACED_DESTINATIONS = 256;
/** Transport failures in a row before the owner is told the channel is not receiving. */
const FAILURES_BEFORE_REPORT = 3;

// Equal jitter doubles these lower bounds at most, including at the cap.
const TRANSIENT_BACKOFF = { baseDelayMs: 500, maxDelayMs: 150_000, jitterRatio: 1 };
const REFUSED_BACKOFF = { baseDelayMs: 2500, maxDelayMs: 150_000, jitterRatio: 1 };
const CREDENTIALS_BACKOFF = { baseDelayMs: 30_000, maxDelayMs: 900_000, jitterRatio: 1 };

/** Resolves after `ms`, or at once when `signal` aborts; leaves no timer or listener behind either way. */
export function pause(timers: TimerPort, ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) {
			resolve();
			return;
		}
		const done = (): void => {
			timers.clearTimeout(handle);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const handle = timers.setTimeout(done, ms);
		signal.addEventListener("abort", done, { once: true });
	});
}

/** A wait the remote side asked for, in seconds, bounded; undefined when it is not a usable number. */
export function boundedRetryAfterMs(seconds: unknown): number | undefined {
	if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return undefined;
	return Math.min(MAX_RETRY_AFTER_MS, Math.ceil(seconds * 1000));
}

/** One secret a transport reads from its own file under `<agentDir>/channels/`. */
export interface ChannelTokenFile {
	readonly path: string;
	/** What the owner calls the file's content, e.g. "Telegram bot token". */
	readonly label: string;
	readonly shape: RegExp;
	/** What the content must be, e.g. "a bot token (digits, a colon, then the secret)". */
	readonly shapeHint: string;
}

/** One secret file a transport reads whole: its bound, and what it holds in the owner's words. */
export interface ChannelSecretFile {
	readonly path: string;
	/** What the owner calls the file's content, e.g. "Gmail credentials". */
	readonly label: string;
	readonly maxBytes: number;
	/** What the file holds and nothing else, e.g. "the token". */
	readonly holds: string;
}

/** The file's text, or a throw naming the file and what is wrong with it (never its content): missing, too large, open to others. */
export function readChannelSecretFile(file: ChannelSecretFile): string {
	const { path, label } = file;
	let text: string | undefined;
	try {
		text = readOptionalBoundedTextFileSync(path, file.maxBytes, `${label} file`);
	} catch {
		throw new Error(`the ${label} file ${path} cannot be read; it must be a small file holding only ${file.holds}`);
	}
	if (text === undefined) throw new Error(`no ${label}: write it to ${path} (readable by you only)`);
	if (process.platform !== "win32") {
		let mode: number;
		try {
			mode = statSync(path).mode;
		} catch {
			throw new Error(`the ${label} file ${path} cannot be read`);
		}
		if ((mode & 0o077) !== 0)
			throw new Error(`the ${label} file ${path} is readable by other users; run chmod 600 on it`);
	}
	return text;
}

/** The token, or a throw naming the file and what is wrong with it (never its content). */
export function readChannelTokenFile(file: ChannelTokenFile): string {
	const { path, label } = file;
	const token = readChannelSecretFile({ path, label, maxBytes: MAX_TOKEN_FILE_BYTES, holds: "the token" }).trim();
	if (!file.shape.test(token)) throw new Error(`the ${label} file ${path} does not hold ${file.shapeHint}`);
	return token;
}

/**
 * A response body read whole, or undefined once it passes `maxBytes` (the rest is never read). The stream is cancelled
 * when the read stops early.
 */
async function readBodyWithin(response: Response, maxBytes: number): Promise<string | undefined> {
	if (!response.body) return "";
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of response.body) {
		size += chunk.byteLength;
		if (size > maxBytes) return undefined;
		chunks.push(chunk);
	}
	return Buffer.concat(chunks).toString("utf8");
}

/** How a call's answer is read as a success: the Telegram and Slack APIs say `{ "ok": true, ... }`. */
const okField = (payload: Record<string, unknown>): boolean => payload.ok === true;

/** Why an answer that arrived whole has no payload: longer than the call's bound, or not JSON. */
type Unreadable = "too_large" | "not_json";

/**
 * How one call of a JSON Web API ended. By default a success is an HTTP 2xx answer `{ "ok": true, ... }` (Telegram,
 * Slack); a call may name its own test (Google's APIs answer a plain object). A call whose answer stopped arriving
 * (connection lost, timed out) is `unreachable`, never a refusal.
 */
export type ApiOutcome =
	| { readonly kind: "ok"; readonly payload: Record<string, unknown> }
	| {
			readonly kind: "refused";
			readonly status: number;
			/** The parsed answer, for the provider's own reading of its error fields; never shown. */
			readonly payload: unknown;
			readonly retryAfterMs?: number;
			readonly unreadable?: Unreadable;
	  }
	| { readonly kind: "unreachable" }
	| { readonly kind: "stopped"; readonly unsent?: true };

export type RefusedApiOutcome = Extract<ApiOutcome, { kind: "refused" }>;

export interface JsonApiCall {
	readonly fetch: typeof globalThis.fetch;
	readonly timers: TimerPort;
	readonly url: string;
	/** Defaults to POST. A GET sends no body. */
	readonly method?: "GET" | "POST";
	readonly headers?: Readonly<Record<string, string>>;
	/** Sent as JSON; omitted sends no body. */
	readonly body?: Readonly<Record<string, unknown>>;
	/** Sent as an `application/x-www-form-urlencoded` body instead of JSON. */
	readonly form?: Readonly<Record<string, string>>;
	/** Whether a 2xx answer's object is a success; defaults to its `ok: true` field. */
	readonly succeeded?: (payload: Record<string, unknown>) => boolean;
	/** The longest answer read; a longer one is a refusal with no payload, `unreadable: "too_large"`. Unbounded when omitted. */
	readonly maxResponseBytes?: number;
	readonly signal: AbortSignal;
	readonly timeoutMs: number;
}

/** One call, bounded by `timeoutMs` and ended by `signal`. A refusal carries the HTTP status and any `Retry-After`. */
export async function postJsonApi(call: JsonApiCall): Promise<ApiOutcome> {
	const { signal, form, body } = call;
	if (signal.aborted) return { kind: "stopped", unsent: true };
	const timeout = new AbortController();
	const handle = call.timers.setTimeout(() => timeout.abort(), call.timeoutMs);
	try {
		const contentType =
			form !== undefined
				? "application/x-www-form-urlencoded"
				: body !== undefined
					? "application/json; charset=utf-8"
					: undefined;
		const response = await call.fetch(call.url, {
			method: call.method ?? "POST",
			headers: { ...(contentType ? { "content-type": contentType } : {}), ...call.headers },
			...(form !== undefined
				? { body: new URLSearchParams(form).toString() }
				: body !== undefined
					? { body: JSON.stringify(body) }
					: {}),
			signal: AbortSignal.any([signal, timeout.signal]),
		});
		// A body that stops arriving (a reset, the timeout) is a failed call, like no answer: it throws to the catch below.
		const text =
			call.maxResponseBytes === undefined
				? await response.text()
				: await readBodyWithin(response, call.maxResponseBytes);
		let payload: unknown;
		let unreadable: Unreadable | undefined = text === undefined ? "too_large" : undefined;
		if (text !== undefined)
			try {
				payload = JSON.parse(text);
			} catch {
				unreadable = "not_json";
			}
		if (signal.aborted) return { kind: "stopped" };
		if (response.ok && isPlainRecord(payload) && (call.succeeded ?? okField)(payload)) return { kind: "ok", payload };
		const retryAfter =
			response.status === 429 ? boundedRetryAfterMs(Number(response.headers.get("retry-after"))) : undefined;
		return {
			kind: "refused",
			status: response.status,
			payload,
			...(retryAfter !== undefined ? { retryAfterMs: retryAfter } : {}),
			...(unreadable !== undefined ? { unreadable } : {}),
		};
	} catch {
		return signal.aborted ? { kind: "stopped" } : { kind: "unreachable" };
	} finally {
		call.timers.clearTimeout(handle);
	}
}

/** When each destination (a chat, a conversation) may receive its next message. */
export class SendPacer {
	private readonly timers: TimerPort;
	private readonly spacingMs: number;
	private readonly nextSendAt = new Map<string, number>();

	constructor(timers: TimerPort, spacingMs = 1000) {
		this.timers = timers;
		this.spacingMs = spacingMs;
	}

	async wait(destination: string, signal: AbortSignal): Promise<void> {
		const wait = (this.nextSendAt.get(destination) ?? 0) - this.timers.now();
		if (wait > 0) await pause(this.timers, wait, signal);
	}

	sent(destination: string): void {
		const now = this.timers.now();
		if (this.nextSendAt.size >= MAX_PACED_DESTINATIONS)
			for (const [entry, at] of this.nextSendAt) if (at <= now) this.nextSendAt.delete(entry);
		this.nextSendAt.set(destination, now + this.spacingMs);
	}

	clear(): void {
		this.nextSendAt.clear();
	}
}

export interface PacedSend {
	/** The service's name in the texts, e.g. "Telegram". */
	readonly service: string;
	readonly destination: string;
	/** The running transport's stop signal; undefined while it is not running. */
	readonly signal: AbortSignal | undefined;
	readonly timers: TimerPort;
	readonly pacer: SendPacer;
	readonly call: (signal: AbortSignal) => Promise<ApiOutcome>;
	/** Why a final refusal sent nothing (or may have), in the provider's own words. */
	readonly refusal: (outcome: RefusedApiOutcome) => string;
	/** Optional provider-specific classification of refused outcomes before generic HTTP status fallback. */
	readonly classifyRefusal?: (
		outcome: RefusedApiOutcome,
	) => { readonly certainty: EffectFailureDisposition; readonly permanent?: boolean } | undefined;
	/** Optional per-attempt authorization check evaluated at entry and after every pacer/retry wait. */
	readonly authorize?: () => boolean;
}

/**
 * Error thrown by a channel send transport carrying whether delivery definitely did not happen (`"unsent"`)
 * or may have reached the remote endpoint (`"unknown"`).
 */
export class ChannelSendError extends Error {
	readonly certainty: EffectFailureDisposition;
	readonly permanent?: boolean;

	constructor(
		message: string,
		certainty: EffectFailureDisposition,
		options?: ErrorOptions & { readonly permanent?: boolean },
	) {
		super(message, options);
		this.name = "ChannelSendError";
		this.certainty = certainty;
		if (options?.permanent !== undefined) this.permanent = options.permanent;
	}
}

/** Error thrown when `PacedSend.authorize` returns `false` or throws before a physical send attempt. */
export class ChannelAuthorizationError extends ChannelSendError {
	constructor(service: string, options?: ErrorOptions) {
		const detail =
			options?.cause !== undefined
				? ` (${options.cause instanceof Error ? options.cause.message : String(options.cause)})`
				: "";
		super(`The ${service} channel send is no longer authorized${detail}; nothing was sent.`, "unsent", options);
		this.name = "ChannelAuthorizationError";
	}
}

/** Asserts that `authorize` permits sending on `service`, turning `false` or throws into proved-unsent `ChannelAuthorizationError`. */
export function assertChannelSendAuthorized(service: string, authorize?: () => boolean): void {
	if (!authorize) return;
	let ok: boolean;
	try {
		ok = authorize();
	} catch (cause) {
		throw new ChannelAuthorizationError(service, { cause });
	}
	if (!ok) throw new ChannelAuthorizationError(service);
}

/**
 * Attach `authorize` as a non-enumerable property so `structuredClone(message)` in transports or harnesses
 * clones the data payload cleanly while providers still read `message.authorize` mid-flight.
 */
export function attachChannelSendAuthorize(message: ChannelMessage, authorize?: () => boolean): ChannelMessage {
	if (authorize) {
		Object.defineProperty(message, "authorize", {
			value: authorize,
			enumerable: false,
			configurable: true,
			writable: true,
		});
	}
	return message;
}

/** True only when a failed channel send is proved not to have left the host (`certainty === "unsent"`). */
export function isChannelSendUnsent(error: unknown): boolean {
	return error instanceof ChannelSendError && error.certainty === "unsent";
}

/** True only when a failed channel send is a permanent `"unsent"` refusal that retrying cannot cure. */
export function isChannelSendPermanentUnsent(error: unknown): boolean {
	return error instanceof ChannelSendError && error.certainty === "unsent" && error.permanent === true;
}

/** Classifies a failed channel send into `"unsent"` vs `"unknown"`, defaulting unknown errors to `"unknown"`. */
export function channelSendDisposition(error: unknown): EffectFailureDisposition {
	return isChannelSendUnsent(error) ? "unsent" : "unknown";
}

/**
 * One outbound message: paced per destination, retried after a 429 (at most three tries). Every other failure throws;
 * an unconfirmed one says the message may have been delivered, so the core keeps the draft and never sends it twice.
 */
export async function sendPaced(send: PacedSend): Promise<void> {
	const { signal, service } = send;
	assertChannelSendAuthorized(service, send.authorize);
	if (!signal || signal.aborted)
		throw new ChannelSendError(`The ${service} channel is not running; nothing was sent.`, "unsent");
	await send.pacer.wait(send.destination, signal);
	if (signal.aborted)
		throw new ChannelSendError(`The ${service} channel stopped before the reply was sent.`, "unsent");
	assertChannelSendAuthorized(service, send.authorize);
	for (let attempt = 1; ; attempt++) {
		const outcome = await send.call(signal);
		if (outcome.kind === "ok") {
			send.pacer.sent(send.destination);
			return;
		}
		if (outcome.kind === "stopped")
			throw new ChannelSendError(
				outcome.unsent
					? `The ${service} channel stopped before the reply was sent.`
					: `The ${service} channel stopped while sending; the reply may have been delivered.`,
				outcome.unsent ? "unsent" : "unknown",
			);
		if (outcome.kind === "unreachable")
			throw new ChannelSendError(
				`${service} did not confirm the reply (network error or timeout); it may have been delivered.`,
				"unknown",
			);
		if (outcome.status === 429 && attempt < MAX_SEND_ATTEMPTS) {
			harnessLog.warn("channels", "a channel send was rate limited; it is retried", {
				service,
				attempt,
				retryAfterMs: outcome.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS,
			});
			await pause(send.timers, outcome.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS, signal);
			if (signal.aborted)
				throw new ChannelSendError(`The ${service} channel stopped before the reply was sent.`, "unsent");
			assertChannelSendAuthorized(service, send.authorize);
			continue;
		}
		const classified =
			send.classifyRefusal?.(outcome) ??
			(outcome.status === 429
				? { certainty: "unsent" as const, permanent: false }
				: outcome.unreadable === undefined &&
						outcome.status >= 400 &&
						outcome.status < 500 &&
						outcome.status !== 408
					? { certainty: "unsent" as const, permanent: true }
					: { certainty: "unknown" as const });
		throw new ChannelSendError(
			send.refusal(outcome),
			classified.certainty,
			classified.permanent !== undefined ? { permanent: classified.permanent } : undefined,
		);
	}
}

/**
 * One run of a transport's receive loop as the core hears of it: each distinct suspension once, `connected` once after
 * one, and transient failures only once they repeat.
 */
export class ConnectionReport {
	private readonly run: {
		readonly report?: ChannelStatusReporter;
		readonly timers: TimerPort;
		readonly signal: AbortSignal;
		readonly readSecrets: () => void;
	};
	private reported: string | undefined;
	private failures = 0;
	private refusals = 0;
	private rejections = 0;

	constructor(run: ConnectionReport["run"]) {
		this.run = run;
	}

	private suspend(reason: string): void {
		if (this.reported === reason) return;
		this.reported = reason;
		this.run.report?.({ state: "suspended", reason });
	}

	/** The transport receives again: the failure count restarts and a reported suspension ends. */
	connected(): void {
		this.failures = this.refusals = this.rejections = 0;
		if (this.reported === undefined) return;
		this.reported = undefined;
		this.run.report?.({ state: "connected" });
	}

	/** Provider refusals and broken connections have independent retry clocks. */
	refused(reason: string): Promise<void> {
		this.suspend(reason);
		return pause(this.run.timers, computeRetryDelayMs(REFUSED_BACKOFF, ++this.refusals), this.run.signal);
	}

	/** Read replacement credentials after each rejection. A read error keeps the run suspended. */
	async reloadSecrets(rejected: string, reason = rejected): Promise<void> {
		const { timers, signal, readSecrets } = this.run;
		this.suspend(reason);
		while (!signal.aborted) {
			await pause(timers, computeRetryDelayMs(CREDENTIALS_BACKOFF, ++this.rejections), signal);
			if (signal.aborted) return;
			try {
				readSecrets();
				return;
			} catch (error) {
				this.suspend(error instanceof Error ? error.message : rejected);
			}
		}
	}

	backoff(attempt: number): Promise<void> {
		return pause(this.run.timers, computeRetryDelayMs(TRANSIENT_BACKOFF, attempt), this.run.signal);
	}

	/** One more transient failure in a row. From the third on the owner is told `reason`. */
	failed(reason: string): Promise<void> {
		this.failures++;
		harnessLog.warn("channels", "a channel receive failed; it is retried", { failures: this.failures, reason });
		if (this.failures >= FAILURES_BEFORE_REPORT) this.suspend(reason);
		return this.backoff(this.failures);
	}
}

export interface ChannelTransportOptions {
	/** Per-destination send spacing runs independently of polling, request deadlines and retry backoff. */
	readonly sendTimers?: TimerPort;
	readonly fetch?: typeof globalThis.fetch;
	readonly timers?: TimerPort;
}

/**
 * What every shipped transport shares: its fetch, its timers, its per-destination send pacing and its one receive loop.
 * `start` reads the transport's secrets (throwing what the owner has to fix) and starts the loop; `stop` ends the loop,
 * waits for it and forgets what the run held.
 */
export abstract class ChannelTransport {
	protected readonly timers: TimerPort;
	/** When each destination may receive its next message. */
	protected readonly pacer: SendPacer;
	private readonly fetchOverride: typeof globalThis.fetch | undefined;
	private abort: AbortController | undefined;
	private loop: Promise<void> | undefined;

	constructor(options: ChannelTransportOptions) {
		this.fetchOverride = options.fetch;
		this.timers = options.timers ?? SYSTEM_TIMER_PORT;
		this.pacer = new SendPacer(options.sendTimers ?? this.timers);
	}

	/** Reads the secrets and starts receiving; rejects with what the owner has to fix when a secret file is not usable. */
	start(onInbound: ChannelInboundHandler, report?: ChannelStatusReporter): void {
		if (this.loop) return;
		this.readSecrets();
		const abort = new AbortController();
		this.abort = abort;
		const reports = new ConnectionReport({
			report,
			timers: this.timers,
			signal: abort.signal,
			readSecrets: () => this.readSecrets(),
		});
		this.loop = this.receive(onInbound, reports, abort.signal);
	}

	async stop(): Promise<void> {
		this.abort?.abort();
		this.abort = undefined;
		const loop = this.loop;
		this.loop = undefined;
		await loop;
		this.forgetRun();
		this.pacer.clear();
	}

	/** The fetch the transport was given, else the runtime's global one, read at call time. */
	protected get fetch(): typeof globalThis.fetch {
		return this.fetchOverride ?? globalThis.fetch;
	}

	/** The running loop's stop signal; undefined while none runs. */
	protected get signal(): AbortSignal | undefined {
		return this.abort?.signal;
	}

	/** Reads every secret the run needs, or throws naming the file and what is wrong with it (never its content). */
	protected abstract readSecrets(): void;

	/** Drops what the run held (its secrets among them) once its loop ended. */
	protected abstract forgetRun(): void;

	protected abstract receive(
		onInbound: ChannelInboundHandler,
		reports: ConnectionReport,
		signal: AbortSignal,
	): Promise<void>;
}
