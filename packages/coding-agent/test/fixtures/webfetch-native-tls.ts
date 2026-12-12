import { randomBytes } from "node:crypto";
// @ts-expect-error The existing vendored certificate codec has no TypeScript declarations.
import forge from "node-forge";

export interface NativeTlsFixture {
	caCertificate: string;
	serverCertificate: string;
	serverKey: string;
	untrustedCertificate: string;
}

/** Fresh test-only identities, valid for one hour and never retained in source. */
export function createNativeTlsFixture(): NativeTlsFixture {
	const caKeys = forge.pki.rsa.generateKeyPair(2048);
	const serverKeys = forge.pki.rsa.generateKeyPair(2048);
	const now = Date.now();
	const createCertificate = (publicKey: unknown, commonName: string, isCa: boolean) => {
		const certificate = forge.pki.createCertificate();
		certificate.publicKey = publicKey;
		certificate.serialNumber = `01${randomBytes(16).toString("hex")}`;
		certificate.validity.notBefore = new Date(now - 60_000);
		certificate.validity.notAfter = new Date(now + 3_600_000);
		certificate.setSubject([{ name: "commonName", value: commonName }]);
		certificate.setExtensions([
			{ name: "basicConstraints", cA: isCa, critical: true },
			{ name: "keyUsage", keyCertSign: isCa, digitalSignature: !isCa, keyEncipherment: !isCa, critical: true },
			...(isCa
				? []
				: [
						{ name: "extKeyUsage", serverAuth: true },
						{ name: "subjectAltName", altNames: [{ type: 2, value: "pinning-test.invalid" }] },
					]),
		]);
		return certificate;
	};
	const ca = createCertificate(caKeys.publicKey, "Pi WebFetch isolated test CA", true);
	ca.setIssuer(ca.subject.attributes);
	ca.sign(caKeys.privateKey, forge.md.sha256.create());
	const server = createCertificate(serverKeys.publicKey, "pinning-test.invalid", false);
	server.setIssuer(ca.subject.attributes);
	server.sign(caKeys.privateKey, forge.md.sha256.create());
	// A self-signed leaf has the same hostname but no issuer in the child's trust store.
	const untrusted = createCertificate(serverKeys.publicKey, "pinning-test.invalid", false);
	untrusted.setIssuer(untrusted.subject.attributes);
	untrusted.sign(serverKeys.privateKey, forge.md.sha256.create());
	return {
		caCertificate: forge.pki.certificateToPem(ca),
		serverCertificate: forge.pki.certificateToPem(server),
		serverKey: forge.pki.privateKeyToPem(serverKeys.privateKey),
		untrustedCertificate: forge.pki.certificateToPem(untrusted),
	};
}
