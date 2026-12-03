import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { SteeringCertificateStore } from "../src/core/steering/certificate-store.ts";
import type { SteeringCertificate } from "../src/core/steering/types.ts";

function certificate(id: string): SteeringCertificate {
	const reference = { id: "fixture", version: "1", digest: "fixture" };
	return {
		schema_version: "1.0",
		certificate_id: id,
		objective_id: "fixture",
		checkpoint_id: "fixture",
		state_digest: "fixture",
		evidence_revision: 1,
		policy: reference,
		question_pack: reference,
		engine: { provider: "fixture", model: "fixture" },
		answers: {},
		directive: "continue",
		created_at: new Date(0).toISOString(),
	};
}

it("loads on demand and merges queued certificates before publishing their persisted completion", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-certificate-cache-"));
	try {
		const path = join(dir, "certificates.json");
		writeFileSync(path, "truncated");
		const first = new SteeringCertificateStore(path, { readOnly: false });
		writeFileSync(path, "[]");
		const sibling = new SteeringCertificateStore(path, { readOnly: false });
		expect(first.get("one")).toBeUndefined();
		const one = first.persist(certificate("one"));
		const two = first.persist(certificate("two"));
		expect(first.get("one")).toBeUndefined();
		await first.flush();
		await Promise.all([one, two]);

		const three = sibling.persist(certificate("three"));
		await sibling.dispose();
		await three;
		const reopened = new SteeringCertificateStore(path);
		expect(reopened.listForObjective("fixture").map((record) => record.certificate_id)).toEqual([
			"one",
			"two",
			"three",
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("does not replay a failed certificate batch through a later empty flush", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-certificate-failed-batch-"));
	try {
		const fileParent = join(dir, "file-parent");
		writeFileSync(fileParent, "");
		const store = new SteeringCertificateStore(join(fileParent, "certificates.json"), { readOnly: false });
		const persisted = expect(store.persist(certificate("failed"))).rejects.toThrow("Failed atomic persistence");
		await expect(store.flush()).rejects.toThrow("Failed atomic persistence");
		await persisted;
		await expect(store.flush()).resolves.toBeUndefined();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
