export interface AtomicTokenSpan {
	readonly start: number;
	readonly end: number;
}

/**
 * Склеивает базовые графемные/словесные сегменты внутри диапазонов атомарных `Prompt Chip`.
 */
export function mergeAtomicTokenSegments(
	baseSegments: Iterable<Intl.SegmentData>,
	spans: ReadonlyArray<AtomicTokenSpan>,
	text: string,
): Intl.SegmentData[] {
	const merged: Intl.SegmentData[] = [];
	let spanIdx = 0;
	for (const seg of baseSegments) {
		while (spanIdx < spans.length && spans[spanIdx]!.end <= seg.index) {
			spanIdx += 1;
		}
		const span = spanIdx < spans.length ? spans[spanIdx] : undefined;
		if (span && seg.index >= span.start && seg.index < span.end) {
			if (seg.index === span.start) {
				merged.push({
					segment: text.slice(span.start, span.end),
					index: span.start,
					input: text,
				});
			}
		} else {
			merged.push(seg);
		}
	}
	return merged;
}

/**
 * Чистый расчёт позиции каретки при переходе на слово влево с учётом атомарных чипов.
 */
export function computeAtomicWordBackwardStep(
	line: string,
	cursorCol: number,
	spans: ReadonlyArray<AtomicTokenSpan>,
):
	| { readonly kind: "jump-to-span"; readonly targetCol: number }
	| { readonly kind: "delegate-with-floor"; readonly minCol: number } {
	let nonWsCol = cursorCol;
	while (nonWsCol > 0 && /\s/u.test(line[nonWsCol - 1] ?? "")) {
		if (spans.some((s) => s.end === nonWsCol)) break;
		nonWsCol -= 1;
	}
	const hitSpan = spans.find((s) => s.start < nonWsCol && nonWsCol <= s.end);
	if (hitSpan) {
		return { kind: "jump-to-span", targetCol: hitSpan.start };
	}
	const minCol = spans.reduce(
		(maxEnd, s) => (s.end <= nonWsCol && s.end > maxEnd ? s.end : maxEnd),
		0,
	);
	return { kind: "delegate-with-floor", minCol };
}

/**
 * Чистый расчёт позиции каретки при переходе на слово вправо с учётом атомарных чипов.
 */
export function computeAtomicWordForwardStep(
	line: string,
	cursorCol: number,
	spans: ReadonlyArray<AtomicTokenSpan>,
):
	| { readonly kind: "jump-to-span"; readonly targetCol: number }
	| { readonly kind: "delegate-with-ceiling"; readonly maxCol: number } {
	let nonWsCol = cursorCol;
	while (nonWsCol < line.length && /\s/u.test(line[nonWsCol] ?? "")) {
		if (spans.some((s) => s.start === nonWsCol)) break;
		nonWsCol += 1;
	}
	const hitSpan = spans.find((s) => s.start <= nonWsCol && nonWsCol < s.end);
	if (hitSpan) {
		return { kind: "jump-to-span", targetCol: hitSpan.end };
	}
	const maxCol = spans.reduce(
		(minStart, s) => (s.start > nonWsCol && s.start < minStart ? s.start : minStart),
		line.length,
	);
	return { kind: "delegate-with-ceiling", maxCol };
}

/**
 * Вычисляет текст вставки для любого вида `Prompt Chip` (`Image`, `Paste`, `Quote`)
 * с едиными одиночными пробелами вокруг и смещением каретки перед правым текстом.
 */
export function computeChipAutoSpaceInsertion(
	token: string,
	beforeChar: string,
	afterChar: string,
	options?: { readonly trailingSpace?: boolean },
): { readonly textToInsert: string; readonly stepCursorLeft: boolean } | undefined {
	if (!token) return undefined;
	const alwaysTrailSpace = options?.trailingSpace ?? true;
	const beforeIsWord = Boolean(beforeChar && !/\s/u.test(beforeChar));
	const afterIsWord = Boolean(afterChar && !/\s/u.test(afterChar));
	const lead = beforeIsWord ? " " : "";
	const needTrail = alwaysTrailSpace ? !afterChar || afterIsWord : afterIsWord;
	const trail = needTrail ? " " : "";
	const stepCursorLeft = Boolean(afterIsWord && trail === " ");
	return {
		textToInsert: `${lead}${token}${trail}`,
		stepCursorLeft,
	};
}

/**
 * Вычисляет новую строку и позицию каретки при удалении атомарного чипа (`Backspace`/`Delete`)
 * со схлопыванием дублирующегося пробела, когда чип окружён пробелами с обеих сторон.
 */
export function computeAtomicChipSpaceCollapseDelete(
	lines: readonly string[],
	cursorLine: number,
	cursorCol: number,
	direction: "backward" | "forward",
	spans: ReadonlyArray<AtomicTokenSpan>,
): { readonly nextLines: string[]; readonly nextCursorCol: number } | undefined {
	if (spans.length === 0) return undefined;
	const line = lines[cursorLine] ?? "";
	const hit =
		direction === "backward"
			? spans.find((s) => s.end === cursorCol)
			: spans.find((s) => s.start === cursorCol);
	if (!hit) return undefined;

	const hasLeadingSpace = hit.start > 0 && line[hit.start - 1] === " ";
	const hasTrailingSpace = hit.end < line.length && line[hit.end] === " ";
	if (!hasLeadingSpace || !hasTrailingSpace) return undefined;

	const nextLines = [...lines];
	nextLines[cursorLine] = `${line.slice(0, hit.start)}${line.slice(hit.end + 1)}`;
	return {
		nextLines,
		nextCursorCol: hit.start,
	};
}
