/** Admits every web request, redirect and retry before handing its pinned address to the transport. */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import * as Effect from "effect/Effect";
import ipaddr from "ipaddr.js";
import type { PublicWebOperations, WebResponse } from "./public-web-http.ts";
import { requestPublicWeb } from "./public-web-http.ts";
import { sharedWebCache, WebCache, waitForWebOperation } from "./web-cache.ts";
import { MAX_WEBFETCH_TIMEOUT_SECONDS } from "./webfetch-limits.ts";

export const MAX_WEB_RESPONSE_BYTES = 5 * 1024 * 1024;
export const MAX_WEB_TIMEOUT_SECONDS = MAX_WEBFETCH_TIMEOUT_SECONDS;
const MAX_REDIRECTS = 5;
export const PI_USER_AGENT = "Pi-Adaptative-WebFetch";
const MAX_RETRY_DELAY_MS = 5_000;
const WEB_RESPONSE_TTL_MS = 5 * 60_000;
const operationScopes = new WeakMap<PublicWebOperations, number>();
let nextOperationScope = 0;

function operationScope(operations: PublicWebOperations): number {
	const current = operationScopes.get(operations);
	if (current !== undefined) return current;
	const assigned = nextOperationScope++;
	operationScopes.set(operations, assigned);
	return assigned;
}

/** A completed exchange whose status is not success. Transport, policy, and timeout failures stay plain errors. */
export class PublicWebHttpError extends Error {
	readonly status: number;
	readonly url: string;
	constructor(status: number, url: string) {
		super(`HTTP ${status} fetching ${url}`);
		this.name = "PublicWebHttpError";
		this.status = status;
		this.url = url;
	}
}

/** A redirect the request was told not to follow: the exchange is complete, its status and target are the observation. */
export class PublicWebRedirectError extends PublicWebHttpError {
	readonly target: URL;
	constructor(status: number, url: string, target: URL) {
		super(status, url);
		this.name = "PublicWebRedirectError";
		this.target = target;
	}
}

/**
 * Which addresses a request may reach and which redirects it follows. The default is the public Internet with every
 * redirect followed (WebFetch). `ownedServices` is for pages the owner runs or watches: loopback, private and
 * unique-local addresses are reachable too, link-local (cloud metadata), multicast, broadcast, unspecified and
 * reserved ones never are, and a redirect to another scheme, host or port is returned as a status instead of followed.
 */
export interface PublicWebPolicy {
	readonly reach: "public" | "ownedServices";
}

const UNREACHABLE_RANGES: ReadonlySet<string> = new Set([
	"linkLocal",
	"multicast",
	"broadcast",
	"unspecified",
	"reserved",
]);

export const nativeOperations: PublicWebOperations = {
	lookup: (hostname) => lookup(hostname, { all: true }),
	request: requestPublicWeb,
};

function publicUrl(input: string): URL {
	if (input.length > 8192) throw new Error("URL exceeds 8192 characters");
	const url = new URL(input);
	if (!["http:", "https:"].includes(url.protocol)) throw new Error("URL must use HTTP or HTTPS");
	if (url.username || url.password) throw new Error("URL credentials are not permitted");
	url.hash = "";
	return url;
}

export function assertPublicAddress(address: string): void {
	const parsed = isIP(address) ? ipaddr.process(address) : undefined;
	// ipaddr's default "unicast" also includes unallocated IPv6 space. Restrict IPv6 to
	// the global-unicast allocation in addition to excluding its special-purpose subranges.
	if (parsed?.range() !== "unicast" || (parsed.kind() === "ipv6" && (parsed.toByteArray()[0] & 0xe0) !== 0x20)) {
		throw new Error("WebFetch permits public Internet addresses only");
	}
}

export function assertReachableAddress(address: string, policy: PublicWebPolicy | undefined): void {
	if (policy?.reach !== "ownedServices") {
		assertPublicAddress(address);
		return;
	}
	if (isIP(address) === 0 || UNREACHABLE_RANGES.has(ipaddr.process(address).range()))
		throw new Error(
			"This address is not reachable by a watch: link-local, multicast, broadcast and reserved ranges are refused",
		);
}

function retryDelay(value: string | null): number {
	if (value === null) return 250;
	const ms = /^\d+$/u.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
	return Number.isNaN(ms) ? 250 : Math.min(MAX_RETRY_DELAY_MS, Math.max(0, ms));
}

