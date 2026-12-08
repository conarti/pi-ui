/* Local ESTree AST plugin for @conarti/pi-ui architectural invariants (ADR-0006, ADR-0008, ADR-0010) */

const BANNED_SRC_SYMBOLS = new Set([
	"setHostRuntimeAdapter",
	"HostRuntimeAdapter",
	"FakeTui",
	"ExtensionHarness",
	"createExtensionHarness",
	"createFakeTheme",
]);

const BANNED_TEST_SYMBOLS = new Set([
	...BANNED_SRC_SYMBOLS,
	"createDarkTheme",
	"createLightTheme",
]);

function unwrapExpression(node) {
	let cur = node;
	while (cur && cur.type === "ParenthesizedExpression") {
		cur = cur.expression;
	}
	return cur;
}

function getMemberPropertyName(memberNode) {
	if (!memberNode || memberNode.type !== "MemberExpression") return null;
	if (!memberNode.computed && memberNode.property?.type === "Identifier") {
		return memberNode.property.name;
	}
	if (memberNode.computed && memberNode.property?.type === "Literal" && typeof memberNode.property.value === "string") {
		return memberNode.property.value;
	}
	return null;
}

function isDoubleCastNode(node) {
	const inner = unwrapExpression(node.expression);
	if (!inner || inner.type !== "TSAsExpression") return false;
	const annType = inner.typeAnnotation?.type;
	return annType === "TSUnknownKeyword" || annType === "TSAnyKeyword";
}

function isTuiTypeAnnotation(typeAnn) {
	return (
		typeAnn?.type === "TSTypeReference" &&
		typeAnn.typeName?.type === "Identifier" &&
		typeAnn.typeName.name === "TUI"
	);
}

function unwrapTypeAndParens(node) {
	let cur = node;
	while (
		cur &&
		(cur.type === "ParenthesizedExpression" ||
			cur.type === "TSAsExpression" ||
			cur.type === "TSSatisfiesExpression" ||
			cur.type === "TSNonNullExpression")
	) {
		cur = cur.expression;
	}
	return cur;
}

function getCalleeName(callNode) {
	const callee = unwrapExpression(callNode?.callee);
	if (callee?.type === "Identifier") return callee.name;
	return getMemberPropertyName(callee);
}

function isNamedRenderKey(node) {
	if (!node) return false;
	if (!node.computed && node.key?.type === "Identifier" && node.key.name === "render") {
		return true;
	}
	return node.key?.type === "Literal" && node.key.value === "render";
}

function isRenderBoundaryFunction(fnNode) {
	let child = fnNode;
	let parent = fnNode?.parent;
	while (
		parent &&
		(parent.type === "ParenthesizedExpression" ||
			parent.type === "TSAsExpression" ||
			parent.type === "TSSatisfiesExpression")
	) {
		child = parent;
		parent = parent.parent;
	}
	if (!parent) return false;
	if (
		(parent.type === "MethodDefinition" || parent.type === "Property") &&
		parent.value === child &&
		isNamedRenderKey(parent)
	) {
		return true;
	}
	if (
		parent.type === "AssignmentExpression" &&
		parent.right === child &&
		getMemberPropertyName(unwrapExpression(parent.left)) === "render"
	) {
		return true;
	}
	if (parent.type === "CallExpression") {
		const calleeName = getCalleeName(parent);
		const args = parent.arguments ?? [];
		if (
			calleeName === "hookMethod" &&
			args.includes(child) &&
			args.some((arg) => {
				const unwrapped = unwrapTypeAndParens(arg);
				return unwrapped?.type === "Literal" && unwrapped.value === "render";
			})
		) {
			return true;
		}
		if (calleeName === "patchRender" && args[1] === child) {
			return true;
		}
	}
	return false;
}

function findNearestEnclosingFunction(node) {
	let cur = node?.parent;
	while (cur) {
		if (
			cur.type === "FunctionExpression" ||
			cur.type === "ArrowFunctionExpression" ||
			cur.type === "FunctionDeclaration"
		) {
			return cur;
		}
		cur = cur.parent;
	}
	return null;
}

function collectReturnedEmptyArrayLiterals(expr, out) {
	const cur = unwrapTypeAndParens(expr);
	if (!cur) return;
	if (cur.type === "ArrayExpression" && (cur.elements?.length ?? 0) === 0) {
		out.push(cur);
		return;
	}
	if (cur.type === "ConditionalExpression") {
		collectReturnedEmptyArrayLiterals(cur.consequent, out);
		collectReturnedEmptyArrayLiterals(cur.alternate, out);
		return;
	}
	if (cur.type === "LogicalExpression") {
		collectReturnedEmptyArrayLiterals(cur.left, out);
		collectReturnedEmptyArrayLiterals(cur.right, out);
	}
}

