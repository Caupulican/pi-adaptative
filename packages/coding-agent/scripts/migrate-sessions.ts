/** The legacy shell command's reporting, over the startup migration's session owner. */
import { existsSync, readdirSync } from "node:fs";
import { migrateRootSession } from "../src/migrations.ts";

const [agentDir, ...args] = process.argv.slice(2);
if (!agentDir || args.length > 1 || (args.length === 1 && args[0] !== "--dry-run"))
	throw new Error("Usage: migrate-sessions.sh [--dry-run]");
const dryRun = args.length === 1;
if (dryRun) console.log("Dry run mode - no files will be moved\n");
const files = (existsSync(agentDir) ? readdirSync(agentDir) : []).filter(
	(name) => !name.startsWith(".") && name.endsWith(".jsonl"),
);
if (files.length === 0) console.log(`No session files found in ${agentDir}`);
else {
	console.log(`Found ${files.length} session file(s) to migrate\n`);
	let migrated = 0;
	for (const name of files) {
		try {
			const result = migrateRootSession(agentDir, name, dryRun);
			if ("skipped" in result) console.log(`SKIP: ${name} - ${result.skipped}`);
			else {
				console.log(`MIGRATE: ${name}\n    cwd: ${result.cwd}\n    to:  ${result.targetDir}/\n`);
				migrated++;
			}
		} catch {
			console.log(`SKIP: ${name} - cannot migrate file`);
		}
	}
	console.log(`---\nMigrated: ${migrated}\nSkipped:  ${files.length - migrated}`);
	if (dryRun && migrated > 0) console.log("\nRun without --dry-run to perform the migration");
}