function decoder(charset: string | undefined): TextDecoder {
	try {
		return new TextDecoder(charset);
	} catch {
		return new TextDecoder("utf-8");
	}
}

async function collectResponse(
	response: WebResponse,
	signal: AbortSignal,
	maxBytes = MAX_WEB_RESPONSE_BYTES,
): Promise<Uint8Array> {
	const tooLarge = () => new Error(`Response too large (${maxBytes / 1024 / 1024} MiB maximum)`);
	const declared = response.headers.get("content-length");
	if (declared && /^\d+$/.test(declared) && Number(declared) > maxBytes) throw tooLarge();
	if (!response.body) return new Uint8Array();
	const reader = response.body.getReader();
	let body = Buffer.allocUnsafe(64 * 1024);
	let length = 0;
	try {
		while (true) {
			const chunk = await waitForWebOperation(reader.read(), signal);
			if (chunk.done) return Uint8Array.from(body.subarray(0, length));
			const next = length + chunk.value.byteLength;
			if (next > maxBytes) throw tooLarge();
			if (next > body.byteLength) {
				const grown = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(next, body.byteLength * 2)));
				body.copy(grown, 0, 0, length);
				body = grown;
			}
			body.set(chunk.value, length);
			length = next;
		}
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

interface ConditionalHeaders {
	ifNoneMatch?: string;
	ifModifiedSince?: string;
	/** Validators learned at a redirect target belong only to that representation. */
	url?: string;
}

interface WebReadOptions {
	readonly maxBytes?: number;
	readonly policy?: PublicWebPolicy;
	readonly allowCustomPorts?: boolean;
	readonly allowPdf?: boolean;
}

interface WebRequestOptions extends WebReadOptions {
	readonly conditional?: ConditionalHeaders;
	readonly json?: Readonly<Record<string, unknown>>;
	readonly credential?: { header: "Authorization" | "X-Subscription-Token" | "x-api-key"; value: string };
}

interface ResponseValidators {
	etag?: string;
	lastModified?: string;
	cacheable: boolean;
	freshForMs?: number;
}

export interface FetchedWebContent extends ResponseValidators {
	url: string;
	contentType: string;
	text: string;
	rawBytes: Uint8Array;
	bytes: number;
	/** The final response's status (a 2xx: any other status is a {@link PublicWebHttpError}). */
	status: number;
	notModified?: false;
}

interface WebNotModified extends ResponseValidators {
	notModified: true;
}

function timeoutMs(timeout: number): number {
	if (!Number.isFinite(timeout) || timeout <= 0 || timeout > MAX_WEB_TIMEOUT_SECONDS) {
		throw new Error(`Timeout must be greater than 0 and at most ${MAX_WEB_TIMEOUT_SECONDS} seconds`);
	}
	return Math.ceil(timeout * 1000);
}

function responseValidators(response: WebResponse): ResponseValidators {
	const cacheControl = response.headers.get("cache-control") ?? "";
	const maxAge = /(?:^|,)\s*max-age\s*=\s*"?(\d+)/iu.exec(cacheControl)?.[1];
	return {
		etag: response.headers.get("etag") ?? undefined,
		lastModified: response.headers.get("last-modified") ?? undefined,
		cacheable: !/\b(?:no-store|private)\b/iu.test(cacheControl) && response.headers.get("vary")?.trim() !== "*",
		freshForMs: /\bno-cache\b/iu.test(cacheControl)
			? 0
			: maxAge === undefined
				? undefined
				: Math.min(WEB_RESPONSE_TTL_MS, Number(maxAge) * 1000),
	};
}

/** One deadline, public-address admission and streamed byte bound across the entire redirect chain. */
export class PublicWebClient {
	private readonly operations: PublicWebOperations;
	private readonly cache: WebCache;

	constructor(operations: PublicWebOperations = nativeOperations, cache?: WebCache) {
		this.operations = operations;
		this.cache = cache ?? (operations === nativeOperations ? sharedWebCache : new WebCache());
	}

	async get(
		input: string,
		accept: string,
		timeout = 30,
		parentSignal?: AbortSignal,
		options: WebReadOptions = {},
	): Promise<FetchedWebContent> {
		const result = await this.request(input, accept, timeout, parentSignal, options);
		if (result.notModified) throw new Error("Unexpected HTTP 304 without a cached representation");
		return result;
	}

