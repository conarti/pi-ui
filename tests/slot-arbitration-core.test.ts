import { describe, expect, it } from "vitest";
import {
	deriveExtensionOwnerId,
	isSupersededExtension,
	isSupersededWidget,
	markOwnedEntryRenderer,
	normalizeSlotOwnerId,
	PI_UI_OWNER_ID,
} from "../src/features/slot-arbitration/index.ts";
import {
	installHostComponentMargins,
	isHostComposerSlotOwned,
} from "../src/shared/host-margins.ts";

describe("Slot Arbitration pure core contracts", () => {
	it("normalizes owner IDs consistently across aliases and whitespace", () => {
		expect(normalizeSlotOwnerId(undefined)).toBeUndefined();
		expect(normalizeSlotOwnerId("")).toBeUndefined();
		expect(normalizeSlotOwnerId("   ")).toBeUndefined();
		expect(normalizeSlotOwnerId("pi-ui")).toBe(PI_UI_OWNER_ID);
		expect(normalizeSlotOwnerId("  pi-ui  ")).toBe(PI_UI_OWNER_ID);
		expect(normalizeSlotOwnerId(PI_UI_OWNER_ID)).toBe(PI_UI_OWNER_ID);
		expect(normalizeSlotOwnerId("  acme-plugin  ")).toBe("acme-plugin");
	});

	it("derives stable extension owner IDs for @conarti/pi-ui, npm packages, inline factories, and local files", () => {
		expect(
			deriveExtensionOwnerId({
				path: "/Users/dev/node_modules/@conarti/pi-ui/src/index.ts",
			}),
		).toBe(PI_UI_OWNER_ID);
		expect(
			deriveExtensionOwnerId({
				path: "<inline:2>",
			}),
		).toBe("inline-2");
		expect(
			deriveExtensionOwnerId({
				path: "<inline:custom-footer>",
			}),
		).toBe("custom-footer");

		const npmIdA = deriveExtensionOwnerId({
			path: "/tmp/a/node_modules/@acme/footer-bar/dist/index.js",
			sourceInfo: { source: "npm:@acme/footer-bar" },
		});
		const npmIdB = deriveExtensionOwnerId({
			path: "/other/b/node_modules/@acme/footer-bar/dist/index.js",
			sourceInfo: { source: "npm:@acme/footer-bar" },
		});
		expect(npmIdA).toMatch(/^@acme\/footer-bar-[0-9a-f]{12}$/);
		expect(npmIdA).toBe(npmIdB);

		const localA = deriveExtensionOwnerId({
			path: "/tmp/alpha/status.ts",
		});
		const localB = deriveExtensionOwnerId({
			path: "/tmp/beta/status.ts",
		});
		expect(localA).toMatch(/^status-[0-9a-f]{12}$/);
		expect(localB).toMatch(/^status-[0-9a-f]{12}$/);
		expect(localA).not.toBe(localB);
	});

	it("matches absorbed legacy extensions and widgets declaratively without false positives", () => {
		const externalLegacyMetrics = {
			path: "/Users/dev/.pi/agent/extensions/response-metrics.ts",
			entryRenderers: new Map([["response-metrics", () => undefined]]),
			commands: new Map([["metrics", { name: "metrics", handler: () => undefined }]]),
			handlers: new Map([["turn_end", [() => undefined]]]),
		};
		expect(isSupersededExtension(externalLegacyMetrics)).toBe(true);

		const ownedMetrics = {
			path: "/Users/dev/.pi/agent/extensions/response-metrics.ts",
			entryRenderers: new Map([["response-metrics", markOwnedEntryRenderer(() => undefined)]]),
			commands: new Map([["metrics", { name: "metrics", handler: () => undefined }]]),
		};
		expect(isSupersededExtension(ownedMetrics)).toBe(false);

		const multiCapabilityMetrics = {
			path: "/Users/dev/.pi/agent/extensions/response-metrics.ts",
			entryRenderers: new Map([["response-metrics", () => undefined]]),
			commands: new Map([["metrics", { name: "metrics", handler: () => undefined }]]),
			tools: new Map([["custom_tool", {}]]),
		};
		expect(isSupersededExtension(multiCapabilityMetrics)).toBe(false);

		expect(
			isSupersededExtension({
				path: "/Users/dev/.pi/agent/npm/node_modules/pi-next-prompt/extensions/index.ts",
			}),
		).toBe(true);

		expect(
			isSupersededExtension({
				path: "/Users/dev/.pi/agent/extensions/pi-quote-blocks.ts",
				commands: new Map([["quote", { description: "Quote selected text as a block" }]]),
				shortcuts: new Map([["alt+h", { description: "Quote selected text" }]]),
			}),
		).toBe(true);

		expect(
			isSupersededExtension({
				path: "/Users/dev/.pi/agent/extensions/pi-quote-blocks.ts",
				commands: new Map([["unrelated", { description: "Unrelated command" }]]),
			}),
		).toBe(false);

		expect(
			isSupersededWidget(
				{ path: "/Users/dev/.pi/agent/extensions/embed-working-status.ts" },
				"embed-working-status",
			),
		).toBe(true);
		expect(
			isSupersededWidget(
				{ path: "/Users/dev/.pi/agent/extensions/embed-working-status.ts" },
				"other-widget",
			),
		).toBe(false);
		expect(
			isSupersededWidget(
				{ path: "/Users/dev/.pi/agent/extensions/custom-plugin.ts" },
				"embed-working-status",
			),
		).toBe(false);
	});

	it("stores host-margins isComposerSlotOwned predicate explicitly without clobbering on no-options calls", () => {
		let owned = true;
		try {
			expect(isHostComposerSlotOwned()).toBe(true);

			installHostComponentMargins({ isComposerSlotOwned: () => owned });
			expect(isHostComposerSlotOwned()).toBe(true);

			owned = false;
			expect(isHostComposerSlotOwned()).toBe(false);

			/* A subsequent no-options call (e.g., from installMidTurnQueueUi) must not clobber the predicate. */
			installHostComponentMargins();
			expect(isHostComposerSlotOwned()).toBe(false);

			owned = true;
			expect(isHostComposerSlotOwned()).toBe(true);
		} finally {
			installHostComponentMargins({ isComposerSlotOwned: () => true });
		}
	});
});
