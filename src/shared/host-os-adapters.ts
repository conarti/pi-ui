import { execFile, spawn } from "node:child_process";
import { convertToPng } from "@earendil-works/pi-coding-agent";
import { getNativeClipboard } from "@earendil-works/pi-tui";
import { getGlobalSlot } from "./global-slot.ts";
import { buildEditorOpenCommand, isGuiEditorCommand } from "./link-targets.ts";

export interface ClipboardImagePayload {
	readonly bytes: Uint8Array;
	readonly mimeType: string;
	readonly fileName?: string;
	readonly filePath?: string;
}

export interface HostClipboardProvider {
	readFilePaths?(): Promise<readonly string[] | null | undefined>;
	readImage?(): Promise<ClipboardImagePayload | null | undefined>;
	readText?(): Promise<string | null | undefined>;
	writeText?(text: string): void | Promise<void>;
}

export interface ExternalOpenResult {
	readonly ok: boolean;
	readonly error?: string;
}

export interface HostExternalOpener {
	openUrl(url: string): Promise<ExternalOpenResult>;
	openPath(
		filePath: string,
		options?: { readonly line?: number; readonly column?: number },
	): Promise<ExternalOpenResult>;
}

/**
 * Narrow bridge from the active host runtime to boundary OS adapters:
 * provides terminal access for OSC 52, TTY suspension around `$EDITOR`,
 * and session-level clipboard / external opener overrides without circular imports.
 */
export interface HostTerminalBridge {
	getClipboardProvider?(): HostClipboardProvider | undefined;
	getExternalOpener?(): HostExternalOpener | undefined;
	writeTerminal?(sequence: string): boolean;
	withSuspendedTerminal?<T>(run: () => Promise<T>): Promise<T>;
}

interface OsAdaptersSlot {
	clipboard?: HostClipboardProvider;
	externalOpener?: HostExternalOpener;
	bridge?: HostTerminalBridge;
	externalEditorRunning: boolean;
}

const ADAPTERS_SLOT_KEY = Symbol.for("conarti.pi-ui.host-os-adapters.v1");
const ALLOWED_EXTERNAL_URL_SCHEMES = new Set(["http:", "https:", "mailto:"]);
const PREFERRED_CLIPBOARD_IMAGE_MIMES = [
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
] as const;

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const JPEG_MAGIC = [0xff, 0xd8, 0xff] as const;
const GIF87A_MAGIC = [0x47, 0x49, 0x46, 0x38, 0x37, 0x61] as const;
const GIF89A_MAGIC = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61] as const;
const RIFF_MAGIC = [0x52, 0x49, 0x46, 0x46] as const;
const WEBP_MAGIC = [0x57, 0x45, 0x42, 0x50] as const;
const BMP_MAGIC = [0x42, 0x4d] as const;

export const SUPPORTED_DIRECT_IMAGE_MIMES = new Set([
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
]);

function getAdaptersSlot(): OsAdaptersSlot {
	return getGlobalSlot<OsAdaptersSlot>(ADAPTERS_SLOT_KEY, () => ({
		externalEditorRunning: false,
	}));
}

export function registerHostTerminalBridge(bridge: HostTerminalBridge | undefined): void {
	getAdaptersSlot().bridge = bridge;
}

export function setHostClipboardProvider(clipboard: HostClipboardProvider | undefined): void {
	getAdaptersSlot().clipboard = clipboard;
}

export function getHostClipboardProvider(): HostClipboardProvider | undefined {
	return getAdaptersSlot().clipboard;
}

export function setHostExternalOpener(opener: HostExternalOpener | undefined): void {
	const slot = getAdaptersSlot();
	slot.externalOpener = opener;
	if (opener === undefined) {
		slot.externalEditorRunning = false;
	}
}

export function getHostExternalOpener(): HostExternalOpener | undefined {
	return getAdaptersSlot().externalOpener;
}

