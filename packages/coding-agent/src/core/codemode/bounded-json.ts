/** JSON serialization for VM scripts and tool replies, bounded while traversing and emitting the value. */

import { CodeModeLimitError } from "./limits.ts";
import { BoundedText } from "./native-bounds.ts";
import { scriptScalar } from "./tool-result-value.ts";

interface Options {
	maxBytes: number;
	maxNodes: number;
	preview?: boolean;
	space?: string | number;
	keys?: readonly string[];
	replace?: (holder: object, key: string, value: unknown) => unknown;
	trackWork?: (count: number) => void;
}

export function boundedJson(value: unknown, options: Options): string | undefined {
	const out = new BoundedText(options.maxBytes);
	const active = new Set<object>();
	const indent =
		typeof options.space === "number"
			? " ".repeat(Math.max(0, Math.min(10, options.space)))
			: (options.space?.slice(0, 10) ?? "");
	let visited = 0;
	const newline = (depth: number) => {
		if (indent) {
			out.append("\n");
			out.append(indent.repeat(depth));
		}
	};
	const quote = (str: string) => {
		out.append('"');
		for (let i = 0; i < str.length; ) {
			let end = Math.min(str.length, i + 512);
			if (end < str.length && str.charCodeAt(end - 1) >= 0xd800 && str.charCodeAt(end - 1) <= 0xdbff) end++;
			out.append(JSON.stringify(str.slice(i, end)).slice(1, -1));
			i = end;
		}
		out.append('"');
	};
	const visit = () => {
		if (++visited > options.maxNodes) throw new CodeModeLimitError("JSON traversal limit exceeded");
		options.trackWork?.(1);
	};
	const prepare = (holder: object, key: string, raw: unknown) => {
		visit();
		const converted = raw instanceof Date || raw instanceof URL ? raw.toJSON() : scriptScalar(raw);
		return options.replace ? options.replace(holder, key, converted) : converted;
	};
	const absent = (item: unknown) => item === undefined || typeof item === "function" || typeof item === "symbol";
	const write = (item: unknown, depth: number) => {
		if (typeof item === "string") {
			quote(item);
			return;
		}
		if (typeof item !== "object" || item === null) {
			out.append(JSON.stringify(item));
			return;
		}
		if (depth >= 128) throw new CodeModeLimitError("JSON nesting depth exceeded");
		if (active.has(item)) throw new TypeError("Circular structure in JSON value");
		active.add(item);
		const array = Array.isArray(item);
		out.append(array ? "[" : "{");
		let count = 0;
		const entry = (key: string, raw: unknown) => {
			const child = prepare(item, key, raw);
			if (!array && absent(child)) return;
			if (count++) out.append(",");
			newline(depth + 1);
			if (!array) {
				quote(key);
				out.append(indent ? ": " : ":");
			}
			write(absent(child) ? null : child, depth + 1);
		};
		if (array) {
			const length = item.length;
			for (let i = 0; i < length; i++) entry(String(i), item[i]);
		} else {
			for (const key of options.keys ?? Object.keys(item)) {
				if (Object.hasOwn(item, key)) entry(key, (item as Record<string, unknown>)[key]);
				else visit();
			}
		}
		if (count) newline(depth);
		out.append(array ? "]" : "}");
		active.delete(item);
	};
	const root = prepare({ "": value }, "", value);
	if (absent(root)) return undefined;
	try {
		write(root, 0);
		return out.finish();
	} catch (error) {
		if (options.preview && error instanceof CodeModeLimitError) return `${out.finish()}\n[JSON preview truncated]`;
		throw error;
	}
}
