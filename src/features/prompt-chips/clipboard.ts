import { randomUUID } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getImageDimensions } from "@earendil-works/pi-tui";
import {
	normalizeClipboardImageBytes,
	sniffSupportedImageMimeType,
	SUPPORTED_DIRECT_IMAGE_MIMES,
	type ClipboardImagePayload,
} from "../../shared/host-os-adapters.ts";
import { decodeBracketedPasteControlSequences, type RegisterImageChipInput } from "./tokens.ts";

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]);

export function extensionForImageMime(mimeType: string): string {
	switch (mimeType.split(";")[0]?.trim().toLowerCase()) {
		case "image/jpeg":
			return "jpg";
		case "image/webp":
			return "webp";
		case "image/gif":
			return "gif";
		case "image/png":
		default:
			return "png";
	}
}

function unwrapCandidateToken(rawToken: string): string | undefined {
	let candidate = rawToken.trim();
	if (!candidate || candidate.length > 4096 || /\p{Cc}/u.test(candidate)) {
		return undefined;
	}
	if (candidate.startsWith("@") && candidate.length > 1) {
		candidate = candidate.slice(1).trim();
	}
	const isSingleQuoted = candidate.startsWith("'") && candidate.endsWith("'");
	const isDoubleQuoted = candidate.startsWith('"') && candidate.endsWith('"');
	if ((isSingleQuoted || isDoubleQuoted) && candidate.length >= 2) {
		return candidate.slice(1, -1);
	}
	if (process.platform !== "win32" && candidate.includes("\\")) {
		return candidate.replace(/\\([ ()[\]{}'"&;!#$`~])/g, "$1");
	}
	return candidate;
}

function expandCandidateSchemeOrHome(candidate: string): string | undefined {
	if (candidate.startsWith("file://")) {
		try {
			return fileURLToPath(candidate);
		} catch {
			return undefined;
		}
	}
	if (candidate === "~" || candidate.startsWith("~/")) {
		return join(homedir(), candidate.slice(1));
	}
	return candidate;
}

export function normalizeCandidateImagePath(rawToken: string, cwd: string): string | undefined {
	const unwrapped = unwrapCandidateToken(rawToken);
	if (!unwrapped) return undefined;
	const expanded = expandCandidateSchemeOrHome(unwrapped);
	if (!expanded) return undefined;
	if (!IMAGE_EXTENSIONS.has(extname(expanded).toLowerCase())) {
		return undefined;
	}
	return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

function readBmpDimensions(bytes: Uint8Array): { widthPx: number; heightPx: number } | null {
	if (bytes.byteLength < 26 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) {
		return null;
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const dibHeaderSize = view.getUint32(14, true);
	if (dibHeaderSize === 12) {
		const widthPx = view.getUint16(18, true);
		const heightPx = view.getUint16(20, true);
		return widthPx > 0 && heightPx > 0 ? { widthPx, heightPx } : null;
	}
	if (dibHeaderSize >= 16) {
		const widthPx = Math.abs(view.getInt32(18, true));
		const heightPx = Math.abs(view.getInt32(22, true));
		return widthPx > 0 && heightPx > 0 ? { widthPx, heightPx } : null;
	}
	return null;
}

function resolveImageDimensions(
	bytes: Uint8Array,
	base64Data: string,
	mimeType: string,
): { widthPx: number; heightPx: number } | null {
	if (SUPPORTED_DIRECT_IMAGE_MIMES.has(mimeType)) {
		return getImageDimensions(base64Data, mimeType);
	}
	return mimeType === "image/bmp" ? readBmpDimensions(bytes) : null;
}

export function readImageFileAsBase64Sync(filePath: string): string | undefined {
	if (!filePath) return undefined;
	try {
		return readFileSync(filePath).toString("base64");
	} catch {
		return undefined;
	}
}

export function tryReadImageFileSync(
	rawPath: string,
	cwd: string,
): RegisterImageChipInput | undefined {
	const resolvedPath = normalizeCandidateImagePath(rawPath, cwd);
	if (!resolvedPath) return undefined;

	try {
		const stat = statSync(resolvedPath);
		if (!stat.isFile() || stat.size <= 0) return undefined;
		const bytes = readFileSync(resolvedPath);
		const mimeType = sniffSupportedImageMimeType(bytes);
		if (!mimeType) return undefined;
		const base64Data = bytes.toString("base64");
		const dims = resolveImageDimensions(bytes, base64Data, mimeType);
		return {
			filePath: resolvedPath,
			fileName: basename(resolvedPath),
			mimeType,
			byteLength: bytes.byteLength,
			base64Data,
			widthPx: dims?.widthPx,
			heightPx: dims?.heightPx,
		};
	} catch {
		return undefined;
	}
}

export function extractPastedImageFilesSync(
	rawPasteText: string,
	cwd: string,
): RegisterImageChipInput[] | undefined {
	const decoded = decodeBracketedPasteControlSequences(rawPasteText)
		.replace(/\r\n/g, "\n")
		.replace(/\r/g, "\n")
		.trim();
	if (!decoded) return undefined;

	const rawLines = decoded
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	if (rawLines.length === 0 || rawLines.length > 16) {
		return undefined;
	}

	const found: RegisterImageChipInput[] = [];
	for (const line of rawLines) {
		const img = tryReadImageFileSync(line, cwd);
		if (!img) return undefined;
		found.push(img);
	}
	return found.length > 0 ? found : undefined;
}

export async function materializeClipboardImagePayload(
	payload: ClipboardImagePayload,
): Promise<RegisterImageChipInput | null> {
	if (!payload.bytes || payload.bytes.length === 0) return null;

	const normalized = await normalizeClipboardImageBytes(
		payload.bytes,
		payload.mimeType,
		"image/png",
	);
	if (!normalized) return null;
	const { bytes, mimeType } = normalized;

	const ext = extensionForImageMime(mimeType);
	const fileName = payload.fileName || `pi-clipboard-${randomUUID()}.${ext}`;
	const filePath = payload.filePath || join(tmpdir(), fileName);
	if (!payload.filePath) {
		writeFileSync(filePath, bytes);
	}

	const base64Data = Buffer.from(bytes).toString("base64");
	const dims = getImageDimensions(base64Data, mimeType);

	return {
		filePath,
		fileName,
		mimeType,
		byteLength: bytes.byteLength,
		base64Data,
		widthPx: dims?.widthPx,
		heightPx: dims?.heightPx,
	};
}
