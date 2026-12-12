import {
	type AssistantMessage,
	AssistantMessageEventStream,
	type Context,
	createEmptyUsage,
	type Model,
	registerApiProvider,
	type SimpleStreamOptions,
	type StreamOptions,
	type ToolCall,
	type Usage,
	unregisterApiProviders,
} from "@caupulican/pi-ai";

export const HARNESS_API = "harness-script";
export const HARNESS_PROVIDER = "harness-script";

export interface ScriptedRequest {
	readonly sequence: number;
	readonly model: Model<typeof HARNESS_API>;
	readonly context: Context;
	readonly options: StreamOptions | undefined;
}

export interface ScriptedReply {
	content: AssistantMessage["content"];
	stopReason?: AssistantMessage["stopReason"];
	errorMessage?: string;
	/** Actual externally reported accounting, consumed by the native budget owners. */
	usage?: Usage;
}

export interface ScriptedPartialFrame {
	readonly partialContent: AssistantMessage["content"];
	readonly event:
		| { type: "text_start" | "toolcall_start"; contentIndex: number }
		| { type: "text_delta" | "toolcall_delta"; contentIndex: number; delta: string }
		| { type: "text_end"; contentIndex: number; content: string }
		| { type: "toolcall_end"; contentIndex: number; toolCall: ToolCall };
	readonly gate?: Promise<void>;
	check?(request: ScriptedRequest): void;
}

export interface ScriptStep {
	name: string;
	gate?: Promise<void>;
	/** Late-result control: ignore only the request's abort; provider disposal still cancels and joins this producer. */
	ignoresAbort?: boolean;
	/** Explicit failed-physical-join control; the scenario MUST eventually release its gate and join this producer. */
	ignoresLifetimeAbort?: boolean;
	frames?: readonly ScriptedPartialFrame[];
	check?(request: ScriptedRequest): void;
	/** Synchronous observation of the actual terminal emitted by this transport, including late or canceled terminals. */
	onTerminal?(request: ScriptedRequest, message: AssistantMessage): void;
	/** Retain this step until a real production request carries the expected evidence. No requests are generated. */
	until?(request: ScriptedRequest): boolean;
	/** Bound repeated production requests; defaults to 32. Exhaustion is a script failure. */
	maxRequests?: number;
	/**
	 * The transport failed before the response began (a refused connection, an HTTP error status): as a real provider does, the
	 * stream emits no `start` event, only the error terminal. Requires an error reply without frames.
	 */
	beforeStart?: boolean;
	/**
	 * Zero-or-one: a request may consume this step like any other, and the scenario may also end with it unconsumed, for a
	 * request whose occurrence production settlement order decides. It is the tail of its track: nothing is enqueued behind it
	 * until a request consumes it or `retireOptional` retires it, so it never answers a request meant for a later step, and no
	 * later step waits behind it. The one request that consumes it is answered at once: no gate, frame gate, abort override,
	 * `until` or `maxRequests`. `assertDrained` does not count it. `cancelPending` and `rollbackRegistration` leave it in place,
	 * so a request already streaming when the cutoff aborts it still matches it and ends canceled rather than unscripted; a request
	 * begun after the cutoff is the cutoff's own failure. A request with no step left is still a script failure.
	 */
	optional?: boolean;
	/** Reply callbacks are synchronous; controlled asynchronous ordering belongs in the cancellable gate. */
	reply: ScriptedReply | ((request: ScriptedRequest) => ScriptedReply);
}

interface ScriptTrack {
	readonly modelId: string;
	readonly matches?: ((request: ScriptedRequest) => boolean) | { readonly lastMessageIncludes: string };
	readonly steps: ScriptStep[];
}

export interface Barrier {
	promise: Promise<void>;
	release(): void;
}

export function createBarrier(): Barrier {
	let release!: () => void;
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}

export function text(name: string, value: string): ScriptStep {
	return { name, reply: { content: [{ type: "text", text: value }] } };
}

