import { execFile } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	captureInstalledCliEnvironment,
	findInstalledCli,
	fingerprintInstalledCli,
} from "../src/utils/installed-cli.ts";

export async function syncReviewedClientIdentity({ command, label, versionPattern, reviewedInstallations, provider, config }) {
	const [executableArg, outputArg, ...extra] = process.argv.slice(2);
	if (extra.length)
		throw new Error(`Usage: node scripts/sync-${command}-identity.mjs [${command}-executable] [output-file]`);
	const context = captureInstalledCliEnvironment();
	const installation = await findInstalledCli(command, executableArg, undefined, context);
	if (!installation) throw new Error(`${label} executable was not found on PATH; pass its local path explicitly`);
	const sha256 = await fingerprintInstalledCli(installation);
	const reviewed = reviewedInstallations.find((entry) => entry.sha256 === sha256);
	if (!reviewed) {
		throw new Error(
			`Installed ${label} binary (${sha256}) has not been verified for OAuth compatibility; identity config was not changed`,
		);
	}
	const { stdout } = await promisify(execFile)(installation.path, ["--version"], {
		encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 1024, windowsHide: true,
	}).catch(() => {
		throw new Error("Installed CLI version query failed");
	});
	const version = versionPattern.exec(stdout.trim())?.[1];
	if (!version) throw new Error("Installed CLI returned an unsupported version format");
	const current = await findInstalledCli(command, executableArg, undefined, context);
	if (current?.fileIdentity !== installation.fileIdentity) {
		throw new Error(`${label} installation changed during inspection; identity config was not changed`);
	}
	if (version !== reviewed.version) {
		throw new Error(
			`Installed ${label} ${version} (${sha256}) has not been verified for OAuth compatibility; identity config was not changed`,
		);
	}
	writeClientIdentity(
		outputArg,
		new URL(`../src/providers/${provider}-client-config.generated.ts`, import.meta.url),
		`${provider.toUpperCase()}_CLIENT_CONFIG`,
		config(version),
		label,
	);
}

export function writeClientIdentity(outputArg, defaultOutput, constantName, config, label) {
	const output = outputArg ? resolve(outputArg) : fileURLToPath(defaultOutput);
	const fields = Object.entries(config).map(([key, value]) => `\t${key}: ${JSON.stringify(value)},`).join("\n");
	const content = `export const ${constantName} = {\n${fields}\n} as const;\n`;
	if (existsSync(output) && readFileSync(output, "utf8") === content) {
		console.log(`${label} identity config is current: ${config.version}`);
		return;
	}
	const temporary = `${output}.${process.pid}.tmp`;
	try {
		writeFileSync(temporary, content, { flag: "wx" });
		renameSync(temporary, output);
	} finally {
		if (existsSync(temporary)) rmSync(temporary);
	}
	console.log(`Wrote ${label} identity config for ${config.version}`);
}