	async getCached(
		input: string,
		accept: string,
		timeout = 30,
		parentSignal?: AbortSignal,
		options: WebReadOptions = {},
	): Promise<FetchedWebContent & { cached: boolean }> {
		const duration = timeoutMs(timeout);
		const url = publicUrl(input);
		this.assertPort(url, options);
		const readOptions: WebReadOptions = {
			maxBytes: options.maxBytes,
			allowPdf: options.allowPdf,
			allowCustomPorts: options.allowCustomPorts,
			policy: options.policy && { reach: options.policy.reach },
		};
		const key = JSON.stringify([
			"url",
			operationScope(this.operations),
			url.href,
			accept,
			readOptions.policy?.reach ?? "public",
			readOptions.allowCustomPorts === true,
			readOptions.allowPdf === true,
			readOptions.maxBytes ?? MAX_WEB_RESPONSE_BYTES,
		]);
		const timeoutSignal = AbortSignal.timeout(duration);
		const signal = parentSignal ? AbortSignal.any([parentSignal, timeoutSignal]) : timeoutSignal;
		const { value, cached } = await this.cache.read<FetchedWebContent>(
			key,
			WEB_RESPONSE_TTL_MS,
			async (stale, owner) => {
				const conditional = stale && {
					url: stale.url,
					ifNoneMatch: stale.etag,
					ifModifiedSince: stale.lastModified,
				};
				const result = await this.request(url.href, accept, MAX_WEB_TIMEOUT_SECONDS, owner, {
					...readOptions,
					conditional,
				});
				if (result.notModified && !stale) throw new Error("Unexpected HTTP 304 without a cached representation");
				const value = result.notModified
					? {
							...stale!,
							etag: result.etag ?? stale!.etag,
							lastModified: result.lastModified ?? stale!.lastModified,
							cacheable: result.cacheable,
							freshForMs: result.freshForMs ?? stale!.freshForMs,
						}
					: result;
				return {
					value,
					bytes: value.bytes + Buffer.byteLength(value.text),
					cacheable: value.cacheable,
					ttl: value.freshForMs,
					revalidated: result.notModified,
				};
			},
			signal,
		);
		return { ...value, cached };
	}

	async request(
		input: string,
		accept: string,
		timeout = 30,
		parentSignal?: AbortSignal,
		options: WebRequestOptions = {},
	): Promise<FetchedWebContent | WebNotModified> {
		const duration = timeoutMs(timeout);
		parentSignal?.throwIfAborted();
		if (options.maxBytes !== undefined && (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1))
			throw new Error("Invalid response byte limit");
		const operation = Effect.acquireUseRelease(
			Effect.sync(() => {
				const controller = new AbortController();
				return {
					controller,
					result: this.fetchChain(input, accept, controller.signal, options),
				};
			}),
			({ result }) => Effect.tryPromise({ try: () => result, catch: (error) => error }),
			({ controller, result }) =>
				Effect.promise(async () => {
					controller.abort();
					// Interruption is not complete until the HTTP adapter and reader have released.
					await result.catch(() => {});
				}),
		).pipe(Effect.timeoutFail({ duration, onTimeout: () => new Error("WebFetch request timed out") }));
		const result = await Effect.runPromise(Effect.either(operation), { signal: parentSignal });
		if (result._tag === "Left") throw result.left;
		return result.right;
	}

	private assertPort(url: URL, options: WebReadOptions): void {
		// URL normalizes the two protocol-default explicit ports to an empty port.
		if (
			url.port &&
			options.policy?.reach !== "ownedServices" &&
			!options.allowCustomPorts &&
			this.operations === nativeOperations
		)
			throw new Error("WebFetch permits only the default public HTTP and HTTPS ports");
	}