export function phasedReply(commentary: string, answer: string): ScriptedReply {
	return {
		content: [
			{
				type: "text",
				text: commentary,
				textSignature: JSON.stringify({ v: 1, id: "msg_progress", phase: "commentary" }),
			},
			{
				type: "text",
				text: answer,
				textSignature: JSON.stringify({ v: 1, id: "msg_answer", phase: "final_answer" }),
			},
		],
	};
}

export function calls(
	name: string,
	toolCalls: readonly { id: string; name: string; arguments: Record<string, unknown> }[],
): ScriptStep {
	return {
		name,
		reply: {
			content: toolCalls.map((call): ToolCall => ({ type: "toolCall", ...structuredClone(call) })),
			stopReason: "toolUse",
		},
	};
}

export function fail(name: string, errorMessage: string): ScriptStep {
	return { name, reply: { content: [], stopReason: "error", errorMessage } };
}

/**
 * A connection the transport could not open: no `start` event, an error terminal with no content. The default message is the
 * default of the pinned OpenAI SDK's `APIConnectionError`; it matches the classifier's generic `connection.?error` network pattern
 * and none of the patterns tested before it, so it is filed as a retryable network error.
 */
export function connectError(name: string, errorMessage = "Connection error."): ScriptStep {
	return { ...fail(name, errorMessage), beforeStart: true };
}

/**
 * A quota refusal: the HTTP error arrives before the response begins and carries the provider's retry-after the way the
 * transport preserves it through string-only boundaries (the suffix and seconds format of pi-ai's `appendProviderRetryDirective`).
 * The usage-limit text matches the quota pattern, which the classifier tests before its rate-limit and network patterns, so it is
 * filed as `billing_or_quota`, not retryable, with the directive's delay as `retryAfterMs`.
 */
export function quota(name: string, retryAfterMs: number): ScriptStep {
	if (!Number.isSafeInteger(retryAfterMs) || retryAfterMs < 1)
		throw new RangeError("quota requires a positive retry-after");
	const seconds = retryAfterMs / 1000;
	const retryAfter = Number.isInteger(seconds) ? String(seconds) : String(Number(seconds.toFixed(3)));
	return connectError(
		name,
		`429 Usage limit reached for this account.\nProvider retry directive: retry after ${retryAfter}s.`,
	);
}

/**
 * A stream that fails after it has streamed `frames`: the error terminal keeps the partial content the last frame carried, as a
 * real transport's error termination does.
 */
export function errorAfterFrames(
	name: string,
	frames: readonly ScriptedPartialFrame[],
	errorMessage: string,
): ScriptStep {
	const last = frames.at(-1);
	if (last === undefined) throw new Error(`Step ${name} requires at least one frame before its error`);
	return {
		name,
		frames,
		reply: { content: structuredClone(last.partialContent), stopReason: "error", errorMessage },
	};
}

/** Script only the provider boundary: the session and every child still run their production loop. */
export class ScriptedProvider {
	readonly requests: ScriptedRequest[] = [];
	readonly reached: string[] = [];
	/** Waits on `reached`, woken by each step the provider reaches (see {@link whenReached}). */
	private readonly reachedWaiters = new Set<{ key: string; mark: number; resolve: () => void }>();
	readonly failures: string[] = [];
	readonly terminals: Array<{
		sequence: number;
		modelId: string;
		stopReason: AssistantMessage["stopReason"];
		requestAborted: boolean;
		ignoredRequestAbort: boolean;
	}> = [];
	private readonly scripts = new Map<string, ScriptTrack>();
	private readonly modelOptions = new Map<
		string,
		Partial<
			Pick<
				Model<typeof HARNESS_API>,
				"cost" | "contextWindow" | "maxTokens" | "input" | "reasoning" | "defaultThinkingLevel" | "thinkingLevelMap"
			>
		>
	>();
	private readonly stepRequests = new Map<ScriptStep, number>();
	private readonly active = new Set<AbortController>();
	private readonly producers = new Set<Promise<void>>();
	private lastTimestamp = 0;
	private readonly sourceId: string;
	private registered = false;
	private disposed = false;
	private readonly lifetimeAbort = new AbortController();

	constructor(sourceId = "harness-script") {
		this.sourceId = sourceId;
	}

