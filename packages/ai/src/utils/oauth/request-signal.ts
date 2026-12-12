/** One deadline covers OAuth response headers and body consumption; caller cancellation wins upstream. */
export function createOAuthRequestSignal(signal?: AbortSignal): AbortSignal {
	signal?.throwIfAborted();
	const timeout = AbortSignal.timeout(30_000);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export function oauthFormRequest(
	fields: Record<string, string>,
	signal?: AbortSignal,
	headers?: Record<string, string>,
) {
	return {
		method: "POST",
		headers: { ...headers, Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams(fields),
		signal: createOAuthRequestSignal(signal),
	};
}
