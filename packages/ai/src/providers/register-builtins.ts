import { clearApiProviders, registerBaseApiProvider } from "../api-registry.ts";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	Model,
	SimpleStreamOptions,
	StreamFunction,
	StreamOptions,
} from "../types.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { lazyModule } from "../utils/source-registry.ts";
import type { BedrockOptions } from "./amazon-bedrock.ts";
import { streamAntigravity, streamSimpleAntigravity } from "./google-antigravity.ts";
import { createAssistantMessage } from "./provider-runtime.ts";

export { streamAntigravity, streamSimpleAntigravity };

interface BedrockProviderModule {
	streamBedrock: (
		model: Model<"bedrock-converse-stream">,
		context: Context,
		options?: BedrockOptions,
	) => AsyncIterable<AssistantMessageEvent>;
	streamSimpleBedrock: (
		model: Model<"bedrock-converse-stream">,
		context: Context,
		options?: SimpleStreamOptions,
	) => AsyncIterable<AssistantMessageEvent>;
}

const importNodeOnlyProvider = (specifier: string): Promise<unknown> => {
	const runtimeSpecifier = import.meta.url.endsWith(".js") ? specifier.replace(/\.ts$/, ".js") : specifier;
	return import(runtimeSpecifier);
};

let bedrockProviderModule: Promise<BedrockProviderModule> | undefined;

export function setBedrockProviderModule({ streamBedrock, streamSimpleBedrock }: BedrockProviderModule): void {
	bedrockProviderModule = Promise.resolve({ streamBedrock, streamSimpleBedrock });
}

function loadBedrockProviderModule(): Promise<BedrockProviderModule> {
	bedrockProviderModule ??= importNodeOnlyProvider("./amazon-bedrock.ts") as Promise<BedrockProviderModule>;
	return bedrockProviderModule;
}

function createLazyStream<TApi extends Api, TOptions extends StreamOptions, TModule>(
	loadModule: () => Promise<TModule>,
	selectStream: (
		module: TModule,
	) => (model: Model<TApi>, context: Context, options?: TOptions) => AsyncIterable<AssistantMessageEvent>,
): StreamFunction<TApi, TOptions> {
	return (model, context, options) => {
		const outer = new AssistantMessageEventStream();

		let partial: AssistantMessage | undefined;
		loadModule()
			.then(async (module) => {
				const inner = selectStream(module)(model, context, options);
				for await (const event of inner) {
					outer.push(event);
					if (event.type === "done" || event.type === "error") {
						outer.end();
						return;
					}
					partial = event.partial;
				}
				outer.end();
			})
			.catch((error) => {
				const message: AssistantMessage = {
					...(partial ?? createAssistantMessage(model)),
					stopReason: "error",
					errorMessage: error instanceof Error ? error.message : String(error),
				};
				outer.push({ type: "error", reason: "error", error: message });
				outer.end(message);
			});

		return outer;
	};
}

const loadAnthropic = lazyModule(() => import("./anthropic.ts"));
export const streamAnthropic = createLazyStream(loadAnthropic, (module) => module.streamAnthropic);
export const streamSimpleAnthropic = createLazyStream(loadAnthropic, (module) => module.streamSimpleAnthropic);

const loadAzureOpenAIResponses = lazyModule(() => import("./azure-openai-responses.ts"));
export const streamAzureOpenAIResponses = createLazyStream(
	loadAzureOpenAIResponses,
	(module) => module.streamAzureOpenAIResponses,
);
export const streamSimpleAzureOpenAIResponses = createLazyStream(
	loadAzureOpenAIResponses,
	(module) => module.streamSimpleAzureOpenAIResponses,
);

const loadCommandCode = lazyModule(() => import("./command-code.ts"));
export const streamCommandCode = createLazyStream(loadCommandCode, (module) => module.streamCommandCode);
export const streamSimpleCommandCode = createLazyStream(loadCommandCode, (module) => module.streamSimpleCommandCode);

const loadGoogle = lazyModule(() => import("./google.ts"));
export const streamGoogle = createLazyStream(loadGoogle, (module) => module.streamGoogle);
export const streamSimpleGoogle = createLazyStream(loadGoogle, (module) => module.streamSimpleGoogle);