	model(id: string, contextWindow = 32768): Model<typeof HARNESS_API> {
		return {
			id,
			name: `Scripted ${id}`,
			api: HARNESS_API,
			provider: HARNESS_PROVIDER,
			baseUrl: "https://harness.invalid",
			reasoning: false,
			input: ["text"],
			contextWindow,
			maxTokens: 4096,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			...structuredClone(this.modelOptions.get(id) ?? {}),
		};
	}

	configureModel(
		id: string,
		options: Partial<
			Pick<
				Model<typeof HARNESS_API>,
				"cost" | "contextWindow" | "maxTokens" | "input" | "reasoning" | "defaultThinkingLevel" | "thinkingLevelMap"
			>
		>,
	): void {
		if (this.requests.length || this.disposed) throw new Error("Configure model metadata before requests start");
		this.modelOptions.set(id, structuredClone(options));
	}

	setModelReasoning(
		id: string,
		reasoning: boolean,
		thinkingLevelMap?: Model<typeof HARNESS_API>["thinkingLevelMap"],
	): void {
		if (this.disposed) throw new Error("Cannot update model reasoning after provider disposal");
		const existing = structuredClone(this.modelOptions.get(id) ?? {});
		if (reasoning) {
			existing.reasoning = true;
			if (thinkingLevelMap !== undefined) existing.thinkingLevelMap = structuredClone(thinkingLevelMap);
		} else {
			delete existing.reasoning;
			delete existing.thinkingLevelMap;
			delete existing.defaultThinkingLevel;
		}
		this.modelOptions.set(id, existing);
	}

	enqueue(modelId: string, ...steps: ScriptStep[]): void {
		this.enqueueTrack(modelId, modelId, undefined, ...steps);
	}

	/** Route concurrent same-model actors by their actual request context; ambiguity fails closed. */
	enqueueTrack(trackId: string, modelId: string, matches: ScriptTrack["matches"], ...steps: ScriptStep[]): void {
		if (this.disposed || this.lifetimeAbort.signal.aborted)
			throw new Error("Cannot enqueue work after provider cutoff");
		if (matches?.constructor.name === "AsyncFunction")
			throw new TypeError("Script track selection must be synchronous");
		for (const step of steps) {
			for (const callback of [
				step.reply,
				step.check,
				step.until,
				step.onTerminal,
				...(step.frames?.map((frame) => frame.check) ?? []),
			]) {
				if (typeof callback === "function" && callback.constructor.name === "AsyncFunction") {
					throw new TypeError(`Step ${step.name} must use synchronous callbacks and an external gate`);
				}
			}
			if (
				step.ignoresLifetimeAbort &&
				(!step.ignoresAbort || (!step.gate && !step.frames?.some((frame) => frame.gate)))
			) {
				throw new Error(`Step ${step.name} requires an explicit gated request-abort-ignoring lifetime control`);
			}
			if (step.maxRequests !== undefined && (!Number.isSafeInteger(step.maxRequests) || step.maxRequests < 1)) {
				throw new RangeError(`Step ${step.name} requires a positive bounded maxRequests`);
			}
			if (
				step.beforeStart &&
				(step.frames !== undefined || typeof step.reply === "function" || step.reply.stopReason !== "error")
			) {
				throw new Error(
					`Step ${step.name} fails before its response begins: it requires a static error reply and no frames`,
				);
			}
			if (
				step.optional &&
				(step.until !== undefined ||
					step.maxRequests !== undefined ||
					step.gate !== undefined ||
					step.ignoresAbort ||
					step.ignoresLifetimeAbort ||
					step.frames?.some((frame) => frame.gate !== undefined))
			) {
				throw new Error(
					`Optional step ${step.name} is answered at once by the one request that consumes it: no until, maxRequests, gate or abort override`,
				);
			}
		}
		const script = this.scripts.get(trackId);
		if (script && (script.modelId !== modelId || script.matches !== matches))
			throw new Error(`Track ${trackId} identity changed`);
		const optionalTail = script?.steps.at(-1);
		if (optionalTail?.optional && steps.length > 0) {
			throw new Error(
				`Track ${trackId} ends in optional step ${optionalTail.name}: a request consumes it or retireOptional retires it before anything is enqueued behind it`,
			);
		}
		const misplaced = steps.slice(0, -1).find((step) => step.optional);
		if (misplaced) throw new Error(`Optional step ${misplaced.name} must be the last step of track ${trackId}`);
		const track = script ?? { modelId, matches, steps: [] };
		track.steps.push(...steps);
		this.scripts.set(trackId, track);
	}

