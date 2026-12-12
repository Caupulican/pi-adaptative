import type { Api, SimpleStreamOptions, StreamFunction, StreamOptions } from "./types.ts";
import { guardProviderApi, SourceRegistry } from "./utils/source-registry.ts";

export type ApiStreamFunction = StreamFunction;
export type ApiStreamSimpleFunction = StreamFunction<Api, SimpleStreamOptions>;

export interface ApiProvider<TApi extends Api = Api, TOptions extends StreamOptions = StreamOptions> {
	api: TApi;
	stream: StreamFunction<TApi, TOptions>;
	streamSimple: StreamFunction<TApi, SimpleStreamOptions>;
}

const apiProviderRegistry = new SourceRegistry<ApiProvider>();

function wrapProvider<TApi extends Api, TOptions extends StreamOptions>(
	provider: ApiProvider<TApi, TOptions>,
): ApiProvider {
	return {
		api: provider.api,
		stream: guardProviderApi(provider.api, provider.stream) as ApiStreamFunction,
		streamSimple: guardProviderApi(provider.api, provider.streamSimple) as ApiStreamSimpleFunction,
	};
}

export function registerApiProvider<TApi extends Api, TOptions extends StreamOptions>(
	provider: ApiProvider<TApi, TOptions>,
	sourceId?: string,
): void {
	apiProviderRegistry.set(provider.api, wrapProvider(provider), sourceId);
}

/** Register the fallback provider below anonymous and named overrides. */
export function registerBaseApiProvider<TApi extends Api, TOptions extends StreamOptions>(
	provider: ApiProvider<TApi, TOptions>,
): void {
	apiProviderRegistry.setBase(provider.api, wrapProvider(provider));
}

export function getApiProvider(api: Api): ApiProvider | undefined {
	return apiProviderRegistry.get(api);
}

export function getApiProviders(): ApiProvider[] {
	return apiProviderRegistry.values();
}

export function unregisterApiProviders(sourceId: string): void {
	apiProviderRegistry.removeSource(sourceId);
}

export function clearApiProviders(): void {
	apiProviderRegistry.clear();
}