const loadGoogleVertex = lazyModule(() => import("./google-vertex.ts"));
export const streamGoogleVertex = createLazyStream(loadGoogleVertex, (module) => module.streamGoogleVertex);
export const streamSimpleGoogleVertex = createLazyStream(loadGoogleVertex, (module) => module.streamSimpleGoogleVertex);

const loadMistral = lazyModule(() => import("./mistral.ts"));
export const streamMistral = createLazyStream(loadMistral, (module) => module.streamMistral);
export const streamSimpleMistral = createLazyStream(loadMistral, (module) => module.streamSimpleMistral);

const loadOpenAICodexResponses = lazyModule(() => import("./openai-codex-responses.ts"));
export const streamOpenAICodexResponses = createLazyStream(
	loadOpenAICodexResponses,
	(module) => module.streamOpenAICodexResponses,
);
export const streamSimpleOpenAICodexResponses = createLazyStream(
	loadOpenAICodexResponses,
	(module) => module.streamSimpleOpenAICodexResponses,
);

const loadOpenAICompletions = lazyModule(() => import("./openai-completions.ts"));
export const streamOpenAICompletions = createLazyStream(
	loadOpenAICompletions,
	(module) => module.streamOpenAICompletions,
);
export const streamSimpleOpenAICompletions = createLazyStream(
	loadOpenAICompletions,
	(module) => module.streamSimpleOpenAICompletions,
);

const loadOpenAIResponses = lazyModule(() => import("./openai-responses.ts"));
export const streamOpenAIResponses = createLazyStream(loadOpenAIResponses, (module) => module.streamOpenAIResponses);
export const streamSimpleOpenAIResponses = createLazyStream(
	loadOpenAIResponses,
	(module) => module.streamSimpleOpenAIResponses,
);

const streamBedrockLazy = createLazyStream(loadBedrockProviderModule, (module) => module.streamBedrock);
const streamSimpleBedrockLazy = createLazyStream(loadBedrockProviderModule, (module) => module.streamSimpleBedrock);

export function registerBuiltInApiProviders(): void {
	registerBaseApiProvider({
		api: "google-antigravity",
		stream: streamAntigravity,
		streamSimple: streamSimpleAntigravity,
	});
	registerBaseApiProvider({
		api: "anthropic-messages",
		stream: streamAnthropic,
		streamSimple: streamSimpleAnthropic,
	});

	registerBaseApiProvider({
		api: "openai-completions",
		stream: streamOpenAICompletions,
		streamSimple: streamSimpleOpenAICompletions,
	});

	registerBaseApiProvider({
		api: "mistral-conversations",
		stream: streamMistral,
		streamSimple: streamSimpleMistral,
	});

	registerBaseApiProvider({
		api: "openai-responses",
		stream: streamOpenAIResponses,
		streamSimple: streamSimpleOpenAIResponses,
	});

	registerBaseApiProvider({
		api: "azure-openai-responses",
		stream: streamAzureOpenAIResponses,
		streamSimple: streamSimpleAzureOpenAIResponses,
	});

	registerBaseApiProvider({
		api: "openai-codex-responses",
		stream: streamOpenAICodexResponses,
		streamSimple: streamSimpleOpenAICodexResponses,
	});

	registerBaseApiProvider({
		api: "google-generative-ai",
		stream: streamGoogle,
		streamSimple: streamSimpleGoogle,
	});

	registerBaseApiProvider({
		api: "google-vertex",
		stream: streamGoogleVertex,
		streamSimple: streamSimpleGoogleVertex,
	});

	registerBaseApiProvider({
		api: "bedrock-converse-stream",
		stream: streamBedrockLazy,
		streamSimple: streamSimpleBedrockLazy,
	});

	registerBaseApiProvider({
		api: "command-code-generate",
		stream: streamCommandCode,
		streamSimple: streamSimpleCommandCode,
	});
}

export function resetApiProviders(): void {
	clearApiProviders();
	registerBuiltInApiProviders();
}
