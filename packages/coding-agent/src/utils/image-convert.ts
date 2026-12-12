import { withOrientedImage } from "./exif-orientation.ts";
import { loadPhoton } from "./photon.ts";

/**
 * Convert image to PNG format for terminal display.
 * Kitty graphics protocol requires PNG format (f=100).
 */
export async function convertToPng(
	base64Data: string,
	mimeType: string,
): Promise<{ data: string; mimeType: string } | null> {
	if (mimeType === "image/png") return { data: base64Data, mimeType };
	const photon = await loadPhoton();
	if (!photon) return null;
	try {
		return withOrientedImage(photon, Buffer.from(base64Data, "base64"), (image) => ({
			data: Buffer.from(image.get_bytes()).toString("base64"),
			mimeType: "image/png",
		}));
	} catch {
		return null;
	}
}