	private async fetchChain(
		input: string,
		accept: string,
		signal: AbortSignal,
		options: WebRequestOptions,
	): Promise<FetchedWebContent | WebNotModified> {
		let url = publicUrl(input);
		const origin = url.origin;
		const privateRequest = options.credential !== undefined || options.json !== undefined;
		if (privateRequest && url.protocol !== "https:") throw new Error("Search API requests require HTTPS");
		const visited = new Set<string>();
		let redirects = 0;
		let retryingCurrentUrl = false;
		let retried = false;
		while (true) {
			signal.throwIfAborted();
			this.assertPort(url, options);
			if (redirects > MAX_REDIRECTS || (!retryingCurrentUrl && visited.has(url.href)))
				throw new Error("Redirect limit or loop detected");
			retryingCurrentUrl = false;
			visited.add(url.href);
			const hostname = url.hostname.replace(/^\[|\]$/g, "");
			const family = isIP(hostname);
			const addresses = family
				? [{ address: hostname, family }]
				: await waitForWebOperation(this.operations.lookup(hostname), signal);
			if (addresses.length === 0) throw new Error("DNS returned no addresses");
			for (const { address, family } of addresses) {
				assertReachableAddress(address, options.policy);
				if (isIP(address) !== family) throw new Error("DNS returned an invalid address family");
			}
			signal.throwIfAborted();
			const headers: Record<string, string> = {
				"User-Agent": PI_USER_AGENT,
				Accept: accept,
				"Accept-Language": "en-US,en;q=0.9",
			};
			if (options.credential) headers[options.credential.header] = options.credential.value;
			const conditional = options.conditional;
			if (conditional && (conditional.url ?? input) === url.href) {
				if (conditional.ifNoneMatch) headers["If-None-Match"] = conditional.ifNoneMatch;
				if (conditional.ifModifiedSince) headers["If-Modified-Since"] = conditional.ifModifiedSince;
			}
			const { response, close } = await this.operations.request({
				url,
				address: addresses[0],
				signal,
				headers,
				json: options.json,
			});
			const challenged = response.headers.get("cf-mitigated")?.toLowerCase() === "challenge";
			const retry = !challenged && !retried && (response.status === 429 || response.status === 503);
			let requestFailed = false;
			try {
				if (challenged) throw new PublicWebHttpError(response.status, url.href);
				if ([301, 302, 303, 307, 308].includes(response.status)) {
					const location = response.headers.get("location");
					if (!location) throw new Error("Redirect has no Location header");
					const next = publicUrl(new URL(location, url).href);
					if (options.policy?.reach === "ownedServices" && next.origin !== url.origin)
						throw new PublicWebRedirectError(response.status, url.href, next);
					if (privateRequest && next.origin !== origin) throw new Error("Search API redirect changed origin");
					if (options.json !== undefined && response.status !== 307 && response.status !== 308)
						throw new Error("Search API redirect changed request method");
					if (url.protocol === "https:" && next.protocol !== "https:")
						throw new Error("HTTPS downgrade redirect denied");
					url = next;
					redirects++;
					retried = false;
					continue;
				}
				if (!retry) return await this.readResponse(response, url, headers, signal, options);
			} catch (error) {
				requestFailed = true;
				throw error;
			} finally {
				await response.body?.cancel().catch(() => {});
				// A disposal error must not replace the HTTP/body failure that caused disposal.
				if (requestFailed) await close().catch(() => {});
				else await close();
			}
			await delay(retryDelay(response.headers.get("retry-after")), undefined, { signal });
			retried = true;
			retryingCurrentUrl = true;
		}
	}

	private async readResponse(
		response: WebResponse,
		url: URL,
		headers: Record<string, string>,
		signal: AbortSignal,
		options: WebReadOptions,
	): Promise<FetchedWebContent | WebNotModified> {
		const validators = responseValidators(response);
		if (response.status === 304 && (headers["If-None-Match"] || headers["If-Modified-Since"]))
			return { ...validators, notModified: true };
		if (response.status < 200 || response.status >= 300) throw new PublicWebHttpError(response.status, url.href);
		const contentType = response.headers.get("content-type") ?? "";
		const mime = contentType.split(";", 1)[0].trim().toLowerCase();
		const pdf = mime === "application/pdf" && options.allowPdf;
		if (
			mime &&
			!pdf &&
			!mime.startsWith("text/") &&
			!/^application\/(json|xml|javascript|x-javascript|[\w.+-]+\+(json|xml))$/.test(mime)
		)
			throw new Error(`Unsupported fetched content type: ${mime}`);
		const rawBytes = await collectResponse(
			response,
			signal,
			Math.min(options.maxBytes ?? MAX_WEB_RESPONSE_BYTES, MAX_WEB_RESPONSE_BYTES),
		);
		signal.throwIfAborted();
		const charset = /charset\s*=\s*["']?([^;\s"']+)/i.exec(contentType)?.[1];
		return {
			...validators,
			url: url.href,
			contentType: mime,
			text: pdf ? "" : decoder(charset).decode(rawBytes),
			rawBytes,
			bytes: rawBytes.byteLength,
			status: response.status,
		};
	}
}