export function resolveActiveClipboardProvider(): HostClipboardProvider {
	const slot = getAdaptersSlot();
	return slot.bridge?.getClipboardProvider?.() ?? slot.clipboard ?? defaultHostClipboardProvider;
}

export function resolveActiveExternalOpener(): HostExternalOpener {
	const slot = getAdaptersSlot();
	return slot.bridge?.getExternalOpener?.() ?? slot.externalOpener ?? defaultHostExternalOpener;
}

function writeDarwinPbcopy(text: string): void {
	if (process.platform !== "darwin") return;
	try {
		const child = spawn("pbcopy", [], { stdio: ["pipe", "ignore", "ignore"] });
		child.on("error", () => {});
		child.stdin?.end(text, "utf8");
	} catch {
		/* Fall back to OSC 52 clipboard output */
	}
}

function writeOsc52Clipboard(text: string, bridge: HostTerminalBridge | undefined): void {
	try {
		const b64 = Buffer.from(text, "utf8").toString("base64");
		if (b64.length <= 100_000) {
			const osc52 = `\x1b]52;c;${b64}\x07`;
			if (!bridge?.writeTerminal?.(osc52)) {
				process.stdout.write(osc52);
			}
		}
	} catch {
		/* Ignore stdout write failures */
	}
}

export function copyToClipboard(text: string): void {
	if (!text) return;
	const slot = getAdaptersSlot();
	const writer = slot.bridge?.getClipboardProvider?.()?.writeText ?? slot.clipboard?.writeText;
	if (typeof writer === "function") {
		try {
			void writer(text);
		} catch {
			/* Custom clipboard errors must not interrupt rendering */
		}
		return;
	}
	writeDarwinPbcopy(text);
	writeOsc52Clipboard(text, slot.bridge);
}

function matchesMagicBytes(
	bytes: Uint8Array,
	offset: number,
	expected: readonly number[],
): boolean {
	if (bytes.length < offset + expected.length) return false;
	for (let i = 0; i < expected.length; i += 1) {
		if (bytes[offset + i] !== expected[i]) return false;
	}
	return true;
}

export function sniffSupportedImageMimeType(bytes: Uint8Array): string | null {
	if (bytes.length >= 4 && matchesMagicBytes(bytes, 0, JPEG_MAGIC)) {
		return bytes[3] === 0xf7 ? null : "image/jpeg";
	}
	if (bytes.length >= 16 && matchesMagicBytes(bytes, 0, PNG_MAGIC)) {
		return "image/png";
	}
	if (matchesMagicBytes(bytes, 0, GIF87A_MAGIC) || matchesMagicBytes(bytes, 0, GIF89A_MAGIC)) {
		return "image/gif";
	}
	if (
		bytes.length >= 12 &&
		matchesMagicBytes(bytes, 0, RIFF_MAGIC) &&
		matchesMagicBytes(bytes, 8, WEBP_MAGIC)
	) {
		return "image/webp";
	}
	if (bytes.length >= 26 && matchesMagicBytes(bytes, 0, BMP_MAGIC)) {
		return "image/bmp";
	}
	return null;
}

function runClipboardExec(
	command: string,
	args: string[],
	timeoutMs = 1500,
): Promise<Buffer | undefined> {
	return new Promise((resolve) => {
		execFile(
			command,
			args,
			{ encoding: "buffer", timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 },
			(err, stdout) => {
				if (err || !Buffer.isBuffer(stdout)) {
					resolve(undefined);
					return;
				}
				resolve(stdout);
			},
		);
	});
}

export async function normalizeClipboardImageBytes(
	bytes: Uint8Array,
	rawMime?: string,
	fallbackMime = "application/octet-stream",
): Promise<ClipboardImagePayload | null> {
	if (bytes.length === 0) return null;
	const baseMime = rawMime?.split(";")[0]?.trim().toLowerCase();
	const detected = sniffSupportedImageMimeType(bytes) ?? baseMime ?? fallbackMime;
	if (SUPPORTED_DIRECT_IMAGE_MIMES.has(detected)) {
		return { bytes, mimeType: detected };
	}
	try {
		const b64 = Buffer.from(bytes).toString("base64");
		const converted = await convertToPng(b64, detected);
		if (!converted?.data) return null;
		return {
			bytes: new Uint8Array(Buffer.from(converted.data, "base64")),
			mimeType: "image/png",
		};
	} catch {
		return null;
	}
}

