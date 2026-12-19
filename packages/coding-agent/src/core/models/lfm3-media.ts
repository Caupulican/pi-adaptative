import { readBoundedResponse } from "../../kernel/bounded-response.ts";
import { isNonNullObject } from "../util/value-guards.ts";
import { isLoopbackModelEndpoint } from "./model-endpoint.ts";

/** Native Ollama media endpoints. Audio is deliberately kept out of Pi's image message type. */
const MAX_MEDIA_BYTES = 32 * 1024 * 1024;
const MAX_MEDIA_ITEMS = 16;
const MAX_TEXT_BYTES = 64 * 1024;
const MAX_SPEECH_CHARS = 4096;
const DEFAULT_TIMEOUT_MS = 120_000;

export class Lfm3MediaClient {
	private readonly baseUrl: string;
	private readonly transport: typeof fetch;

	constructor(args: { baseUrl: string; fetch?: typeof fetch }) {
		const url = new URL(args.baseUrl);
		if (
			!isLoopbackModelEndpoint(args.baseUrl) ||
			!["http:", "https:"].includes(url.protocol) ||
			url.username ||
			url.password ||
			url.search ||
			url.hash
		)
			throw new Error(
				"Ollama media endpoint must be a loopback HTTP(S) URL without credentials, query, or fragment",
			);
		this.baseUrl = args.baseUrl.replace(/\/$/, "");
		this.transport = args.fetch ?? fetch;
	}

	private async request(path: string, body: string | FormData, signal?: AbortSignal): Promise<Response> {
		const timeout = AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
		const response = await this.transport(`${this.baseUrl}${path}`, {
			method: "POST",
			...(typeof body === "string" ? { headers: { "content-type": "application/json" } } : {}),
			body,
			redirect: "error",
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
		if (!response.ok) {
			let details: string;
			try {
				details = (await readBoundedResponse(response, MAX_TEXT_BYTES)).toString("utf8").slice(0, 2048);
			} catch (error) {
				throw new Error(`Ollama ${path} HTTP ${response.status}: unable to read bounded error response`, {
					cause: error,
				});
			}
			throw new Error(`Ollama ${path} HTTP ${response.status}: ${details}`);
		}
		return response;
	}

	private async requestJson(path: string, body: string | FormData, signal?: AbortSignal): Promise<unknown> {
		const response = await this.request(path, body, signal);
		return JSON.parse((await readBoundedResponse(response, MAX_TEXT_BYTES)).toString("utf8"));
	}

	async chat(args: {
		model: string;
		prompt: string;
		images?: readonly Uint8Array[];
		audio?: Uint8Array;
		signal?: AbortSignal;
	}): Promise<string> {
		if ((args.images?.length ?? 0) + (args.audio ? 1 : 0) > MAX_MEDIA_ITEMS)
			throw new Error("Media must contain at most 16 items");
		const media = [...(args.images ?? []), ...(args.audio ? [args.audio] : [])];
		if (
			media.length > MAX_MEDIA_ITEMS ||
			media.some((item) => item.byteLength === 0) ||
			media.reduce((sum, item) => sum + item.byteLength, 0) > MAX_MEDIA_BYTES
		)
			throw new Error("Media must contain at most 16 nonempty items totaling at most 32 MiB");
		const result = await this.requestJson(
			"/api/chat",
			JSON.stringify({
				model: args.model,
				stream: false,
				think: false,
				options: { temperature: 0.1, top_k: 50, repeat_penalty: 1.1, num_predict: 256 },
				messages: [
					{
						role: "user",
						content: args.prompt,
						...(media.length ? { images: media.map((item) => Buffer.from(item).toString("base64")) } : {}),
					},
				],
			}),
			args.signal,
		);
		if (
			!isNonNullObject(result) ||
			result.done !== true ||
			("done_reason" in result && result.done_reason !== "stop") ||
			!isNonNullObject(result.message) ||
			typeof result.message.content !== "string"
		)
			throw new Error("Ollama chat did not return a completed text response");
		return result.message.content;
	}

	async speak(args: { model: string; input: string; voice?: string; signal?: AbortSignal }): Promise<Uint8Array> {
		if (!args.input.trim() || Array.from(args.input).length > MAX_SPEECH_CHARS)
			throw new Error("Speech input must contain 1–4096 characters");
		const response = await this.request(
			"/v1/audio/speech",
			JSON.stringify({ model: args.model, input: args.input, voice: args.voice, response_format: "wav" }),
			args.signal,
		);
		const bytes = await readBoundedResponse(response, MAX_MEDIA_BYTES);
		if (bytes.length <= 44 || bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WAVE")
			throw new Error("Speech response is empty, oversized, or invalid WAV");
		return bytes;
	}

	async transcribe(args: {
		model: string;
		audio: Uint8Array;
		filename?: string;
		signal?: AbortSignal;
	}): Promise<string> {
		if (!args.audio.length || args.audio.length > MAX_MEDIA_BYTES)
			throw new Error("Audio must be nonempty and at most 32 MiB");
		const form = new FormData();
		form.set("model", args.model);
		form.set("file", new Blob([new Uint8Array(args.audio)]), args.filename ?? "audio.wav");
		form.set("response_format", "json");
		const result = await this.requestJson("/v1/audio/transcriptions", form, args.signal);
		if (!isNonNullObject(result) || typeof result.text !== "string" || !result.text.trim())
			throw new Error("Transcription did not return completed text");
		return result.text;
	}
}
