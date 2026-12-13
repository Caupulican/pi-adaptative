import { describe, expect, it, vi } from "vitest";
import { type BunEngineDatabase, wrapBunDatabase } from "../src/core/context/sqlite-database.ts";

function bunConnection() {
	return {
		inTransaction: false,
		exec: vi.fn<(sql: string) => void>(),
		prepare: vi.fn((_sql: string) => ({ get: vi.fn(), all: vi.fn(), run: vi.fn(), finalize: vi.fn() })),
		close: vi.fn<(strict?: boolean) => void>(),
	} satisfies BunEngineDatabase;
}

describe("Bun SQLite connection", () => {
	it("reuses a cached statement and returns fresh arrays containing only valid rows", () => {
		const engine = bunConnection();
		const db = wrapBunDatabase(engine);
		const statement = db.statement("SELECT value FROM fixture");
		expect(db.statement("SELECT value FROM fixture")).toBe(statement);
		expect(engine.prepare).toHaveBeenCalledExactlyOnceWith("SELECT value FROM fixture");

		const native = engine.prepare.mock.results[0]!.value;
		const row = { value: 1 };
		native.get.mockReturnValueOnce(row).mockReturnValueOnce(null).mockReturnValueOnce([]);
		expect(statement.get()).toBe(row);
		expect(statement.get()).toBeUndefined();
		expect(statement.get()).toBeUndefined();

		const malformed = [null, undefined, [], "not a row", 1, false, Symbol("row")];
		native.all.mockReturnValueOnce([row, ...malformed]);
		const firstRows = statement.all();
		expect(firstRows).toEqual([row]);
		native.all.mockReturnValueOnce([row]);
		const secondRows = statement.all();
		expect(secondRows).toEqual([row]);
		expect(secondRows).not.toBe(firstRows);
		native.all.mockReturnValueOnce({ value: 1 });
		expect(statement.all()).toEqual([]);
		db[Symbol.dispose]();
		expect(native.finalize).toHaveBeenCalledOnce();
	});

	it.each([undefined, 0, 123])("enables foreign keys and configures the timeout for %s", (busyTimeoutMs) => {
		const engine = bunConnection();
		const db = wrapBunDatabase(engine, busyTimeoutMs === undefined ? undefined : { busyTimeoutMs });
		expect(engine.exec).toHaveBeenCalledWith(
			`PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${busyTimeoutMs ?? 5000};`,
		);
		db[Symbol.dispose]();
	});

	it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1])("closes the handle for invalid timeout %s", (busyTimeoutMs) => {
		const engine = bunConnection();
		expect(() => wrapBunDatabase(engine, { busyTimeoutMs })).toThrow(RangeError);
		expect(engine.exec).not.toHaveBeenCalled();
		expect(engine.close).toHaveBeenCalledExactlyOnceWith(true);
	});

	it("retains both errors when configuration and strict close fail", () => {
		const engine = bunConnection();
		const error = new Error("PRAGMA failed");
		const cleanup = new Error("close failed");
		engine.exec.mockImplementation(() => {
			throw error;
		});
		engine.close.mockImplementation(() => {
			throw cleanup;
		});
		expect(() => wrapBunDatabase(engine)).toThrow(
			expect.objectContaining({ constructor: AggregateError, errors: [error, cleanup] }),
		);
		expect(engine.close).toHaveBeenCalledExactlyOnceWith(true);
	});

	it("retries only unfinished statement cleanup and strict close after disposal fails", () => {
		const engine = bunConnection();
		const db = wrapBunDatabase(engine);
		db.prepare("SELECT 1");
		db.prepare("SELECT 2");
		const [unfinished, finished] = engine.prepare.mock.results.map((result) => result.value);
		unfinished.finalize.mockImplementationOnce(() => {
			throw new Error("statement busy");
		});
		const busy = new Error("database busy");
		engine.close.mockImplementationOnce(() => {
			throw busy;
		});
		expect(() => db[Symbol.dispose]()).toThrow(busy);
		expect(finished.finalize).toHaveBeenCalledTimes(1);
		db[Symbol.dispose]();
		db[Symbol.dispose]();
		expect(unfinished.finalize).toHaveBeenCalledTimes(2);
		expect(finished.finalize).toHaveBeenCalledTimes(1);
		expect(engine.close.mock.calls).toEqual([[true], [true]]);
		expect(unfinished.finalize.mock.invocationCallOrder[1]).toBeLessThan(engine.close.mock.invocationCallOrder[1]);
	});

	it.each([false, true])("finalizes all statements before closing once, with finalize failure %s", (failFirst) => {
		const engine = bunConnection();
		const db = wrapBunDatabase(engine);
		db.statement("SELECT 1");
		db.statement("SELECT 1");
		db.prepare("SELECT 2");
		const [first, second] = engine.prepare.mock.results.map((result) => result.value);
		if (failFirst) {
			first.finalize.mockImplementation(() => {
				throw new Error("finalize failed");
			});
		}
		db[Symbol.dispose]();
		db[Symbol.dispose]();
		for (const statement of [first, second]) {
			expect(statement.finalize).toHaveBeenCalledTimes(1);
			expect(statement.finalize).toHaveBeenCalledBefore(engine.close);
		}
		expect(engine.close).toHaveBeenCalledExactlyOnceWith(true);
	});
});
