/**
 * Pure Layer 0 cache-lane identity helper: two models share a provider cache lane when they are
 * the same deployment behind the same API and endpoint.
 */

import type { Api, Model } from "@caupulican/pi-ai";
import { modelsAreEqual } from "@caupulican/pi-ai/models";

export type CacheLaneModel = Pick<Model<Api>, "provider" | "id" | "api" | "baseUrl">;

/** Two models share a provider cache lane: the same deployment behind the same API and endpoint. */
export function sameCacheLane(a: CacheLaneModel, b: CacheLaneModel): boolean {
	return modelsAreEqual(a, b) && a.api === b.api && a.baseUrl === b.baseUrl;
}
