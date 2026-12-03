/** Copy the package's public docs into a standalone release using its npm exclusions. */
import { cpSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join, matchesGlob, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../packages/coding-agent/", import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const exclusions = manifest.files.filter((pattern) => pattern.startsWith("!docs/")).map((pattern) => pattern.slice(1));
const output = process.argv[2];
if (!output) throw new Error("Expected a release output directory");
const source = join(root, "docs");
const destination = join(realpathSync(output), "docs");
if (destination === realpathSync(source)) throw new Error("Release output must be separate from the source docs");

// Discard old release copies so a file excluded today cannot survive from a previous build.
rmSync(destination, { force: true, recursive: true });
cpSync(source, destination, {
	recursive: true,
	filter(path) {
		const name = relative(root, path).split(sep).join("/");
		return !exclusions.some(
			(pattern) => matchesGlob(name, pattern) || (pattern.endsWith("/**") && name === pattern.slice(0, -3)),
		);
	},
});
