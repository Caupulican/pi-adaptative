/** Collect a bounded binary body without retaining an unbounded list of tiny chunks. */
import { awaitWithSignal } from "./preflight.ts";

export async function readBoundedResponse(
	response: { readonly body: ReadableStream<Uint8Array> | null },
	limit: number,
	tooLarge = () => new Error(`Response exceeds ${limit} bytes`),
	signal?: AbortSignal,
): Promise<Buffer> {
	if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("Invalid response byte limit");
	const reader = response.body?.getReader();
	if (!reader) return Buffer.alloc(0);
	let buffer = Buffer.alloc(Math.min(limit, 64 * 1024));
	let size = 0;
	try {
		for (;;) {
			const part = await awaitWithSignal(reader.read(), signal);
			if (part.done) return buffer.subarray(0, size);
			const next = size + part.value.byteLength;
			if (next > limit) throw tooLarge();
			if (next > buffer.length) {
				const grown = Buffer.alloc(Math.min(limit, Math.max(next, buffer.length * 2)));
				buffer.copy(grown, 0, 0, size);
				buffer = grown;
			}
			buffer.set(part.value, size);
			size = next;
		}
	} finally {
		// Cancellation closes pending reads synchronously, but an upstream cleanup promise can stall.
		void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}
