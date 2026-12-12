import type { ImagesApi, ImagesFunction, ImagesOptions } from "./types.ts";
import { guardProviderApi } from "./utils/source-registry.ts";

export type ImagesApiFunction = ImagesFunction;

export interface ImagesApiProvider<TApi extends ImagesApi = ImagesApi, TOptions extends ImagesOptions = ImagesOptions> {
	api: TApi;
	generateImages: ImagesFunction<TApi, TOptions>;
}

const imagesApiProviderRegistry = new Map<string, ImagesApiProvider>();

export function registerImagesApiProvider<TApi extends ImagesApi, TOptions extends ImagesOptions>(
	provider: ImagesApiProvider<TApi, TOptions>,
	_sourceId?: string,
): void {
	imagesApiProviderRegistry.set(provider.api, {
		api: provider.api,
		generateImages: guardProviderApi(provider.api, provider.generateImages) as ImagesApiFunction,
	});
}

export function getImagesApiProvider(api: ImagesApi): ImagesApiProvider | undefined {
	return imagesApiProviderRegistry.get(api);
}
