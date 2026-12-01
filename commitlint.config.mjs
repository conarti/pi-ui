const BANNED_COMMIT_PATTERNS = [
	{ label: "Co-Authored-By trailer", regex: /^Co-Authored-By:/im },
	{ label: "Generated-with/by phrase", regex: /\bGenerated\s+(?:with|by)\b/i },
	{ label: "em-dash or en-dash", regex: /[\u2013\u2014]/ },
	{ label: "double hyphen in prose", regex: /(?:^|\s)--(?:\s|$)/m },
];

export default {
	extends: ["@commitlint/config-conventional"],
	plugins: [
		{
			rules: {
				"header-english": ({ header }) => [
					/^[\x20-\x7E]+$/.test(header ?? ""),
					"commit header must be written in English",
				],
				"no-prohibited-commit-prose": ({ raw }) => {
					const cleaned = String(raw ?? "")
						.split(/\r?\n/)
						.filter((line) => !line.startsWith("#"))
						.join("\n")
						.trim();
					for (const rule of BANNED_COMMIT_PATTERNS) {
						if (rule.regex.test(cleaned)) {
							return [false, `commit message contains prohibited ${rule.label}`];
						}
					}
					return [true];
				},
			},
		},
	],
	rules: {
		"body-max-line-length": [0],
		"header-max-length": [2, "always", 100],
		"header-english": [2, "always"],
		"no-prohibited-commit-prose": [2, "always"],
	},
};
