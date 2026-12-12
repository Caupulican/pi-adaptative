import { StreamingLineDecoder } from "../utils/streaming-lines.ts";

/** A final blank line flushes a pending SSE event and is ignored by NDJSON. Only read failures are transport errors. */
export async function* readLineEvents<T>(
	body: ReadableStream<Uint8Array>,
	maxLineChars: number,
	decode: (line: string) => T | null | undefined,
	options: { beforeRead?: () => void; readError?: (cause: unknown) => Error },
): AsyncGenerator<T> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	const lines = new StreamingLineDecoder(maxLineChars);
	let complete = false;
	try {
		while (!complete) {
			options.beforeRead?.();
			let chunk: Awaited<ReturnType<typeof reader.read>>;
			try {
				chunk = await reader.read();
			} catch (error) {
				throw options.readError ? options.readError(error) : error;
			}
			complete = chunk.done;
			const batch = lines.pushBytes(decoder, chunk);
			if (complete) batch.push("");
			for (const line of batch) {
				const event = decode(line);
				if (event != null) yield event;
			}
		}
	} finally {
		if (!complete) await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}