export default {
	meta: {
		name: "pi-ui",
	},
	rules: {
		"no-double-cast": {
			meta: {
				type: "problem",
				schema: [
					{
						type: "object",
						properties: { maxPerFile: { type: "integer", minimum: 0 } },
						additionalProperties: false,
					},
				],
			},
			create(context) {
				const maxPerFile = context.options[0]?.maxPerFile ?? 0;
				const found = [];
				return {
					TSAsExpression(node) {
						if (isDoubleCastNode(node)) {
							found.push(node);
						}
					},
					"Program:exit"() {
						if (found.length > maxPerFile) {
							for (const node of found.slice(maxPerFile)) {
								context.report({
									node,
									message: `double cast "as unknown as" exceeds file ratchet ceiling (${found.length} > ${maxPerFile}, ADR-0010)`,
								});
							}
						}
					},
				};
			},
		},

		"no-host-backdoors": {
			meta: {
				type: "problem",
				schema: [
					{
						type: "object",
						properties: {
							mode: { enum: ["src", "test"] },
							allowHandleMouse: { type: "boolean" },
						},
						additionalProperties: false,
					},
				],
			},
			create(context) {
				const mode = context.options[0]?.mode ?? "src";
				const allowHandleMouse = Boolean(context.options[0]?.allowHandleMouse);
				const bannedSymbols = mode === "test" ? BANNED_TEST_SYMBOLS : BANNED_SRC_SYMBOLS;

				return {
					Identifier(node) {
						if (!bannedSymbols.has(node.name)) return;
						const parent = node.parent;
						if (parent?.type === "MemberExpression" && !parent.computed && parent.property === node) {
							return;
						}
						context.report({
							node,
							message: `do not reference fake-host or adapter backdoor symbol "${node.name}" (ADR-0006)`,
						});
					},
					MemberExpression(node) {
						const prop = getMemberPropertyName(node);
						if (!prop) return;
						if (prop === "hasOverlayEntries") {
							context.report({
								node,
								message: "do not access .hasOverlayEntries; use hasBlockingModalOverlay(tui) from src/shared/modal-card.ts",
							});
						} else if (mode === "test" && prop === "overlayStack") {
							context.report({
								node,
								message: "do not access private .overlayStack in tests (use hasBlockingModalOverlay(tui) or terminal screen assertions)",
							});
						}
					},
					CallExpression(node) {
						if (mode !== "test") return;
						const callee = unwrapExpression(node.callee);
						const prop = getMemberPropertyName(callee);
						if (prop === "asTui") {
							context.report({
								node,
								message: "do not call legacy .asTui() cast helper in tests (boot real InteractiveMode per ADR-0006)",
							});
						} else if (!allowHandleMouse && prop === "handleMouse") {
							context.report({
								node,
								message: "do not call component .handleMouse(...) directly in integration tests; drive SGR mouse input through VirtualTerminal / InteractiveHarness",
							});
						}
					},
					TSAsExpression(node) {
						if (mode === "test" && isDoubleCastNode(node) && isTuiTypeAnnotation(node.typeAnnotation)) {
							context.report({
								node,
								message: 'do not cast fake objects with "as unknown as TUI" in tests (boot real InteractiveMode per ADR-0006)',
							});
						}
					},
				};
			},
		},

		"standardized-close-glyph": {
			meta: { type: "problem", schema: [] },
			create(context) {
				return {
					Literal(node) {
						if (typeof node.value === "string" && node.value.includes("\u2715")) {
							context.report({
								node,
								message: 'use standardized close glyph "×" ("[×]") instead of "✕"',
							});
						}
					},
					TemplateElement(node) {
						if (node.value?.cooked?.includes("\u2715") || node.value?.raw?.includes("\u2715")) {
							context.report({
								node,
								message: 'use standardized close glyph "×" ("[×]") instead of "✕"',
							});
						}
					},
				};
			},
		},

		"domain-naming": {
			meta: { type: "problem", schema: [] },
			create(context) {
				return {
					Program(node) {
						const file = String(context.filename ?? "").replaceAll("\\", "/");
						const relMatch = /(?:^|\/)((?:src|tests)\/.+)$/.exec(file);
						const rel = relMatch ? relMatch[1] : file;
						if (/grok/i.test(rel)) {
							context.report({
								node,
								message: "use neutral domain naming from GLOSSARY.md instead of vendor file names",
							});
						}
					},
					VariableDeclarator(node) {
						if (node.id?.type !== "Identifier" || node.id.name !== "DISPLAY_STYLES") return;
						const init = unwrapExpression(node.init);
						const arr = init?.type === "TSAsExpression" ? unwrapExpression(init.expression) : init;
						if (arr?.type !== "ArrayExpression") return;
						for (const el of arr.elements) {
							if (el?.type === "Literal" && typeof el.value === "string" && /^grok$/i.test(el.value)) {
								context.report({
									node: el,
									message: "DISPLAY_STYLES must use neutral Tool Density naming",
								});
							}
						}
					},
				};
			},
		},

		"comment-discipline": {
			meta: {
				type: "problem",
				schema: [
					{
						type: "object",
						properties: {
							maxLineComments: { type: "integer", minimum: 0 },
							maxCyrillicComments: { type: "integer", minimum: 0 },
						},
						additionalProperties: false,
					},
				],
			},
			create(context) {
				const maxLineComments = context.options[0]?.maxLineComments ?? 0;
				const maxCyrillicComments = context.options[0]?.maxCyrillicComments ?? 0;
				return {
					Program() {
						const comments = context.sourceCode?.getAllComments?.() ?? [];
						const lineComments = [];
						const cyrillicComments = [];
						for (const c of comments) {
							if (/\b(?:oxlint|eslint)-disable\b|\bbiome-ignore\b/i.test(c.value)) {
								context.report({
									loc: c.loc,
									message: "inline linter suppression comments are prohibited (ADR-0010)",
								});
							}
							if (/jscpd:ignore-(?:start|end)/i.test(c.value)) {
								context.report({
									loc: c.loc,
									message: "suppressing duplication via jscpd:ignore-start/end is prohibited",
								});
							}
							if (c.type === "Line") {
								lineComments.push(c);
							}
							if (/[А-Яа-яЁё]/u.test(c.value)) {
								cyrillicComments.push(c);
							}
						}
						if (lineComments.length > maxLineComments) {
							for (const c of lineComments.slice(maxLineComments)) {
								context.report({
									loc: c.loc,
									message: `use block comments /* ... */ or /** ... */ instead of single-line // (${lineComments.length} > ${maxLineComments})`,
								});
							}
						}
						if (cyrillicComments.length > maxCyrillicComments) {
							for (const c of cyrillicComments.slice(maxCyrillicComments)) {
								context.report({
									loc: c.loc,
									message: `write comments in English instead of Cyrillic (${cyrillicComments.length} > ${maxCyrillicComments})`,
								});
							}
						}
					},
				};
			},
		},

		"no-uncaught-void-promise": {
			meta: { type: "problem", schema: [] },
			create(context) {
				return {
					UnaryExpression(node) {
						if (node.operator !== "void") return;
						let cur = unwrapExpression(node.argument);
						let sawPromiseChain = false;
						let hasCatch = false;
						while (cur && cur.type === "CallExpression") {
							const callee = unwrapExpression(cur.callee);
							const prop = getMemberPropertyName(callee);
							if (prop === "then") {
								sawPromiseChain = true;
								const rejectArg = unwrapExpression(cur.arguments?.[1]);
								if (
									rejectArg &&
									!(rejectArg.type === "Identifier" && rejectArg.name === "undefined")
								) {
									hasCatch = true;
								}
							} else if (prop === "finally") {
								sawPromiseChain = true;
							} else if (prop === "catch") {
								sawPromiseChain = true;
								hasCatch = true;
							} else {
								break;
							}
							cur =
								callee?.type === "MemberExpression"
									? unwrapExpression(callee.object)
									: null;
						}
						if (sawPromiseChain && !hasCatch) {
							context.report({
								node,
								message:
									'detached "void ...then/finally()" promise chain must attach .catch(...) so rejections never go unhandled',
							});
						}
					},
				};
			},
		},

		"core-ui-boundary": {
			meta: { type: "problem", schema: [] },
			create(context) {
				const rawFile = String(context.filename ?? "").replaceAll("\\", "/");
				const match = /(?:^|\/)src\/features\/[^/]+\/([^/]+)\.ts$/u.exec(rawFile);
				const stem = match?.[1] ?? "";
				const isPureOrRuntimeStem =
					Boolean(stem) &&
					!stem.endsWith("-card") &&
					/(?:core|reducer|^runner$|^batch(?:-runner)?$|^background(?:$|-))/u.test(stem);
				const forbidsPiTui =
					Boolean(stem) &&
					/(?:reducer|^runner$|^batch(?:-runner)?$|^background(?:$|-)|^profiles$)/u.test(stem);

				if (!isPureOrRuntimeStem && !forbidsPiTui) {
					return {};
				}

				return {
					ImportDeclaration(node) {
						const source = typeof node.source?.value === "string" ? node.source.value : "";
						if (!source) return;
						if (
							isPureOrRuntimeStem &&
							/^\.\.?\/.*(?:card|modal|overlay|popup|view)(?:\.ts)?$/u.test(source)
						) {
							context.report({
								node,
								message:
									"pure core and runtime feature modules must not import sibling TUI adapter modules (ADR-0010)",
							});
						} else if (forbidsPiTui && source === "@earendil-works/pi-tui") {
							context.report({
								node,
								message:
									"non-UI feature runtime/state modules must not import @earendil-works/pi-tui (ADR-0010)",
							});
						}
					},
				};
			},
		},

		"self-rendered-tool-exposure": {
			meta: { type: "problem", schema: [] },
			create(context) {
				function getObjectPropertyLiteral(objExpr, propName) {
					for (const prop of objExpr.properties ?? []) {
						if (prop?.type !== "Property") continue;
						const keyName =
							!prop.computed && prop.key?.type === "Identifier"
								? prop.key.name
								: prop.key?.type === "Literal" && typeof prop.key.value === "string"
									? prop.key.value
									: null;
						if (keyName !== propName) continue;
						const val = unwrapExpression(prop.value);
						return {
							prop,
							literal: val?.type === "Literal" && typeof val.value === "string" ? val.value : null,
						};
					}
					return null;
				}

				return {
					CallExpression(node) {
						const callee = unwrapExpression(node.callee);
						if (getMemberPropertyName(callee) !== "registerTool") return;
						const configArg = unwrapExpression(node.arguments?.[0]);
						if (!configArg || configArg.type !== "ObjectExpression") return;
						const renderShell = getObjectPropertyLiteral(configArg, "renderShell");
						if (renderShell?.literal !== "self") return;
						const exposure = getObjectPropertyLiteral(configArg, "exposure");
						if (exposure?.literal !== "model-only") {
							context.report({
								node: renderShell.prop,
								message:
									'registerTool with renderShell: "self" must declare exposure: "model-only" so codemode does not swallow custom transcript cards',
							});
						}
					},
				};
			},
		},

		"no-fresh-empty-render-lines": {
			meta: { type: "problem", schema: [] },
			create(context) {
				const message =
					"do not return a fresh empty array literal [] from render() or a render hook; return EMPTY_RENDER_LINES (src/shared/ansi.ts) or a shared module-level constant for referential cache hits (ADR-0008)";
				return {
					ReturnStatement(node) {
						if (!node.argument) return;
						const fn = findNearestEnclosingFunction(node);
						if (!fn || !isRenderBoundaryFunction(fn)) return;
						const found = [];
						collectReturnedEmptyArrayLiterals(node.argument, found);
						for (const emptyArr of found) {
							context.report({ node: emptyArr, message });
						}
					},
					ArrowFunctionExpression(node) {
						if (!node.body || node.body.type === "BlockStatement") return;
						if (!isRenderBoundaryFunction(node)) return;
						const found = [];
						collectReturnedEmptyArrayLiterals(node.body, found);
						for (const emptyArr of found) {
							context.report({ node: emptyArr, message });
						}
					},
				};
			},
		},

		"max-code-line-length": {
			meta: {
				type: "suggestion",
				schema: [
					{
						type: "object",
						properties: {
							max: { type: "integer", minimum: 60 },
							tabWidth: { type: "integer", minimum: 1 },
							maxViolations: { type: "integer", minimum: 0 },
						},
						additionalProperties: false,
					},
				],
			},
			create(context) {
				const max = context.options[0]?.max ?? 140;
				const tabWidth = context.options[0]?.tabWidth ?? 2;
				const maxViolations = context.options[0]?.maxViolations ?? 0;
				const tabSpaces = " ".repeat(tabWidth);

				return {
					Program() {
						const lines = context.sourceCode?.lines ?? [];
						const violations = [];
						for (let idx = 0; idx < lines.length; idx += 1) {
							const line = lines[idx];
							const trimmed = line.trim();
							if (
								!trimmed ||
								trimmed.startsWith("/*") ||
								trimmed.startsWith("*") ||
								trimmed.startsWith("import ")
							) {
								continue;
							}
							if (/https?:\/\//u.test(trimmed)) continue;
							if (/\/.+\/[dgimsuvy]*\s*[;,]?$/u.test(trimmed)) continue;
							if (/["'`][^"'`]{40,}["'`]/u.test(trimmed)) continue;
							const width = line.replaceAll("\t", tabSpaces).length;
							if (width > max) {
								violations.push({ lineNumber: idx + 1, rawLength: line.length, width });
							}
						}
						if (violations.length > maxViolations) {
							for (const v of violations.slice(maxViolations)) {
								context.report({
									loc: {
										start: { line: v.lineNumber, column: 0 },
										end: { line: v.lineNumber, column: v.rawLength },
									},
									message: `code line length ${v.width} exceeds ${max} (${violations.length} > ${maxViolations}); split expressions instead of packing lines to fit eslint/max-lines`,
								});
							}
						}
					},
				};
			},
		},
	},
};