	/** Scenario phase boundary by track identity (the model id for default tracks), not physical settlement; an optional tail counts. */
	getPendingStepNames(trackId: string): readonly string[] {
		return (this.scripts.get(trackId)?.steps ?? []).map((step) => step.name);
	}

	/**
	 * Retire the optional step still at the tail of `trackId`, unconsumed, once every actor that could send its request has
	 * stopped and every producer has joined (`waitForProducers`). Returns the names retired: empty when a request consumed it.
	 * Required steps are never retired.
	 */
	retireOptional(trackId: string): readonly string[] {
		if (this.active.size || this.producers.size)
			throw new Error("An optional step retires only after every producer has joined");
		const steps = this.scripts.get(trackId)?.steps;
		if (!steps?.at(-1)?.optional) return [];
		return [steps.pop()!.name];
	}

	register(): void {
		if (this.registered || this.disposed) throw new Error("Provider registration lifetime is invalid");
		const stream = (model: Model<typeof HARNESS_API>, context: Context, options?: StreamOptions) =>
			this.stream(model, context, options);
		registerApiProvider(
			{
				api: HARNESS_API,
				stream,
				streamSimple: (model, context, options?: SimpleStreamOptions) => stream(model, context, options),
			},
			this.sourceId,
		);
		this.registered = true;
	}

	/**
	 * Resolves when the step `key` (`<track>:<step name>`) is reached at or after `mark`, an index into `reached`. Event-driven: a
	 * leg that asserts a request was made waits on the request itself, never on a neighbouring state. The caller bounds the wait.
	 */
	whenReached(key: string, mark = 0): Promise<void> {
		if (this.reached.indexOf(key, mark) !== -1) return Promise.resolve();
		return new Promise((resolve) => {
			this.reachedWaiters.add({ key, mark, resolve });
		});
	}

	private wakeReachedWaiters(): void {
		for (const waiter of [...this.reachedWaiters]) {
			if (this.reached.indexOf(waiter.key, waiter.mark) === -1) continue;
			this.reachedWaiters.delete(waiter);
			waiter.resolve();
		}
	}
	assertDrained(): void {
		const remaining = [...this.scripts].flatMap(([trackId, track]) =>
			track.steps.filter((step) => !step.optional).map((step) => `${trackId}:${step.name}`),
		);
		if (remaining.length || this.active.size || this.producers.size || this.failures.length) {
			throw new Error(
				`Script not settled: pending=${remaining.join(",")}; active=${this.active.size}; producers=${this.producers.size}; failures=${this.failures.join(";")}`,
			);
		}
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.cancelPending();
		const failures: unknown[] = [];
		try {
			this.unregister();
		} catch (error) {
			failures.push(error);
		}
		failures.push(...(await this.joinProducerFailures()));
		if (failures.length) throw new AggregateError(failures, "Scripted provider producer cleanup failed");
	}

	/**
	 * Join transport work after its native owners stop, keeping registration and pending scripts for a fresh owner.
	 * This does not close admission or judge native outcomes; sticky script failures remain subject to assertDrained.
	 */
	async waitForProducers(): Promise<void> {
		const failures = await this.joinProducerFailures();
		if (failures.length) throw new AggregateError(failures, "Scripted provider producer join failed");
	}

