import { expect, it } from "vitest";
import { catalogChanges, catalogPairs, replaceModelCatalogProvider } from "../scripts/model-catalog-compatibility.ts";

const catalog = (sections: string) => `export const MODELS = {\n${sections}};\n`;
const section = (provider: string, ...ids: string[]) =>
	`\t${JSON.stringify(provider)}: {\n${ids.map((id) => `\t\t${JSON.stringify(id)}: {},\n`).join("")}\t},\n`;

it("detects removal from one provider even when another retains the same id", () => {
	const before = catalogPairs(catalog(section("a", "shared", "other") + section("b", "shared")));
	const after = catalogPairs(catalog(section("a", "other") + section("b", "shared")));
	expect(catalogChanges(before, after)).toEqual({ removed: [["a", "shared"]], added: [] });
});

it("accepts image catalog provider syntax and rejects truncated, empty or duplicate sections", () => {
	expect(
		catalogPairs(
			'export const IMAGE_MODELS = {\n\topenrouter: {\n\t\t"image": {},\n\t},\n} as const satisfies Record<string, Record<string, ImagesModel<ImagesApi>>>;\n',
		).get("openrouter"),
	).toEqual(new Set(["image"]));
	expect(() => catalogPairs(catalog(section("a")))).toThrow("Empty catalog provider");
	expect(() => catalogPairs(catalog(section("a", "x") + section("a", "y")))).toThrow("Duplicate catalog provider");
	expect(() => catalogPairs(catalog('\t"a": {\n\t\t"x": {},\n'))).toThrow();
	expect(() => catalogPairs(catalog("\tbroken: [],\n" + section("a", "x")))).toThrow("Unrecognized catalog provider");
	expect(() => catalogPairs(catalog('\t"a": {\n\t\tbad-model: {},\n\t},\n'))).toThrow("Unexpected token");
	expect(() => catalogPairs(catalog('\t"a": {\n\t\tbadModel: {},\n\t},\n'))).toThrow(
		"Unrecognized model in catalog provider: a",
	);
});

it("preserves provider and model identity where slash-joined labels collide and accepts CRLF", () => {
	const before = catalogPairs(catalog(section("a/b", "c") + section("a", "b/c")).replace(/\n/g, "\r\n"));
	const after = catalogPairs(catalog(section("a", "b/c")));
	expect(catalogChanges(before, after).removed).toEqual([["a/b", "c"]]);
});

it("rejects empty and multiline identity keys", () => {
	expect(() => catalogPairs(catalog(section("", "model")))).toThrow("Invalid catalog provider identity");
	expect(() => catalogPairs(catalog(section("provider", "line\nbreak")))).toThrow("Invalid model id");
});

it("replaces only the selected provider and preserves CRLF, including sorted insertions", () => {
	const a = section("a", "one");
	const b = section("b", "two");
	const c = section("c", "three");
	const crlf = (text: string) => text.replace(/\n/g, "\r\n");
	for (const input of [a + c, a + section("b", "old") + c]) {
		expect(replaceModelCatalogProvider(crlf(catalog(input)), catalog(b), "b")).toBe(crlf(catalog(a + b + c)));
	}
	expect(replaceModelCatalogProvider(catalog(a), catalog(b), "b")).toBe(catalog(a + b));
	expect(() => replaceModelCatalogProvider(catalog(a), catalog(b), "c")).toThrow("Missing catalog provider");
});
