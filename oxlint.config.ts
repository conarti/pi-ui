import { defineConfig, type OxlintConfig } from "oxlint";
import ratchetBaseline from "./baselines/complexity-ratchet.json" with { type: "json" };

interface FileRatchetEntry {
	readonly complexity?: number;
	readonly maxDepth?: number;
	readonly maxParams?: number;
	readonly maxLinesPerFunction?: number;
	readonly maxLines?: number;
	readonly maxDoubleCasts?: number;
	readonly maxLineComments?: number;
	readonly maxCyrillicComments?: number;
	readonly allowLegacyExplicitAny?: boolean;
}

const BANNED_FAKE_HOST_PATTERNS = [
	{
		group: ["**/fake-tui*", "**/fake-theme*", "**/extension-harness*"],
		message: "Do not import removed fake-host harness modules; boot real InteractiveMode (ADR-0006).",
	},
];

/* Only listed edge modules may import node:fs and node:child_process (ADR-0008) */
const ALLOWED_FS_ONLY_SRC_FILES = [
	"src/features/prompt-chips/clipboard.ts",
	"src/features/prompt-suggestion/supersede-external.ts",
	"src/features/tool-calls/config.ts",
	"src/features/tool-calls/runtime.ts",
	"src/shared/atomic-config-file.ts",
	"src/shared/link-targets.ts",
	"src/shared/pi-ui-config.ts",
	"src/shared/session-workflow.ts",
	"src/shared/skill-tags.ts",
];

const ALLOWED_CHILD_PROCESS_ONLY_SRC_FILES = [
	"src/features/chrome/header.ts",
	"src/shared/host-runtime.ts",
	"src/shared/runtime-hooks.ts",
];

const ALLOWED_FS_AND_CHILD_PROCESS_SRC_FILES = [
	"src/features/subagent/runner.ts",
];

/* Frozen allowlist for direct globalThis access; new process-wide slots must use getGlobalSlot() */
const ALLOWED_GLOBAL_THIS_SRC_FILES = [
	"src/shared/global-slot.ts",
	"src/features/outline-rail/index.ts",
	"src/features/plan-approval/approval-overlay.ts",
	"src/features/prompt-suggestion/index.ts",
	"src/features/quotes/supersede-quote-blocks.ts",
	"src/features/silent-mode/activity.ts",
	"src/features/silent-mode/silent-controller.ts",
	"src/features/sticky-prompt/index.ts",
	"src/features/subagent/capability-capture.ts",
	"src/features/subagent/runner.ts",
	"src/features/tool-calls/config.ts",
	"src/features/tool-calls/custom.ts",
	"src/features/tool-calls/nested.ts",
	"src/features/tool-calls/runtime.ts",
	"src/features/transcript/link-target-popup.ts",
	"src/features/transcript/thinking-core.ts",
	"src/features/transcript/user-prompt.ts",
	"src/shared/animation-scheduler.ts",
	"src/shared/ansi.ts",
	"src/shared/extension-superseder.ts",
	"src/shared/host-margins.ts",
	"src/shared/host-runtime.ts",
	"src/shared/i18n.ts",
	"src/shared/keyboard-layout.ts",
	"src/shared/modal-card.ts",
	"src/shared/prompt-pill-registry.ts",
	"src/shared/runtime-hooks.ts",
	"src/shared/session-workflow.ts",
	"src/shared/skill-tags.ts",
	"src/shared/slot-arbitration.ts",
	"src/shared/viewport-anchor.ts",
];

const PURE_UNIT_TEST_FILES = [
	"tests/animation-scheduler.test.ts",
	"tests/check-standards.test.ts",
	"tests/chrome-prompt-chips-deepened.test.ts",
	"tests/composer-draft-core.test.ts",
	"tests/host-peers.test.ts",
	"tests/keyboard-layout.test.ts",
	"tests/prompt-chips.test.ts",
	"tests/quotes.test.ts",
	"tests/shell-analysis.test.ts",
	"tests/tool-group-core.test.ts",
	"tests/viewport-chrome-geometry.test.ts",
];

const NODE_FS_PATHS = ["fs", "node:fs", "fs/promises", "node:fs/promises"].map((name) => ({
	name,
	message:
		"Do not import node:fs in UI render/component modules; route config/disk I/O through edge modules or loadPiUiUserConfig() (ADR-0008).",
}));

const NODE_CHILD_PROCESS_PATHS = ["child_process", "node:child_process"].map((name) => ({
	name,
	message:
		"Do not import child_process in UI render/component modules; route subprocess spawns through edge runtime modules (ADR-0008).",
}));

