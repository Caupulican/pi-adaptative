---
name: silent-failure-audit
description: "Audit error handling, swallowed failures, fallback defaults, and unmeasured telemetry so faults and blind spots stay visible."
triggers: ["silent failure audit", "swallowed errors", "empty catch blocks", "unmeasured telemetry", "auditoria de falhas silenciosas", "erros engolidos"]
---

# Silent Failure Audit

## How to use the skill

Use when reviewing code that catches errors, reads optional state, computes health or status reports, or aggregates results across async boundaries. Stay within the files and callers in scope. Keep fixes surgical and preserve documented outer contracts.

## North Star

No failure disappears silently, and no missing measurement masquerades as healthy state. Every degraded path leaves bounded evidence distinguishing expected absence, real fault, and unmeasured coverage.

## Core Sections

### Hunt swallowed errors

- Flag empty or comment-only `catch` blocks, ignored return values or exit codes, and unawaited or `.catch(() => undefined)` promise chains.
- Flag broad fallback defaults (`?? []`, `|| {}`, `return true`) that hide corrupt data, broken parsers, or failed writes instead of isolating the fault.
- Trace async, worker, timer, and cleanup boundaries to verify errors reach an owner rather than vanishing on teardown or cancellation.

### Separate unmeasured from healthy

- Treat missing telemetry writers, zero collected runs, disabled collectors, or skipped checks as `unmeasured`, never as passing or green.
- Surface denominators alongside rates (for example `0/0` is no signal, not `100%`).
- When a verification step was skipped or not authorized locally, report `NOT RUN` rather than `PASS`.

### Distinguish expected absence from real faults

- Handle narrow expected conditions explicitly, such as `ENOENT` when an optional first-run file does not yet exist.
- Treat `EACCES`, `EPERM`, `EISDIR`, corrupt JSON, truncation, short reads, and schema mismatches as real faults that must surface rather than collapsing into the empty default.
- Check error codes or structured types rather than substring-matching localized error messages.

### Preserve non-throwing outer contracts honestly

- When a caller requires a non-throwing boundary (for example best-effort scanning, UI refresh, or telemetry export), catch narrowly at that boundary.
- Emit one bounded diagnostic record (count, error code, sanitized path or id) instead of spamming logs or throwing through cleanup.
- Return explicit coverage metadata (`scanned`, `skipped`, `unreadable`, `unparsed`) so downstream callers know whether a clean result means complete coverage or partial visibility.

## Anti-Patterns

- Catching every error and returning an empty list so a corrupt store looks freshly initialized.
- Labeling a feature healthy because no errors were recorded when no runs occurred.
- Adding noisy retry loops or broad `try/catch` wrappers that hide the root defect behind a fallback.
- Claiming a catch fix is verified when no check ran (`NOT RUN` != `PASS`).

## Examples

Before/after optional state loading that preserves a non-throwing contract without hiding faults:

```ts
// Before: masks permission errors, truncation, and invalid JSON as "no entries"
function loadEntries(path: string): Entry[] {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as Entry[];
	} catch {
		return [];
	}
}

// After: separates first-run absence from real faults and reports coverage
function loadEntries(path: string): LoadResult<Entry[]> {
	try {
		const raw = readFileSync(path, "utf8");
		return { entries: parseEntries(raw), status: "ok", unreadable: 0, unparsed: 0 };
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") {
			return { entries: [], status: "absent", unreadable: 0, unparsed: 0 };
		}
		if (error instanceof SyntaxError) {
			return { entries: [], status: "unparsed", unreadable: 0, unparsed: 1 };
		}
		return { entries: [], status: "unreadable", errorCode: code ?? "UNKNOWN", unreadable: 1, unparsed: 0 };
	}
}
```

## Self-Check

- Does every `catch` block either rethrow, handle one narrow expected case, or emit bounded diagnostics with coverage counts?
- Are `absent`, `unmeasured`, `unreadable`, `unparsed`, and `ok` represented distinctly?
- Are async rejections, partial reads, and non-zero exit codes preserved across boundaries?
- Are unrun checks clearly marked `NOT RUN` with the remaining blind spot stated?

## Known Gaps

Static review catches missing branches and silent catches, not runtime fault frequency or platform-specific error codes. Without an authorized runtime reproduction, report fault-path behavior as inferred from source rather than measured.
