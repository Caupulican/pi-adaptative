/** Static identity and section boundaries for both generated catalogs. Never execute catalog code. */
import { parse } from "@babel/parser";
import type { Node, ObjectExpression } from "@babel/types";

export type CatalogPairs = Map<string, Set<string>>;
export type CatalogPair = [provider: string, id: string];

interface CatalogSection {
	start: number;
	end: number;
	ids: Set<string>;
}

function objectLiteral(node: Node | null | undefined): ObjectExpression | undefined {
	while (node?.type === "TSSatisfiesExpression" || node?.type === "TSAsExpression") node = node.expression;
	return node?.type === "ObjectExpression" ? node : undefined;
}

function catalogSections(source: string): Map<string, CatalogSection> {
	const { program } = parse(source, { sourceType: "module", plugins: ["typescript"], attachComment: false });
	const result = new Map<string, CatalogSection>();
	for (const statement of program.body) {
		if (statement.type !== "ExportNamedDeclaration" || statement.declaration?.type !== "VariableDeclaration") continue;
		for (const { id, init } of statement.declaration.declarations) {
			if (id.type !== "Identifier" || (id.name !== "MODELS" && id.name !== "IMAGE_MODELS")) continue;
			const catalog = objectLiteral(init);
			if (!catalog || result.size) throw new Error("Invalid model catalog");
			for (const row of catalog.properties) {
				if (row.type !== "ObjectProperty" || row.computed || row.start == null || row.end == null) {
					throw new Error("Unrecognized catalog provider section");
				}
				const provider = row.key.type === "StringLiteral" ? row.key.value : row.key.type === "Identifier" ? row.key.name : "";
				const models = objectLiteral(row.value);
				if (!models) throw new Error("Unrecognized catalog provider section");
				if (!provider || /[\u0000-\u001f\u007f]/.test(provider)) throw new Error("Invalid catalog provider identity");
				if (result.has(provider)) throw new Error("Duplicate catalog provider: " + provider);
				const ids = new Set<string>();
				for (const model of models.properties) {
					if (model.type !== "ObjectProperty" || model.computed || model.key.type !== "StringLiteral" || !objectLiteral(model.value)) {
						throw new Error("Unrecognized model in catalog provider: " + provider);
					}
					const modelId = model.key.value;
					if (!modelId || /[\u0000-\u001f\u007f]/.test(modelId)) throw new Error("Invalid model id in catalog provider: " + provider);
					if (ids.has(modelId)) throw new Error("Duplicate catalog model: " + provider + "/" + modelId);
					ids.add(modelId);
				}
				if (ids.size === 0) throw new Error("Empty catalog provider: " + provider);
				result.set(provider, { start: row.start, end: row.end, ids });
			}
		}
	}
	if (!result.size) throw new Error("Invalid model catalog");
	return result;
}

export function catalogPairs(content: string): CatalogPairs {
	return new Map([...catalogSections(content)].map(([provider, section]) => [provider, section.ids]));
}

/** Splice one provider into its sorted position while preserving all unrelated bytes, including line endings. */
export function replaceModelCatalogProvider(current: string, generated: string, provider: string): string {
	const next = catalogSections(generated).get(provider);
	if (!next) throw new Error("Missing catalog provider: " + provider);
	const sections = catalogSections(current);
	const newline = current.includes("\r\n") ? "\r\n" : "\n";
	const replacement = generated.slice(next.start, next.end).replace(/\r?\n/g, newline);
	const prior = sections.get(provider);
	if (prior) return current.slice(0, prior.start) + replacement + current.slice(prior.end);
	for (const [name, section] of sections) {
		if (name > provider) return current.slice(0, section.start) + replacement + "," + newline + "\t" + current.slice(section.start);
	}
	const last = [...sections.values()].at(-1)!;
	return current.slice(0, last.end) + "," + newline + "\t" + replacement + current.slice(last.end);
}

export function catalogChanges(before: CatalogPairs, after: CatalogPairs): { removed: CatalogPair[]; added: CatalogPair[] } {
	const difference = (left: CatalogPairs, right: CatalogPairs): CatalogPair[] => [...left].flatMap(([provider, ids]) =>
		[...ids].filter((id) => !right.get(provider)?.has(id)).map((id): CatalogPair => [provider, id]));
	return { removed: difference(before, after), added: difference(after, before) };
}