const ratchetOverrides: NonNullable<OxlintConfig["overrides"]> = Object.entries(
	ratchetBaseline as Record<string, FileRatchetEntry>,
).map(([file, entry]) => {
	const rules: Record<string, unknown> = {};
	if (entry.complexity !== undefined) {
		rules["eslint/complexity"] = ["error", entry.complexity];
	}
	if (entry.maxDepth !== undefined) {
		rules["eslint/max-depth"] = ["error", entry.maxDepth];
	}
	if (entry.maxParams !== undefined) {
		rules["eslint/max-params"] = ["error", entry.maxParams];
	}
	if (entry.maxLinesPerFunction !== undefined) {
		rules["eslint/max-lines-per-function"] = [
			"error",
			{ max: entry.maxLinesPerFunction, skipBlankLines: true, skipComments: true },
		];
	}
	if (entry.maxLines !== undefined) {
		rules["eslint/max-lines"] = [
			"error",
			{ max: entry.maxLines, skipBlankLines: true, skipComments: true },
		];
	}
	if (entry.maxDoubleCasts !== undefined) {
		rules["pi-ui/no-double-cast"] = ["error", { maxPerFile: entry.maxDoubleCasts }];
	}
	if (entry.maxLineComments !== undefined || entry.maxCyrillicComments !== undefined) {
		rules["pi-ui/comment-discipline"] = [
			"error",
			{
				maxLineComments: entry.maxLineComments ?? 0,
				maxCyrillicComments: entry.maxCyrillicComments ?? 0,
			},
		];
	}
	if (entry.allowLegacyExplicitAny) {
		rules["typescript/no-explicit-any"] = "off";
	}
	return {
		files: [file],
		rules: rules as NonNullable<OxlintConfig["rules"]>,
	};
});

