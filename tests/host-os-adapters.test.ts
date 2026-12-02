import { afterEach, describe, expect, it, vi } from "vitest";
import {
	copyToClipboard,
	defaultHostClipboardProvider,
	defaultHostExternalOpener,
	getHostClipboardProvider,
	getHostExternalOpener,
	normalizeClipboardImageBytes,
	registerHostTerminalBridge,
	resolveActiveClipboardProvider,
	resolveActiveExternalOpener,
	setHostClipboardProvider,
	setHostExternalOpener,
	sniffSupportedImageMimeType,
	SUPPORTED_DIRECT_IMAGE_MIMES,
	type HostClipboardProvider,
	type HostExternalOpener,
} from "../src/shared/host-os-adapters.ts";

describe("host-os-adapters (pure OS edge ports)", () => {
	afterEach(() => {
		setHostClipboardProvider(undefined);
		setHostExternalOpener(undefined);
		registerHostTerminalBridge(undefined);
	});

	it("sniffs supported image magic bytes and rejects unsupported headers", () => {
		const png = new Uint8Array([
			0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
		]);
		const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
		const jpegLs = new Uint8Array([0xff, 0xd8, 0xff, 0xf7, 0x00, 0x10]);
		const gif89a = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
		const gif87a = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x37, 0x61]);
		const webp = new Uint8Array([
			0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
		]);
		const bmp = new Uint8Array(26);
		bmp[0] = 0x42;
		bmp[1] = 0x4d;
		const plainText = new Uint8Array([0x68, 0x65, 0x6c, 0x6c, 0x6f]);

		expect(sniffSupportedImageMimeType(png)).toBe("image/png");
		expect(sniffSupportedImageMimeType(jpeg)).toBe("image/jpeg");
		expect(sniffSupportedImageMimeType(jpegLs)).toBeNull();
		expect(sniffSupportedImageMimeType(gif89a)).toBe("image/gif");
		expect(sniffSupportedImageMimeType(gif87a)).toBe("image/gif");
		expect(sniffSupportedImageMimeType(webp)).toBe("image/webp");
		expect(sniffSupportedImageMimeType(bmp)).toBe("image/bmp");
		expect(sniffSupportedImageMimeType(plainText)).toBeNull();
		expect(SUPPORTED_DIRECT_IMAGE_MIMES.has("image/png")).toBe(true);
		expect(SUPPORTED_DIRECT_IMAGE_MIMES.has("image/bmp")).toBe(false);
	});

	it("normalizes direct image bytes without conversion and rejects empty payloads", async () => {
		expect(await normalizeClipboardImageBytes(new Uint8Array(0))).toBeNull();

		const png = new Uint8Array([
			0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
		]);
		const normalized = await normalizeClipboardImageBytes(png, "application/octet-stream");
		expect(normalized).toEqual({ bytes: png, mimeType: "image/png" });

		const mimeFallbackBytes = new Uint8Array([1, 2, 3, 4]);
		const viaRawMime = await normalizeClipboardImageBytes(
			mimeFallbackBytes,
			"image/webp; charset=binary",
		);
		expect(viaRawMime).toEqual({ bytes: mimeFallbackBytes, mimeType: "image/webp" });
	});

	it("validates external URL schemes and empty paths before launching OS openers", async () => {
		expect(await defaultHostExternalOpener.openUrl("")).toEqual({ ok: false, error: "Empty URL" });
		expect(await defaultHostExternalOpener.openUrl("   ")).toEqual({
			ok: false,
			error: "Empty URL",
		});
		expect(await defaultHostExternalOpener.openUrl("not a url")).toEqual({
			ok: false,
			error: "Invalid URL",
		});
		const jsResult = await defaultHostExternalOpener.openUrl("javascript:alert(1)");
		expect(jsResult.ok).toBe(false);
		expect(jsResult.error).toContain("Unsupported URL scheme");

		const fileResult = await defaultHostExternalOpener.openUrl("file:///etc/passwd");
		expect(fileResult.ok).toBe(false);
		expect(fileResult.error).toContain("Unsupported URL scheme");

		expect(await defaultHostExternalOpener.openPath("   ")).toEqual({
			ok: false,
			error: "Empty file path",
		});
	});

	it("resolves clipboard and external opener ports in priority order: bridge > injected > default", () => {
		expect(getHostClipboardProvider()).toBeUndefined();
		expect(getHostExternalOpener()).toBeUndefined();
		expect(resolveActiveClipboardProvider()).toBe(defaultHostClipboardProvider);
		expect(resolveActiveExternalOpener()).toBe(defaultHostExternalOpener);

		const injectedClipboard: HostClipboardProvider = { readText: async () => "injected" };
		const injectedOpener: HostExternalOpener = {
			openUrl: async () => ({ ok: true }),
			openPath: async () => ({ ok: true }),
		};
		setHostClipboardProvider(injectedClipboard);
		setHostExternalOpener(injectedOpener);

		expect(getHostClipboardProvider()).toBe(injectedClipboard);
		expect(getHostExternalOpener()).toBe(injectedOpener);
		expect(resolveActiveClipboardProvider()).toBe(injectedClipboard);
		expect(resolveActiveExternalOpener()).toBe(injectedOpener);

		const bridgeClipboard: HostClipboardProvider = { readText: async () => "from-bridge" };
		const bridgeOpener: HostExternalOpener = {
			openUrl: async () => ({ ok: false, error: "bridge" }),
			openPath: async () => ({ ok: false, error: "bridge" }),
		};
		registerHostTerminalBridge({
			getClipboardProvider: () => bridgeClipboard,
			getExternalOpener: () => bridgeOpener,
		});

		expect(resolveActiveClipboardProvider()).toBe(bridgeClipboard);
		expect(resolveActiveExternalOpener()).toBe(bridgeOpener);
	});

	it("routes copyToClipboard through injected writeText first and falls back to HostTerminalBridge OSC 52", () => {
		const copied: string[] = [];
		const sequences: string[] = [];

		setHostClipboardProvider({
			writeText(text) {
				copied.push(text);
			},
		});
		registerHostTerminalBridge({
			writeTerminal(sequence) {
				sequences.push(sequence);
				return true;
			},
		});

		copyToClipboard("");
		expect(copied).toEqual([]);
		expect(sequences).toEqual([]);

		copyToClipboard("hello clipboard");
		expect(copied).toEqual(["hello clipboard"]);
		expect(sequences).toEqual([]);

		/* Without writeText on the provider, copyToClipboard sends OSC 52 through the registered terminal bridge. */
		const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
		try {
			setHostClipboardProvider({});
			copyToClipboard("osc52 payload");
			const expectedB64 = Buffer.from("osc52 payload", "utf8").toString("base64");
			expect(sequences).toEqual([`\x1b]52;c;${expectedB64}\x07`]);
		} finally {
			platformSpy.mockRestore();
		}
	});
});
