import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const JSCPD_BIN = join(
	ROOT_DIR,
	"node_modules",
	".bin",
	process.platform === "win32" ? "jscpd.cmd" : "jscpd",
);

/**
 * Форматирует новые клоны (`isNew === true`) из JSON-отчёта `jscpd` в компактный список
 * путей и диапазонов строк для немедленной диагностики без ручного парсинга отчёта.
 */
export function formatNewCloneDiagnostics(report) {
	const duplicates = Array.isArray(report?.duplicates) ? report.duplicates : [];
	const fresh = duplicates.filter((entry) => entry?.isNew === true);
	if (fresh.length === 0) return [];
	return fresh.map((entry) => {
		const first = entry.firstFile ?? {};
		const second = entry.secondFile ?? {};
		const kind = entry.kind ?? "exact";
		const lines = entry.lines ?? 0;
		const a = `src/${first.name ?? "?"}:${first.start ?? "?"}-${first.end ?? "?"}`;
		const b = `src/${second.name ?? "?"}:${second.start ?? "?"}-${second.end ?? "?"}`;
		return `  - [${kind}, ${lines} lines] ${a} <-> ${b}`;
	});
}

function reportNewClones(extraArgs) {
	const reportDir = mkdtempSync(join(tmpdir(), "pi-ui-jscpd-"));
	try {
		spawnSync(
			JSCPD_BIN,
			["--config", ".jscpd.json", "--reporters", "json", "--output", reportDir, ...extraArgs],
			{ cwd: ROOT_DIR, stdio: "ignore" },
		);
		const reportPath = join(reportDir, "jscpd-report.json");
		if (!existsSync(reportPath)) return;
		const parsed = JSON.parse(readFileSync(reportPath, "utf8"));
		const lines = formatNewCloneDiagnostics(parsed);
		if (lines.length > 0) {
			console.error("New jscpd clones above baseline:");
			for (const line of lines) console.error(line);
		}
	} finally {
		rmSync(reportDir, { recursive: true, force: true });
	}
}

function main() {
	const extraArgs = process.argv.slice(2);
	const result = spawnSync(JSCPD_BIN, ["--config", ".jscpd.json", ...extraArgs], {
		cwd: ROOT_DIR,
		stdio: "inherit",
	});
	const exitCode = result.status ?? 1;
	if (exitCode !== 0) {
		reportNewClones(extraArgs);
	}
	process.exit(exitCode);
}

const isMain =
	process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
	main();
}
