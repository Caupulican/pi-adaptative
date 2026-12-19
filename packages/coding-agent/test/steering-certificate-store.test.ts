import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { MAX_EPHEMERAL_CERTIFICATES, SteeringCertificateStore } from "../src/core/steering/certificate-store.ts";
import { certificate } from "./fixtures/steering-certificate.ts";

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

it("keeps ephemeral supervision certificates in a bounded memory ring and strips legacy ones on durable write", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-certificate-ephemeral-"));
	try {
		const path = join(dir, "certificates.json");
		const store = new SteeringCertificateStore(path, { readOnly: false });
		const sup = (id: string) => ({ ...certificate(id), checkpoint_id: "JEV-WORKER-SUPERVISION" });
		await store.persist(sup("s0"));
		expect(existsSync(path)).toBe(false);
		expect(store.get("s0")?.certificate_id).toBe("s0");
		expect(store.listForObjective("fixture").map((c) => c.certificate_id)).toEqual(["s0"]);
		for (let i = 1; i <= MAX_EPHEMERAL_CERTIFICATES; i++) await store.persist(sup(`s${i}`));
		expect(store.get("s0")).toBeUndefined();
		expect(store.get(`s${MAX_EPHEMERAL_CERTIFICATES}`)?.certificate_id).toBe(`s${MAX_EPHEMERAL_CERTIFICATES}`);

		writeFileSync(path, JSON.stringify([sup("legacy"), certificate("durable-old")]));
		const reopened = new SteeringCertificateStore(path, { readOnly: false });
		await reopened.persist(certificate("durable-new"));
		const written = JSON.parse(readFileSync(path, "utf8")) as Array<{ certificate_id: string }>;
		expect(written.map((c) => c.certificate_id)).toEqual(["durable-old", "durable-new"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