function execOpenTarget(target: string): Promise<ExternalOpenResult> {
	const command =
		process.platform === "darwin"
			? "open"
			: process.platform === "win32"
				? "cmd.exe"
				: "xdg-open";
	const args = process.platform === "win32" ? ["/c", "start", "", target] : [target];
	return new Promise((resolve) => {
		execFile(command, args, { timeout: 5000 }, (err) => {
			if (err) {
				resolve({ ok: false, error: err.message });
				return;
			}
			resolve({ ok: true });
		});
	});
}

function spawnDetachedGuiEditor(
	command: string,
	args: readonly string[],
): Promise<ExternalOpenResult> {
	return new Promise<ExternalOpenResult>((resolve) => {
		let settled = false;
		const settle = (result: ExternalOpenResult) => {
			if (settled) return;
			settled = true;
			resolve(result);
		};
		try {
			const child = spawn(command, args, {
				stdio: "ignore",
				detached: process.platform !== "win32",
			});
			child.on("error", (error) => settle({ ok: false, error: error.message }));
			child.once("spawn", () => {
				child.unref();
				settle({ ok: true });
			});
		} catch (error) {
			settle({ ok: false, error: error instanceof Error ? error.message : String(error) });
		}
	});
}

function spawnTerminalEditor(
	command: string,
	args: readonly string[],
): Promise<ExternalOpenResult> {
	return new Promise<ExternalOpenResult>((resolve) => {
		const child = spawn(command, args, { stdio: "inherit" });
		child.once("error", (error) => resolve({ ok: false, error: error.message }));
		child.once("close", (code, signal) =>
			resolve(
				code === 0
					? { ok: true }
					: { ok: false, error: `Editor exited with ${signal ?? code}` },
			),
		);
	});
}

async function runTerminalEditor(
	command: string,
	args: readonly string[],
): Promise<ExternalOpenResult> {
	const slot = getAdaptersSlot();
	if (slot.externalEditorRunning) {
		return { ok: false, error: "An external editor is already running" };
	}
	slot.externalEditorRunning = true;
	const launch = () => spawnTerminalEditor(command, args);
	try {
		/* Interactive editor shares the terminal: host bridge suspends raw mode until the child exits */
		return slot.bridge?.withSuspendedTerminal
			? await slot.bridge.withSuspendedTerminal(launch)
			: await launch();
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	} finally {
		slot.externalEditorRunning = false;
	}
}

export const defaultHostExternalOpener: HostExternalOpener = {
	async openUrl(rawUrl: string): Promise<ExternalOpenResult> {
		const trimmed = rawUrl.trim();
		if (!trimmed) return { ok: false, error: "Empty URL" };
		try {
			const parsed = new URL(trimmed);
			if (!ALLOWED_EXTERNAL_URL_SCHEMES.has(parsed.protocol.toLowerCase())) {
				return { ok: false, error: `Unsupported URL scheme: ${parsed.protocol}` };
			}
		} catch {
			return { ok: false, error: "Invalid URL" };
		}
		return await execOpenTarget(trimmed);
	},

	async openPath(
		filePath: string,
		options?: { readonly line?: number; readonly column?: number },
	): Promise<ExternalOpenResult> {
		const trimmed = filePath.trim();
		if (!trimmed) return { ok: false, error: "Empty file path" };
		const editorCmd = buildEditorOpenCommand(
			process.env.VISUAL || process.env.EDITOR,
			trimmed,
			options,
		);
		if (editorCmd) {
			return isGuiEditorCommand(editorCmd.command)
				? await spawnDetachedGuiEditor(editorCmd.command, editorCmd.args)
				: await runTerminalEditor(editorCmd.command, editorCmd.args);
		}
		return await execOpenTarget(trimmed);
	},
};