	private async joinProducerFailures(): Promise<unknown[]> {
		const failures: unknown[] = [];
		while (this.producers.size > 0) {
			const settled = await Promise.allSettled([...this.producers]);
			failures.push(...settled.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])));
		}
		return failures;
	}

	/** Begin world-level transport cutoff without unregistering while production shutdown is still unwinding. */
	cancelPending(): void {
		this.lifetimeAbort.abort(new Error("Scripted provider disposed"));
		for (const controller of this.active) controller.abort(this.lifetimeAbort.signal.reason);
	}

	/** Synchronous rollback only before a partially constructed world has started any producer. */
	rollbackRegistration(): void {
		if (this.active.size || this.producers.size) throw new Error("Provider rollback requires no started producers");
		this.disposed = true;
		this.lifetimeAbort.abort(new Error("Scripted provider construction rolled back"));
		this.unregister();
	}

	private unregister(): void {
		if (this.registered) unregisterApiProviders(this.sourceId);
		this.registered = false;
	}

	private stream(
		model: Model<typeof HARNESS_API>,
		context: Context,
		options: StreamOptions | undefined,
	): AssistantMessageEventStream {
		if (this.disposed || this.lifetimeAbort.signal.aborted) {
			const detail = "Provider request after lifetime cutoff";
			this.failures.push(detail);
			throw new Error(detail);
		}
		const stream = new AssistantMessageEventStream();
		const request: ScriptedRequest = {
			sequence: this.requests.length + 1,
			model: structuredClone(model),
			context: structuredClone(context),
			options,
		};
		this.requests.push(request);
		const controller = new AbortController();
		this.active.add(controller);
		const forwardAbort = () => controller.abort(options?.signal?.reason);
		options?.signal?.addEventListener("abort", forwardAbort, { once: true });
		if (options?.signal?.aborted || this.disposed || this.lifetimeAbort.signal.aborted) forwardAbort();
		const producer = Promise.resolve()
			.then(() => this.produce(stream, request, controller.signal))
			.finally(() => {
				this.active.delete(controller);
				this.producers.delete(producer);
				options?.signal?.removeEventListener("abort", forwardAbort);
			});
		this.producers.add(producer);
		void producer.catch((error: unknown) => {
			this.failures.push(error instanceof Error ? error.message : String(error));
		});
		return stream;
	}

	private matchingTracks(request: ScriptedRequest): [string, ScriptTrack][] {
		let lastMessage: string | undefined;
		return [...this.scripts].filter(([, track]) => {
			if (track.modelId !== request.model.id || !track.steps.length) return false;
			if (!track.matches) return true;
			if (typeof track.matches === "function") {
				// A custom matcher can change the request in place between groups of literal matches.
				lastMessage = undefined;
				return track.matches(request);
			}
			lastMessage ??= JSON.stringify(request.context.messages.at(-1));
			return lastMessage.includes(track.matches.lastMessageIncludes);
		});
	}

	private async produce(
		stream: AssistantMessageEventStream,
		request: ScriptedRequest,
		signal: AbortSignal,
	): Promise<void> {
		this.lastTimestamp = Math.max(Date.now(), this.lastTimestamp + 1);
		const message: AssistantMessage = {
			role: "assistant",
			api: request.model.api,
			provider: request.model.provider,
			model: request.model.id,
			content: [],
			usage: { ...createEmptyUsage(), input: 16, output: 8, totalTokens: 24 },
			stopReason: "stop",
			timestamp: this.lastTimestamp,
		};
		let step: ScriptStep | undefined;
		let cancellation = signal;
		// The response begins once the step is known, before anything is awaited, unless the step's transport failed before it.
		let started = false;
		const begin = (): void => {
			if (started || step?.beforeStart) return;
			started = true;
			stream.push({ type: "start", partial: structuredClone(message) });
		};
		try {
			const matches = this.matchingTracks(request);
			if (matches.length !== 1) {
				const last = request.context.messages.at(-1);
				const tools = request.context.tools?.map((tool) => tool.name).slice(0, 5);
				const recent = this.reached.slice(-4);
				throw new Error(
					`Provider request ${request.sequence} matches ${matches.length} script tracks for ${request.model.id}; last role=${last?.role}, message count=${request.context.messages.length}, tools=${JSON.stringify(tools)}, prior steps=${JSON.stringify(recent)}`,
				);
			}
			const [trackId, track] = matches[0]!;
			const steps = track.steps;
			step = steps?.[0];
			begin();
			if (step?.ignoresAbort) cancellation = this.lifetimeAbort.signal;
			if (step?.ignoresLifetimeAbort) cancellation = new AbortController().signal;
			if (cancellation.aborted) throw cancellation.reason;
			if (!step) throw new Error(`Unexpected provider request ${request.sequence} for ${request.model.id}`);
			const count = (this.stepRequests.get(step) ?? 0) + 1;
			if (count > (step.maxRequests ?? 32)) throw new Error(`Step ${step.name} exceeded its request bound`);
			this.stepRequests.set(step, count);
			step.check?.(request);
			if (!step.until || step.until(request)) {
				steps!.shift();
				this.stepRequests.delete(step);
			}
			this.reached.push(`${trackId}:${step.name}`);
			this.wakeReachedWaiters();
			if (cancellation.aborted) throw cancellation.reason;
			if (step.gate) {
				let onAbort!: () => void;
				const abort = new Promise<never>((_resolve, reject) => {
					onAbort = () => reject(cancellation.reason);
					cancellation.addEventListener("abort", onAbort, { once: true });
				});
				try {
					await Promise.race([step.gate, abort]);
				} finally {
					cancellation.removeEventListener("abort", onAbort);
				}
			}
			if (cancellation.aborted) throw cancellation.reason;
			const reply = typeof step.reply === "function" ? step.reply(request) : step.reply;
			if (cancellation.aborted) throw cancellation.reason;
			if (reply.usage) message.usage = structuredClone(reply.usage);
			for (const frame of step.frames ?? []) {
				if (cancellation.aborted) throw cancellation.reason;
				frame.check?.(request);
				if (frame.gate) {
					if (cancellation.aborted) throw cancellation.reason;
					let stop!: () => void;
					try {
						await Promise.race([
							frame.gate,
							new Promise<never>((_resolve, reject) => {
								stop = () => reject(cancellation.reason);
								cancellation.addEventListener("abort", stop, { once: true });
							}),
						]);
					} finally {
						cancellation.removeEventListener("abort", stop);
					}
				}
				if (cancellation.aborted) throw cancellation.reason;
				message.content = structuredClone(frame.partialContent);
				stream.push(structuredClone({ ...frame.event, partial: message }));
			}
			message.content = structuredClone(reply.content);
			message.stopReason =
				reply.stopReason ?? (message.content.some((item) => item.type === "toolCall") ? "toolUse" : "stop");
			message.errorMessage = reply.errorMessage;
			for (const [contentIndex, block] of (step.frames === undefined ? message.content : []).entries()) {
				if (block.type === "text") {
					stream.push({ type: "text_start", contentIndex, partial: message });
					stream.push({ type: "text_delta", contentIndex, delta: block.text, partial: message });
					stream.push({ type: "text_end", contentIndex, content: block.text, partial: message });
				} else if (block.type === "toolCall") {
					stream.push({ type: "toolcall_start", contentIndex, partial: message });
					stream.push({
						type: "toolcall_delta",
						contentIndex,
						delta: JSON.stringify(block.arguments),
						partial: message,
					});
					stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: message });
				}
			}
			if (message.stopReason === "error" || message.stopReason === "aborted") {
				stream.push({ type: "error", reason: message.stopReason, error: message });
			} else {
				stream.push({ type: "done", reason: message.stopReason, message });
			}
		} catch (error) {
			// A failure before the step was known still follows the `start` event it failed after.
			begin();
			const cancelled = cancellation.aborted && error === cancellation.reason;
			message.stopReason = cancelled ? "aborted" : "error";
			message.errorMessage = error instanceof Error ? error.message : String(error);
			if (!cancelled) this.failures.push(message.errorMessage);
			stream.push({ type: "error", reason: message.stopReason, error: message });
		} finally {
			stream.end(message);
			this.terminals.push({
				sequence: request.sequence,
				modelId: request.model.id,
				stopReason: message.stopReason,
				requestAborted: signal.aborted,
				ignoredRequestAbort: step?.ignoresAbort === true,
			});
			step?.onTerminal?.(request, structuredClone(message));
		}
	}
}
