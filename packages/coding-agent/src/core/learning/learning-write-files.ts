/** The journal and completed receipts have separate locks and retention, and share one audit file identity. */
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { stateFile } from "../storage/agent-paths.ts";
import { withFileLockSync } from "../util/atomic-file.ts";
import { isLearningWriteId } from "./learning-audit.ts";

export class LearningWriteFiles {
	private readonly path: string;
	private directory?: string;

	constructor(agentDir: string, store: "write-journal" | "receipts") {
		this.path = stateFile(agentDir, "learning", store);
	}

	root(): string {
		if (!this.directory) {
			mkdirSync(this.path, { recursive: true });
			this.directory = realpathSync(this.path);
		}
		return this.directory;
	}

	file(id: string): string {
		if (!isLearningWriteId(id)) throw new Error("Invalid learning write identity");
		return join(this.root(), `${id}.json`);
	}

	locked<T>(operation: () => T): T {
		return withFileLockSync(this.root(), operation, { retries: 0, realpath: true });
	}
}