function selectPreferredClipboardImageTarget(types: readonly string[]): string | undefined {
	const entries = types
		.map((raw) => raw.trim())
		.filter(Boolean)
		.map((raw) => ({ raw, base: raw.split(";")[0]?.trim().toLowerCase() ?? raw.toLowerCase() }));
	for (const preferred of PREFERRED_CLIPBOARD_IMAGE_MIMES) {
		const hit = entries.find((entry) => entry.base === preferred);
		if (hit) return hit.raw;
	}
	return entries.find((entry) => entry.base.startsWith("image/"))?.raw;
}

function isWaylandSession(): boolean {
	return Boolean(process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === "wayland");
}

async function readLinuxTargetImage(
	listCommand: string,
	listArgs: string[],
	buildReadArgs: (mime: string) => string[],
): Promise<ClipboardImagePayload | null | undefined> {
	const listBuf = await runClipboardExec(listCommand, listArgs, 1000);
	if (listBuf === undefined) return undefined;
	const preferred = selectPreferredClipboardImageTarget(listBuf.toString("utf8").split(/\r?\n/));
	if (!preferred) return null;
	const imgBuf = await runClipboardExec(listCommand, buildReadArgs(preferred), 3000);
	if (!imgBuf || imgBuf.length === 0) return null;
	return await normalizeClipboardImageBytes(new Uint8Array(imgBuf), preferred);
}

async function readLinuxClipboardImage(): Promise<ClipboardImagePayload | null | undefined> {
	if (process.platform !== "linux") return undefined;
	if (isWaylandSession()) {
		const wayland = await readLinuxTargetImage(
			"wl-paste",
			["--list-types"],
			(preferred) => ["--type", preferred, "--no-newline"],
		);
		if (wayland !== undefined) return wayland;
	}
	if (process.env.DISPLAY) {
		return await readLinuxTargetImage(
			"xclip",
			["-selection", "clipboard", "-t", "TARGETS", "-o"],
			(preferred) => ["-selection", "clipboard", "-t", preferred, "-o"],
		);
	}
	return undefined;
}

async function readLinuxClipboardText(): Promise<string | null | undefined> {
	if (process.platform !== "linux") return undefined;
	if (isWaylandSession()) {
		const out = await runClipboardExec("wl-paste", ["--no-newline", "--type", "text"], 3000);
		if (out !== undefined) return out.toString("utf8") || null;
	}
	if (process.env.DISPLAY) {
		const out =
			(await runClipboardExec("xclip", ["-selection", "clipboard", "-out"], 3000)) ??
			(await runClipboardExec("xsel", ["--clipboard", "--output"], 3000));
		if (out !== undefined) return out.toString("utf8") || null;
	}
	return undefined;
}

export const defaultHostClipboardProvider: HostClipboardProvider = {
	async readFilePaths() {
		try {
			const paths = await getNativeClipboard()?.getFilePaths?.();
			return paths && paths.length > 0 ? paths : null;
		} catch {
			return null;
		}
	},

	async readImage() {
		if (process.env.TERMUX_VERSION) return null;
		const linuxImage = await readLinuxClipboardImage();
		if (linuxImage !== undefined) return linuxImage;
		try {
			const nativeBytes = await getNativeClipboard()?.getImage();
			if (!nativeBytes || nativeBytes.length === 0) return null;
			return await normalizeClipboardImageBytes(nativeBytes);
		} catch {
			return null;
		}
	},

	async readText() {
		if (process.env.TERMUX_VERSION) {
			const out = await runClipboardExec("termux-clipboard-get", [], 3000);
			if (out !== undefined) return out.toString("utf8") || null;
		}
		const linuxText = await readLinuxClipboardText();
		if (linuxText !== undefined) return linuxText;
		try {
			return (await getNativeClipboard()?.getText()) || null;
		} catch {
			return null;
		}
	},
};
