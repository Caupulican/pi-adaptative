import { extname } from "node:path";
import "./worktree-module-resolution.mjs";
const { parse } = await import("@babel/parser");

export function isScriptSource(file) {
	return /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(file);
}

export function parseSource(file, source) {
	const extension = extname(file).toLowerCase();
	const plugins = [];
	if ([".ts", ".tsx", ".mts", ".cts"].includes(extension))
		plugins.push(["typescript", { dts: /\.d\.[cm]?ts$/.test(file) }]);
	if (/\.[jt]sx$/.test(extension)) plugins.push("jsx");
	return parse(source, {
		sourceFilename: file,
		sourceType: "unambiguous",
		attachComment: false,
		plugins,
	});
}
