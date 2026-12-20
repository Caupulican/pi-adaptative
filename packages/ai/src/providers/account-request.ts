export const MAX_ACCOUNT_RESPONSE_BYTES = 256 * 1024;

export function isAccountHeaderValue(value: unknown, maxLength = 64 * 1024): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= maxLength && !/[^\x21-\x7e]/.test(value);
}

export class AccountRequestError extends Error {
	readonly status?: number;
	readonly retryAfterMs?: number;

	constructor(message: string, status?: number, retryAfterMs?: number) {
		super(message);
		this.status = status;
		this.retryAfterMs = retryAfterMs;
	}
}

export interface AccountJsonRequest {
	url: string;
	headers: Headers;
	init?: RequestInit;
	signal?: AbortSignal;
	maxResponseBytes?: number;
	fetch?: typeof fetch;
	label: string;
	errorType: typeof AccountRequestError;
}

export const MAX_ACCOUNT_RETRY_AFTER_MS = 15 * 60_000;

export function retryAfterMs(response: Response, maxMs?: number): number | undefined {
	const raw = response.headers.get("retry-after")?.trim();
	if (!raw) return undefined;
	const seconds = maxMs === undefined ? /^\d{1,6}$/ : /^\d+$/;
	const delay = seconds.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - Date.now();
	return delay > 0 ? Math.min(delay, maxMs ?? MAX_ACCOUNT_RETRY_AFTER_MS) : undefined;
}

export async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string | undefined> {
	if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new RangeError("Invalid response byte limit");
	if (!response.body) return "";
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let bytes = 0;
	const parts: string[] = [];
	let complete = false;
	try {
		while (true) {
			const { done, value } = await reader.read();
			complete = done;
			if (done) break;
			bytes += value.byteLength;
			if (bytes > maxBytes) return undefined;
			parts.push(decoder.decode(value, { stream: true }));
		}
		parts.push(decoder.decode());
		return parts.join("");
	} finally {
		if (!complete) await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

export async function requestBoundedAccountJson(request: AccountJsonRequest): Promise<unknown> {
	const fetchImpl = request.fetch ?? globalThis.fetch;
	if (typeof fetchImpl !== "function") throw new request.errorType("Fetch is unavailable in this runtime");
	const response = await fetchImpl(request.url, {
		...request.init,
		headers: request.headers,
		signal: request.signal,
		redirect: "error",
	});
	if (!response.ok) {
		await response.body?.cancel().catch(() => {});
		const { status } = response;
		throw new request.errorType(`${request.label} request failed (HTTP ${status})`, status, retryAfterMs(response));
	}
	const limit = request.maxResponseBytes ?? MAX_ACCOUNT_RESPONSE_BYTES;
	const text = await readBoundedResponseText(response, limit);
	if (text === undefined)
		throw new request.errorType(`${request.label} response exceeded the ${limit / 1024} KiB limit`, response.status);
	try {
		return JSON.parse(text) as unknown;
	} catch {
		throw new request.errorType(`${request.label} response was not valid JSON`, response.status);
	}
}
