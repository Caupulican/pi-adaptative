/** Fit and compare side-question weights using saved probability fixtures. */
import { existsSync, readFileSync } from "node:fs";
import { openSqliteDatabase } from "../../src/core/context/sqlite-database.ts";
import { VerificationCalibrationStore } from "../../src/core/operator-projection/verification-calibration-store.ts";
import { refreshVerificationCalibration } from "../../src/core/system-one/verification-calibration-loop.ts";
import { calibrateVerificationSideQuestions } from "../../src/core/system-one/side-questions-calibration.ts";

if (import.meta.main) {
	try {
		const [file, ...extra] = process.argv.slice(2);
		const usage = "Usage: side-questions-calibration-cli.ts [local-corpus.json | --ledger sqlite-path [--promote]]";
		let result: unknown;
		if (file === "--ledger") {
			const [databasePath, promote, ...rest] = extra;
			if (!databasePath || databasePath.startsWith("-") || (promote && promote !== "--promote") || rest.length)
				throw new Error(usage);
			if (!existsSync(databasePath)) throw new Error("Decision ledger does not exist");
			using db = openSqliteDatabase({ databasePath, readOnly: !promote });
			result = refreshVerificationCalibration(new VerificationCalibrationStore(db), promote === "--promote");
		} else {
			if (file?.startsWith("-") || extra.length) throw new Error(usage);
			const corpus = JSON.parse(
				readFileSync(file ?? new URL("./corpus/verification-side-questions.json", import.meta.url), "utf8"),
			) as { rows?: unknown };
			result = calibrateVerificationSideQuestions(corpus.rows);
		}
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 2;
	}
}
