/** Stage runtime assets for Node, the local Bun binary, or a standalone archive of an existing build. */
import { chmodSync, copyFileSync, cpSync, globSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import manifest from "../package.json" with { type: "json" };

const root = join(import.meta.dirname, "..");
const mode = process.argv[2];
const archive = mode === "--archive";
const binary = archive || mode === "--binary";
const source = join(root, archive ? "dist" : "src");
const output = archive ? process.argv[3] : join(root, "dist");
const tree = {
	recursive: true,
	verbatimSymlinks: true,
	filter: (path) => basename(path) !== "__pycache__" && !path.endsWith(".pyc"),
};
if (!output) throw new Error("Expected an archive output directory");

function copy(pattern, binaryDirectory, options = { dereference: true }) {
	const directory = binary ? binaryDirectory : dirname(pattern);
	const entries = globSync(pattern, { cwd: source });
	if (!entries.length) throw new Error(`Missing required asset: ${join(source, pattern)}`);
	for (const entry of entries) {
		cpSync(join(source, entry), join(output, directory, basename(entry)), options);
	}
}

if (mode === "--build") {
	for (const file of ["package.json", "README.md", "CHANGELOG.md"]) {
		rmSync(join(output, file), { force: true });
	}
	for (const entry of new Set(Object.values(manifest.bin))) {
		const file = join(root, entry);
		const permissions = statSync(file).mode;
		if ((permissions & 0o111) !== 0o111) chmodSync(file, permissions | 0o111);
	}
}

if (binary) {
	for (const file of ["package.json", "README.md", "CHANGELOG.md"]) {
		copyFileSync(join(root, file), join(output, file));
	}
	const wasm = "photon_rs_bg.wasm";
	copyFileSync(join(root, "../../node_modules/@silvia-odwyer/photon-node", wasm), join(output, wasm));
	cpSync(join(root, "examples"), join(output, "examples"), tree);
}

copy("presentation/theme/*.json", "theme");
copy(archive ? "modes/interactive/assets/*" : "modes/interactive/assets/*.png", "assets");
copy("core/skill-block.mjs", ".");
if (archive) {
	copy("core/export-html", ".", tree);
	copy("bundled-resources", ".", tree);
} else {
	for (const file of ["template.html", "template.css", "template.js", "session-tree-foundations.mjs"]) {
		copy(`core/export-html/${file}`, "export-html");
	}
	copy("core/export-html/vendor/*.js", "export-html/vendor");
	if (!binary) {
		copy("core/skill-block.d.mts");
		copy("core/export-html/session-tree-foundations.d.mts");
	}
	// The build cleans before tsc. Asset-only refreshes replace instructions without deleting compiled extensions.
	if (mode !== "--build") {
		for (const folder of ["skills", "prompts"]) {
			rmSync(join(output, "bundled-resources", folder), { recursive: true, force: true });
		}
	}
	copy("bundled-resources/*", "bundled-resources", tree);
}
