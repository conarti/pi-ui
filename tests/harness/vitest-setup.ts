import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Изолирует `PI_CODING_AGENT_DIR` на весь жизненный цикл воркера Vitest,
 * чтобы ни один тест и ни один аварийный `dispose()` не могли записать конфиги
 * в реальный `~/.pi/agent/pi-ui.json` разработчика.
 */
const workerAgentDir = mkdtempSync(join(tmpdir(), "pi-ui-vitest-agent-"));
process.env.PI_CODING_AGENT_DIR = workerAgentDir;

process.once("exit", () => {
	try {
		rmSync(workerAgentDir, { recursive: true, force: true });
	} catch {
		/* Игнорируем ошибки очистки временного каталога при завершении воркера */
	}
});
