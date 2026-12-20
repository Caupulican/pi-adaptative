/** Print matching models with the provider's plan and selection hints when available. */

import type { Api, Model } from "@caupulican/pi-ai";
import chalk from "chalk";
import { formatNoModelsAvailableMessage } from "../core/auth-guidance.ts";
import type { ModelCatalogOptions } from "../core/models/catalog-reference.ts";
import { catalogVisibilityLabel, createModelSearch } from "../presentation/model-catalog.ts";

/** The model registry members this module uses, declared by the module itself; the composition root passes the ModelRegistry. */
export interface ListModelsModelSource {
	getAvailable(options?: ModelCatalogOptions): Model<Api>[];
	getError(): string | undefined;
}

function formatTokenCount(count: number): string {
	if (count < 1000) return count.toString();
	const millions = count >= 1_000_000;
	const scaled = count / (millions ? 1_000_000 : 1000);
	return `${Number.isInteger(scaled) ? scaled : scaled.toFixed(1)}${millions ? "M" : "K"}`;
}

export async function listModels(modelRegistry: ListModelsModelSource, searchPattern?: string): Promise<void> {
	const loadError = modelRegistry.getError();
	if (loadError) {
		console.error(chalk.yellow(`Warning: errors loading models.json:\n${loadError}`));
	}

	const models = modelRegistry.getAvailable({ includeHidden: true });

	if (models.length === 0) {
		console.log(formatNoModelsAvailableMessage());
		return;
	}

	const filteredModels = createModelSearch()(models, searchPattern);

	if (filteredModels.length === 0) {
		console.log(`No models matching "${searchPattern}"`);
		return;
	}

	const showPlan = filteredModels.some((model) => model.catalogMinimumPlan);
	const showStatus = filteredModels.some((model) => model.catalogHidden);
	const headers = ["provider", "model", "context", "max-out", "thinking", "images", "text-tools"];
	if (showPlan) headers.push("catalog-plan");
	if (showStatus) headers.push("catalog-status");
	const rows = [headers];
	const widths = headers.map((label) => label.length);
	for (const model of filteredModels) {
		const row = [
			model.provider,
			model.id,
			formatTokenCount(model.contextWindow),
			formatTokenCount(model.maxTokens),
			model.reasoning ? "yes" : "no",
			model.input.includes("image") ? "yes" : "no",
			model.textToolCallProtocol ? "yes" : "no",
		];
		if (showPlan) row.push(model.catalogMinimumPlan ?? "-");
		if (showStatus) row.push(catalogVisibilityLabel(model) || "-");
		for (let index = 0; index < row.length; index++) widths[index] = Math.max(widths[index], row[index].length);
		rows.push(row);
	}
	for (const row of rows)
		console.log(
			row
				.map((cell, index) => cell.padEnd(widths[index]))
				.join("  ")
				.trimEnd(),
		);
}