export default defineConfig({
	plugins: ["typescript", "import", "unicorn", "oxc", "vitest"],
	jsPlugins: ["eslint-plugin-boundaries", "./scripts/oxlint-pi-ui-plugin.mjs"],
	categories: {
		correctness: "off",
	},
	options: {
		respectEslintDisableDirectives: false,
		reportUnusedDisableDirectives: "error",
	},
	settings: {
		"boundaries/elements": [
			{ type: "shared", pattern: "src/shared" },
			{ type: "feature", pattern: "src/features/*", capture: ["featureName"] },
		],
		"boundaries/ignore": ["src/index.ts", "tests/**", "scripts/**", "*.ts"],
	},
	ignorePatterns: ["node_modules/**", ".vitest/**", "coverage/**", "dist/**"],
	rules: {
		"eslint/constructor-super": "error",
		"eslint/for-direction": "error",
		"eslint/getter-return": "error",
		"eslint/no-async-promise-executor": "error",
		"eslint/no-caller": "error",
		"eslint/no-class-assign": "error",
		"eslint/no-compare-neg-zero": "error",
		"eslint/no-cond-assign": "error",
		"eslint/no-const-assign": "error",
		"eslint/no-constant-binary-expression": "error",
		"eslint/no-debugger": "error",
		"eslint/no-dupe-class-members": "error",
		"eslint/no-dupe-else-if": "error",
		"eslint/no-dupe-keys": "error",
		"eslint/no-duplicate-case": "error",
		"eslint/no-empty-pattern": "error",
		"eslint/no-empty-static-block": "error",
		"eslint/no-eval": "error",
		"eslint/no-ex-assign": "error",
		"eslint/no-func-assign": "error",
		"eslint/no-import-assign": "error",
		"eslint/no-loss-of-precision": "error",
		"eslint/no-new-native-nonconstructor": "error",
		"eslint/no-obj-calls": "error",
		"eslint/no-promise-executor-return": "error",
		"eslint/no-self-assign": "error",
		"eslint/no-setter-return": "error",
		"eslint/no-shadow-restricted-names": "error",
		"eslint/no-sparse-arrays": "error",
		"eslint/no-this-before-super": "error",
		"eslint/no-unreachable": "error",
		"eslint/no-unreachable-loop": "error",
		"eslint/no-unsafe-finally": "error",
		"eslint/no-unsafe-negation": "error",
		"eslint/no-useless-catch": "error",
		"eslint/no-with": "error",
		"eslint/use-isnan": "error",
		"eslint/valid-typeof": "error",
		"import/no-cycle": "error",
		"oxc/bad-comparison-sequence": "error",
		"oxc/const-comparisons": "error",
		"oxc/double-comparisons": "error",
		"oxc/erasing-op": "error",
		"oxc/missing-throw": "error",
		"typescript/ban-ts-comment": "error",
		"typescript/no-duplicate-enum-values": "error",
		"typescript/no-extra-non-null-assertion": "error",
		"typescript/no-misused-new": "error",
		"typescript/no-wrapper-object-types": "error",
		"unicorn/error-message": "error",
		"unicorn/throw-new-error": "error",
		"pi-ui/domain-naming": "error",
		"pi-ui/comment-discipline": ["error", { maxLineComments: 0, maxCyrillicComments: 0 }],
		"pi-ui/no-uncaught-void-promise": "error",
	},
	overrides: [
		{
			files: ["src/**/*.ts"],
			rules: {
				"boundaries/dependencies": [
					"error",
					{
						checkInternals: true,
						default: "disallow",
						policies: [
							{
								from: { element: { type: "shared" } },
								allow: [{ to: { element: { type: "shared" } } }],
							},
							{
								from: { element: { type: "feature" } },
								allow: [
									{ to: { element: { type: "shared" } } },
									{
										to: {
											element: {
												type: "feature",
												captured: { featureName: "{{from.element.captured.featureName}}" },
											},
										},
									},
									{ to: { element: { type: "feature", fileInternalPath: "index.ts" } } },
								],
							},
						],
					},
				],
				"eslint/complexity": ["error", 16],
				"eslint/max-depth": ["error", 4],
				"eslint/max-params": ["error", 5],
				"eslint/max-lines-per-function": [
					"error",
					{ max: 120, skipBlankLines: true, skipComments: true },
				],
				"eslint/max-lines": ["error", { max: 750, skipBlankLines: true, skipComments: true }],
				"eslint/no-empty": ["error", { allowEmptyCatch: false }],
				"eslint/no-unused-vars": [
					"error",
					{ argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
				],
				"eslint/no-restricted-globals": [
					"error",
					{
						name: "globalThis",
						message:
							"Use getGlobalSlot() from src/shared/global-slot.ts instead of direct globalThis slot access.",
					},
				],
				"eslint/no-restricted-imports": [
					"error",
					{
						paths: [...NODE_FS_PATHS, ...NODE_CHILD_PROCESS_PATHS],
						patterns: BANNED_FAKE_HOST_PATTERNS,
					},
				],
				"oxc/no-barrel-file": ["error", { threshold: 0 }],
				"typescript/no-explicit-any": "error",
				"pi-ui/no-double-cast": ["error", { maxPerFile: 0 }],
				"pi-ui/no-host-backdoors": ["error", { mode: "src" }],
				"pi-ui/standardized-close-glyph": "error",
				"pi-ui/self-rendered-tool-exposure": "error",
				"pi-ui/core-ui-boundary": "error",
			},
		},
		{
			files: ALLOWED_FS_ONLY_SRC_FILES,
			rules: {
				"eslint/no-restricted-imports": [
					"error",
					{
						paths: NODE_CHILD_PROCESS_PATHS,
						patterns: BANNED_FAKE_HOST_PATTERNS,
					},
				],
			},
		},
		{
			files: ALLOWED_CHILD_PROCESS_ONLY_SRC_FILES,
			rules: {
				"eslint/no-restricted-imports": [
					"error",
					{
						paths: NODE_FS_PATHS,
						patterns: BANNED_FAKE_HOST_PATTERNS,
					},
				],
			},
		},
		{
			files: ALLOWED_FS_AND_CHILD_PROCESS_SRC_FILES,
			rules: {
				"eslint/no-restricted-imports": [
					"error",
					{
						patterns: BANNED_FAKE_HOST_PATTERNS,
					},
				],
			},
		},
		{
			files: ALLOWED_GLOBAL_THIS_SRC_FILES,
			rules: {
				"eslint/no-restricted-globals": "off",
			},
		},
		{
			files: ["src/index.ts"],
			rules: {
				"eslint/no-restricted-imports": [
					"error",
					{
						paths: [...NODE_FS_PATHS, ...NODE_CHILD_PROCESS_PATHS],
						patterns: [
							...BANNED_FAKE_HOST_PATTERNS,
							{
								group: ["./features/*/*", "!./features/*/index.ts"],
								message: "Import features through their index.ts public interface (ADR-0010).",
							},
						],
					},
				],
			},
		},
		{
			files: ["tests/**/*.ts"],
			rules: {
				"eslint/no-promise-executor-return": "off",
				"vitest/no-focused-tests": "error",
				"vitest/no-disabled-tests": "error",
				"eslint/no-restricted-imports": [
					"error",
					{
						patterns: BANNED_FAKE_HOST_PATTERNS,
					},
				],
				"pi-ui/no-host-backdoors": ["error", { mode: "test", allowHandleMouse: false }],
			},
		},
		{
			files: PURE_UNIT_TEST_FILES,
			rules: {
				"pi-ui/no-host-backdoors": ["error", { mode: "test", allowHandleMouse: true }],
			},
		},
		...ratchetOverrides,
	],
});
