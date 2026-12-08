import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { UserMessageComponent, VERSION } from "@earendil-works/pi-coding-agent";
import { Container, HStack, ScrollView, VStack, visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Check } from "typebox/value";
import {
	compareSemver,
	EXPECTED_PI_HOST_VERSION,
	HOST_PEER_PACKAGES,
	readHostPiVersion,
	resolveHostPiPeers,
} from "../scripts/resolve-host-pi.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("host-provided Pi peer package invariant", () => {
	it("never duplicates @earendil-works or typebox inside local node_modules", () => {
		expect(existsSync(join(REPO_ROOT, "node_modules", "@earendil-works"))).toBe(false);
		expect(existsSync(join(REPO_ROOT, "node_modules", "typebox"))).toBe(false);
	});

	it("keeps all host packages in peerDependencies ('*') and out of dependencies/devDependencies", () => {
		const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
			dependencies?: Record<string, string>;
			devDependencies?: Record<string, string>;
			peerDependencies?: Record<string, string>;
		};

		for (const peer of HOST_PEER_PACKAGES) {
			expect(pkg.peerDependencies?.[peer]).toBe("*");
			expect(pkg.dependencies?.[peer]).toBeUndefined();
			expect(pkg.devDependencies?.[peer]).toBeUndefined();
		}
	});

	it("suppresses peer auto-installation via .npmrc without deprecated pnpm keys", () => {
		const npmrc = readFileSync(join(REPO_ROOT, ".npmrc"), "utf8");
		expect(npmrc).toMatch(/^\s*legacy-peer-deps\s*=\s*true\s*$/m);
		expect(npmrc).not.toMatch(/auto-install-peers/);
	});

	it("matches installed host Pi runtime with EXPECTED_PI_HOST_VERSION (unless drift is explicitly allowed)", () => {
		const installed = readHostPiVersion();
		const cmp = compareSemver(installed, EXPECTED_PI_HOST_VERSION);
		if (process.env.ALLOW_HOST_VERSION_DRIFT === "1") {
			expect(cmp).toBeGreaterThanOrEqual(0);
		} else {
			expect(cmp).toBe(0);
		}
	});

	it("resolves host Pi peer packages and TypeBox cleanly in Vitest", () => {
		const { codingAgentDir, packages } = resolveHostPiPeers();
		expect(existsSync(codingAgentDir)).toBe(true);
		for (const peer of HOST_PEER_PACKAGES) {
			expect(existsSync(packages[peer])).toBe(true);
		}

		expect(typeof VERSION).toBe("string");
		expect(typeof UserMessageComponent).toBe("function");
		expect(typeof ScrollView).toBe("function");
		expect(typeof VStack).toBe("function");
		expect(typeof HStack).toBe("function");
		expect(typeof Container).toBe("function");
		expect(visibleWidth("hello")).toBe(5);

		const schema = Type.Object({ name: Type.String() });
		expect(Check(schema, { name: "pi-ui" })).toBe(true);
		expect(Check(schema, { name: 42 })).toBe(false);
	});
});
