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
			cur.type === "ChainExpression" ||
			cur.type === "TSAsExpression" ||
			cur.type === "TSSatisfiesExpression" ||
			cur.type === "TSNonNullExpression")
	) {
		cur = cur.expression;
	}
	return cur;
}

const RAW_SESSION_HISTORY_METHODS = new Set(["getEntries", "getBranch"]);
const HOST_RUNTIME_ACQUIRERS = new Set(["getActiveHostRuntime", "acquireHostRuntime"]);

function getStaticStringValue(node) {
	const unwrapped = unwrapTypeAndParens(node);
	if (!unwrapped) return null;
	if (unwrapped.type === "Literal" && typeof unwrapped.value === "string") {
		return unwrapped.value;
	}
	if (
		unwrapped.type === "TemplateLiteral" &&
		unwrapped.expressions?.length === 0 &&
		unwrapped.quasis?.length === 1
	) {
		return unwrapped.quasis[0].value?.cooked ?? null;
	}
	return null;
}

function isHostRuntimeAcquirerExpr(node) {
	let cur = unwrapTypeAndParens(node);
	while (cur && cur.type === "AwaitExpression") {
		cur = unwrapTypeAndParens(cur.argument);
	}
	if (!cur || cur.type !== "CallExpression") return false;
	return HOST_RUNTIME_ACQUIRERS.has(getCalleeName(cur));
}

function isTurnSessionFile(filename) {
	const normalized = String(filename ?? "").replace(/\\/g, "/");
	return normalized === "src/shared/turn-session.ts" || normalized.endsWith("/src/shared/turn-session.ts");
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

function getObjectPropertyKeyName(node) {
	if (!node) return null;
	if (!node.computed && node.key?.type === "Identifier") return node.key.name;
	if (node.key?.type === "Literal" && typeof node.key.value === "string") return node.key.value;
	return null;
}

function getToolRenderBoundaryInfo(fnNode) {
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
	if (
		!parent ||
		(parent.type !== "Property" && parent.type !== "MethodDefinition") ||
		parent.kind === "get" ||
		parent.kind === "set" ||
		parent.value !== child
	) {
		return null;
	}
	const hookName = getObjectPropertyKeyName(parent);
	const paramIdx = hookName === "renderCall" ? 2 : hookName === "renderResult" ? 3 : -1;
	if (paramIdx === -1) return null;

	let rawParam = fnNode.params?.[paramIdx];
	if (rawParam?.type === "AssignmentPattern") rawParam = rawParam.left;
	const tainted = new Set();
	if (rawParam?.type === "Identifier") {
		tainted.add(rawParam.name);
	} else if (rawParam?.type === "ObjectPattern") {
		for (const prop of rawParam.properties ?? []) {
			if (prop?.type === "RestElement" && prop.argument?.type === "Identifier") {
				tainted.add(prop.argument.name);
			}
		}
	}
	return tainted.size > 0 ? { hookName, tainted } : null;
}

function objectClearsLastComponentAfter(objNode, spreadNode) {
	let afterSpread = false;
	for (const prop of objNode.properties ?? []) {
		if (prop === spreadNode) {
			afterSpread = true;
			continue;
		}
		if (!afterSpread || prop?.type !== "Property") continue;
		if (getObjectPropertyKeyName(prop) !== "lastComponent") continue;
		const val = unwrapTypeAndParens(prop.value);
		if (
			(val?.type === "Identifier" && val.name === "undefined") ||
			(val?.type === "UnaryExpression" && val.operator === "void")
		) {
			return true;
		}
	}
	return false;
}

function isTaintedContextExpression(exprNode, tainted) {
	const cur = unwrapTypeAndParens(exprNode);
	if (!cur) return false;
	if (cur.type === "CallExpression" && getCalleeName(cur) === "detachLastComponent") {
		return false;
	}
	if (cur.type === "Identifier") {
		return tainted.has(cur.name);
	}
	if (cur.type === "ObjectExpression") {
		for (const prop of cur.properties ?? []) {
			if (prop?.type !== "SpreadElement") continue;
			const arg = unwrapTypeAndParens(prop.argument);
			if (
				arg?.type === "Identifier" &&
				tainted.has(arg.name) &&
				!objectClearsLastComponentAfter(cur, prop)
			) {
				return true;
			}
		}
	}
	return false;
}

function collectPatternBoundNames(patternNode, out) {
	if (!patternNode) return;
	if (patternNode.type === "Identifier") {
		out.add(patternNode.name);
	} else if (patternNode.type === "AssignmentPattern") {
		collectPatternBoundNames(patternNode.left, out);
	} else if (patternNode.type === "RestElement") {
		collectPatternBoundNames(patternNode.argument, out);
	} else if (patternNode.type === "ObjectPattern") {
		for (const prop of patternNode.properties ?? []) {
			if (prop?.type === "Property") collectPatternBoundNames(prop.value, out);
			else collectPatternBoundNames(prop, out);
		}
	} else if (patternNode.type === "ArrayPattern") {
		for (const el of patternNode.elements ?? []) collectPatternBoundNames(el, out);
	}
}

const TS_RUNTIME_EXPRESSION_WRAPPERS = new Set([
	"TSAsExpression",
	"TSSatisfiesExpression",
	"TSNonNullExpression",
	"TSTypeAssertion",
	"TSInstantiationExpression",
]);

function isRuntimeIdentifierReference(idNode, boundaryFn) {
	const parent = idNode.parent;
	if (!parent) return false;
	if (parent.type === "MemberExpression" && !parent.computed && parent.property === idNode) {
		return false;
	}
	if (
		(parent.type === "Property" ||
			parent.type === "MethodDefinition" ||
			parent.type === "PropertyDefinition") &&
		!parent.computed &&
		parent.key === idNode &&
		(!parent.shorthand || parent.value !== idNode)
	) {
		return false;
	}
	if (
		(parent.type === "FunctionDeclaration" ||
			parent.type === "FunctionExpression" ||
			parent.type === "ClassDeclaration" ||
			parent.type === "ClassExpression" ||
			parent.type === "LabeledStatement" ||
			parent.type === "BreakStatement" ||
			parent.type === "ContinueStatement") &&
		(parent.id === idNode || parent.label === idNode)
	) {
		return false;
	}

	let cur = idNode;
	let anc = parent;
	while (anc && anc !== boundaryFn) {
		if (anc.type === "VariableDeclarator" && anc.id === cur) return false;
		if (anc.type === "AssignmentPattern" && anc.left === cur) return false;
		if (
			(anc.type === "FunctionExpression" ||
				anc.type === "ArrowFunctionExpression" ||
				anc.type === "FunctionDeclaration") &&
			anc.params?.includes(cur)
		) {
			return false;
		}
		if (
			(anc.type === "TSAsExpression" ||
				anc.type === "TSSatisfiesExpression" ||
				anc.type === "TSTypeAssertion") &&
			anc.typeAnnotation === cur
		) {
			return false;
		}
		if (anc.type.startsWith("TS") && !TS_RUNTIME_EXPRESSION_WRAPPERS.has(anc.type)) {
			return false;
		}
		cur = anc;
		anc = anc.parent;
	}
	if (anc === boundaryFn && boundaryFn.params?.includes(cur)) return false;

	let fnCur = findNearestEnclosingFunction(idNode);
	while (fnCur && fnCur !== boundaryFn) {
		const shadowed = new Set();
		for (const p of fnCur.params ?? []) collectPatternBoundNames(p, shadowed);
		if (fnCur.body?.type === "BlockStatement") {
			for (const stmt of fnCur.body.body ?? []) {
				if (stmt?.type === "VariableDeclaration") {
					for (const decl of stmt.declarations ?? []) collectPatternBoundNames(decl.id, shadowed);
				} else if (stmt?.type === "FunctionDeclaration" && stmt.id?.type === "Identifier") {
					shadowed.add(stmt.id.name);
				}
			}
		}
		if (shadowed.has(idNode.name)) return false;
		fnCur = findNearestEnclosingFunction(fnCur);
	}
	return true;
}

function isSafeTopLevelContextUse(idNode) {
	let topExpr = idNode;
	while (
		topExpr.parent &&
		(topExpr.parent.type === "ParenthesizedExpression" ||
			(TS_RUNTIME_EXPRESSION_WRAPPERS.has(topExpr.parent.type) &&
				topExpr.parent.expression === topExpr))
	) {
		topExpr = topExpr.parent;
	}
	const parent = topExpr.parent;
	if (!parent) return false;
	if (parent.type === "MemberExpression" && parent.object === topExpr) return true;
	if (
		parent.type === "CallExpression" &&
		parent.arguments?.includes(topExpr) &&
		getCalleeName(parent) === "detachLastComponent"
	) {
		return true;
	}
	if (
		parent.type === "SpreadElement" &&
		parent.parent?.type === "ObjectExpression" &&
		objectClearsLastComponentAfter(parent.parent, parent)
	) {
		return true;
	}
	if (
		parent.type === "VariableDeclarator" &&
		parent.init === topExpr &&
		parent.id?.type === "Identifier"
	) {
		return true;
	}
	if (parent.type === "UnaryExpression" && (parent.operator === "!" || parent.operator === "typeof")) {
		return true;
	}
	if (parent.type === "BinaryExpression" && ["==", "!=", "===", "!=="].includes(parent.operator)) {
		return true;
	}
	if (parent.type === "ConditionalExpression" && parent.test === topExpr) return true;
	if (parent.type === "LogicalExpression" && parent.left === topExpr && parent.operator === "&&") {
		return true;
	}
	return false;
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

		"no-tool-render-context-closure": {
			meta: { type: "problem", schema: [] },
			create(context) {
				const activeStack = [];

				function enterFunction(fnNode) {
					const info = getToolRenderBoundaryInfo(fnNode);
					if (info) {
						activeStack.push({ fnNode, hookName: info.hookName, tainted: info.tainted });
					}
				}

				function exitFunction(fnNode) {
					if (activeStack.length > 0 && activeStack[activeStack.length - 1].fnNode === fnNode) {
						activeStack.pop();
					}
				}

				return {
					FunctionExpression: enterFunction,
					ArrowFunctionExpression: enterFunction,
					"FunctionExpression:exit": exitFunction,
					"ArrowFunctionExpression:exit": exitFunction,

					VariableDeclarator(node) {
						if (activeStack.length === 0) return;
						const active = activeStack[activeStack.length - 1];
						if (findNearestEnclosingFunction(node) !== active.fnNode) return;
						if (node.id?.type === "Identifier" && isTaintedContextExpression(node.init, active.tainted)) {
							active.tainted.add(node.id.name);
						}
					},

					Identifier(node) {
						if (activeStack.length === 0) return;
						const active = activeStack[activeStack.length - 1];
						if (!active.tainted.has(node.name)) return;
						if (!isRuntimeIdentifierReference(node, active.fnNode)) return;

						const enclosingFn = findNearestEnclosingFunction(node);
						if (enclosingFn !== active.fnNode) {
							context.report({
								node,
								message: `do not capture ToolRenderContext "${node.name}" inside a nested function in ${active.hookName}; V8 shared closure contexts pin lastComponent and leak an O(N^2) component chain — call detachLastComponent() or hoist scalar fields first (ADR-0010)`,
							});
							return;
						}

						if (!isSafeTopLevelContextUse(node)) {
							context.report({
								node,
								message: `do not pass or spread raw ToolRenderContext "${node.name}" in ${active.hookName} without stripping lastComponent via detachLastComponent() or { ...${node.name}, lastComponent: undefined } (ADR-0010)`,
							});
						}
					},
				};
			},
		},

		"no-raw-session-history-clone": {
			meta: { type: "problem", schema: [] },
			create(context) {
				if (isTurnSessionFile(context.filename)) {
					return {};
				}
				return {
					CallExpression(node) {
						const callee = unwrapTypeAndParens(node.callee);
						if (!callee || callee.type !== "MemberExpression") return;
						const propName = getMemberPropertyName(callee);
						if (propName && RAW_SESSION_HISTORY_METHODS.has(propName)) {
							context.report({
								node,
								message: `do not call .${propName}() directly in src/; use readSessionEntriesSnapshot() or readSessionBranchSnapshot() from src/shared/turn-session.ts`,
							});
							return;
						}
						if (propName === "get") {
							const obj = unwrapTypeAndParens(callee.object);
							if (obj?.type === "Identifier" && obj.name === "Reflect") {
								const key = getStaticStringValue(node.arguments?.[1]);
								if (key && RAW_SESSION_HISTORY_METHODS.has(key)) {
									context.report({
										node,
										message: `do not access "${key}" via Reflect.get() in src/; use readSessionEntriesSnapshot() or readSessionBranchSnapshot() from src/shared/turn-session.ts`,
									});
								}
							}
						}
					},
				};
			},
		},

		"no-unmemoized-fullscreen-probe": {
			meta: { type: "problem", schema: [] },
			create(context) {
				const scopeStack = [];
				const pushScope = () => scopeStack.push(new Set());
				const popScope = () => scopeStack.pop();
				const markRuntimeVar = (name) => {
					if (scopeStack.length > 0) {
						scopeStack[scopeStack.length - 1].add(name);
					}
				};
				const isRuntimeVar = (name) => {
					for (let i = scopeStack.length - 1; i >= 0; i -= 1) {
						if (scopeStack[i].has(name)) return true;
					}
					return false;
				};
				const message =
					"do not read .isFullscreen directly on getActiveHostRuntime() / acquireHostRuntime() in src/features/; use isActiveHostFullscreen() or getRenderPassContext() from src/shared/host-runtime.ts";

				return {
					Program: pushScope,
					"Program:exit": popScope,
					BlockStatement: pushScope,
					"BlockStatement:exit": popScope,
					FunctionDeclaration: pushScope,
					"FunctionDeclaration:exit": popScope,
					FunctionExpression: pushScope,
					"FunctionExpression:exit": popScope,
					ArrowFunctionExpression: pushScope,
					"ArrowFunctionExpression:exit": popScope,

					VariableDeclarator(node) {
						if (node.id?.type === "Identifier" && isHostRuntimeAcquirerExpr(node.init)) {
							markRuntimeVar(node.id.name);
						}
					},

					AssignmentExpression(node) {
						if (node.left?.type === "Identifier" && isHostRuntimeAcquirerExpr(node.right)) {
							markRuntimeVar(node.left.name);
						}
					},

					MemberExpression(node) {
						if (getMemberPropertyName(node) !== "isFullscreen") return;
						const obj = unwrapTypeAndParens(node.object);
						if (isHostRuntimeAcquirerExpr(obj) || (obj?.type === "Identifier" && isRuntimeVar(obj.name))) {
							context.report({ node, message });
						}
					},
				};
			},
		},

		"isolated-side-requests": {
			meta: { type: "problem", schema: [] },
			create(context) {
				const scopeStack = [];
				const deferredChecks = [];
				const pushScope = (isFunctionLike = false) => {
					scopeStack.push({ bindings: new Map(), isFunctionLike });
				};
				const popScope = () => {
					scopeStack.pop();
				};
				const ensureCell = (scope, name) => {
					let cell = scope.bindings.get(name);
					if (!cell) {
						cell = { safe: false, invalidated: false };
						scope.bindings.set(name, cell);
					}
					return cell;
				};
				const collectPatternIdentifiers = (pattern, out) => {
					if (!pattern) return;
					switch (pattern.type) {
						case "Identifier":
							out.push(pattern.name);
							return;
						case "ObjectPattern":
							for (const prop of pattern.properties ?? []) {
								if (prop.type === "RestElement") {
									collectPatternIdentifiers(prop.argument, out);
								} else {
									collectPatternIdentifiers(prop.value, out);
								}
							}
							return;
						case "ArrayPattern":
							for (const elem of pattern.elements ?? []) {
								if (elem) collectPatternIdentifiers(elem, out);
							}
							return;
						case "AssignmentPattern":
							collectPatternIdentifiers(pattern.left, out);
							return;
						case "RestElement":
							collectPatternIdentifiers(pattern.argument, out);
							return;
						case "TSParameterProperty":
							collectPatternIdentifiers(pattern.parameter, out);
							return;
						default:
							return;
					}
				};
				const preBindName = (name) => {
					if (scopeStack.length > 0) {
						ensureCell(scopeStack[scopeStack.length - 1], name);
					}
				};
				const preBindPattern = (pattern) => {
					const names = [];
					collectPatternIdentifiers(pattern, names);
					for (const name of names) {
						preBindName(name);
					}
				};
				const preBindStatement = (stmt) => {
					if (!stmt || typeof stmt !== "object") return;
					if (stmt.type === "ExportNamedDeclaration" && stmt.declaration) {
						preBindStatement(stmt.declaration);
						return;
					}
					if (stmt.type === "ExportDefaultDeclaration" && stmt.declaration) {
						if (
							(stmt.declaration.type === "FunctionDeclaration" ||
								stmt.declaration.type === "ClassDeclaration") &&
							stmt.declaration.id?.type === "Identifier"
						) {
							preBindName(stmt.declaration.id.name);
						}
						return;
					}
					if (stmt.type === "VariableDeclaration" && stmt.kind !== "var") {
						for (const decl of stmt.declarations ?? []) {
							preBindPattern(decl.id);
						}
						return;
					}
					if (
						(stmt.type === "FunctionDeclaration" || stmt.type === "ClassDeclaration") &&
						stmt.id?.type === "Identifier"
					) {
						preBindName(stmt.id.name);
						return;
					}
					if (stmt.type === "ImportDeclaration") {
						for (const spec of stmt.specifiers ?? []) {
							if (spec.local?.type === "Identifier") {
								preBindName(spec.local.name);
							}
						}
					}
				};
				const bindInCurrentScope = (name, isSafe) => {
					if (scopeStack.length === 0) return;
					const cell = ensureCell(scopeStack[scopeStack.length - 1], name);
					if (isSafe) {
						if (!cell.invalidated) {
							cell.safe = true;
						}
					} else {
						cell.safe = false;
						cell.invalidated = true;
					}
				};
				const bindPatternUnsafe = (pattern) => {
					const names = [];
					collectPatternIdentifiers(pattern, names);
					for (const name of names) {
						bindInCurrentScope(name, false);
					}
				};
				const bindVarUnsafe = (name) => {
					bindInCurrentScope(name, false);
					for (let i = scopeStack.length - 1; i >= 0; i -= 1) {
						if (scopeStack[i].isFunctionLike) {
							const cell = ensureCell(scopeStack[i], name);
							cell.safe = false;
							cell.invalidated = true;
							return;
						}
					}
				};
				const preBindHoistedVars = (root) => {
					if (!root || typeof root !== "object") return;
					const visit = (node) => {
						if (!node || typeof node !== "object") return;
						if (
							node.type === "FunctionDeclaration" ||
							node.type === "FunctionExpression" ||
							node.type === "ArrowFunctionExpression"
						) {
							return;
						}
						if (node.type === "VariableDeclaration" && node.kind === "var") {
							for (const decl of node.declarations ?? []) {
								bindPatternUnsafe(decl.id);
							}
						}
						for (const key of Object.keys(node)) {
							if (key === "parent") continue;
							const val = node[key];
							if (Array.isArray(val)) {
								for (const item of val) {
									if (item && typeof item === "object" && typeof item.type === "string") {
										visit(item);
									}
								}
							} else if (val && typeof val === "object" && typeof val.type === "string") {
								visit(val);
							}
						}
					};
					visit(root);
				};
				const resolveBindingCell = (name) => {
					for (let i = scopeStack.length - 1; i >= 0; i -= 1) {
						const cell = scopeStack[i].bindings.get(name);
						if (cell) return cell;
					}
					return null;
				};
				const invalidateBinding = (name) => {
					const cell = resolveBindingCell(name);
					if (cell) {
						cell.safe = false;
						cell.invalidated = true;
					}
				};
				const invalidateExprRoots = (expr) => {
					const unwrapped = unwrapTypeAndParens(expr);
					if (!unwrapped) return;
					if (unwrapped.type === "Identifier") {
						invalidateBinding(unwrapped.name);
						return;
					}
					if (unwrapped.type === "ConditionalExpression") {
						invalidateExprRoots(unwrapped.consequent);
						invalidateExprRoots(unwrapped.alternate);
						return;
					}
					if (unwrapped.type === "LogicalExpression") {
						invalidateExprRoots(unwrapped.left);
						invalidateExprRoots(unwrapped.right);
						return;
					}
					if (unwrapped.type === "SequenceExpression") {
						for (const item of unwrapped.expressions ?? []) {
							invalidateExprRoots(item);
						}
					}
				};
				const invalidateArgList = (args, skipIndex = -1) => {
					for (let i = 0; i < (args?.length ?? 0); i += 1) {
						if (i === skipIndex) continue;
						const arg = args[i];
						if (!arg) continue;
						if (arg.type === "SpreadElement") {
							invalidateExprRoots(arg.argument);
						} else {
							invalidateExprRoots(arg);
						}
					}
				};
				const getRootIdentifierName = (expr) => {
					let cur = unwrapTypeAndParens(expr);
					while (cur && cur.type === "MemberExpression") {
						cur = unwrapTypeAndParens(cur.object);
					}
					return cur?.type === "Identifier" ? cur.name : null;
				};
				const isSideOptionsBuilderCall = (expr) => {
					const unwrapped = unwrapTypeAndParens(expr);
					return (
						unwrapped?.type === "CallExpression" &&
						unwrapTypeAndParens(unwrapped.callee)?.type === "Identifier" &&
						unwrapTypeAndParens(unwrapped.callee).name === "buildSideRequestStreamOptions"
					);
				};
				const isObjectAssignCallee = (callee) => {
					if (!callee || callee.type !== "MemberExpression") return false;
					if (getMemberPropertyName(callee) !== "assign") return false;
					const obj = unwrapTypeAndParens(callee.object);
					return obj?.type === "Identifier" && obj.name === "Object";
				};
				const isModelRegistryStreamCallee = (callee) => {
					if (!callee || callee.type !== "MemberExpression") return false;
					const propName = getMemberPropertyName(callee);
					if (propName === "streamSimple" || propName === "completeSimple") {
						return true;
					}
					if (propName === "stream" || propName === "complete") {
						const receiver = unwrapTypeAndParens(callee.object);
						return (
							(receiver?.type === "Identifier" && receiver.name === "modelRegistry") ||
							(receiver?.type === "MemberExpression" &&
								getMemberPropertyName(receiver) === "modelRegistry")
						);
					}
					return false;
				};
				const message =
					"build side LLM request options via buildSideRequestStreamOptions() from src/shared/side-request-options.ts so stateful conversation transports and message-thread continuations stay isolated (ADR-0010)";

				return {
					Program(node) {
						pushScope(true);
						for (const stmt of node.body ?? []) {
							preBindStatement(stmt);
						}
						preBindHoistedVars(node);
					},
					"Program:exit"() {
						for (const check of deferredChecks) {
							if (!check.cell || !check.cell.safe) {
								context.report({ node: check.node, message });
							}
						}
						popScope();
					},

					BlockStatement(node) {
						pushScope(false);
						for (const stmt of node.body ?? []) {
							preBindStatement(stmt);
						}
					},
					"BlockStatement:exit": popScope,

					ForStatement(node) {
						pushScope(false);
						if (node.init?.type === "VariableDeclaration" && node.init.kind !== "var") {
							for (const decl of node.init.declarations ?? []) {
								preBindPattern(decl.id);
							}
						}
					},
					"ForStatement:exit": popScope,

					ForInStatement(node) {
						pushScope(false);
						if (node.left?.type === "VariableDeclaration" && node.left.kind !== "var") {
							for (const decl of node.left.declarations ?? []) {
								preBindPattern(decl.id);
							}
						}
					},
					"ForInStatement:exit": popScope,

					ForOfStatement(node) {
						pushScope(false);
						if (node.left?.type === "VariableDeclaration" && node.left.kind !== "var") {
							for (const decl of node.left.declarations ?? []) {
								preBindPattern(decl.id);
							}
						}
					},
					"ForOfStatement:exit": popScope,

					SwitchStatement(node) {
						pushScope(false);
						for (const switchCase of node.cases ?? []) {
							for (const stmt of switchCase.consequent ?? []) {
								preBindStatement(stmt);
							}
						}
					},
					"SwitchStatement:exit": popScope,

					FunctionDeclaration(node) {
						if (node.id?.type === "Identifier") {
							bindInCurrentScope(node.id.name, false);
						}
						pushScope(true);
						for (const param of node.params ?? []) {
							bindPatternUnsafe(param);
						}
						preBindHoistedVars(node.body);
					},
					"FunctionDeclaration:exit": popScope,

					FunctionExpression(node) {
						pushScope(true);
						if (node.id?.type === "Identifier") {
							bindInCurrentScope(node.id.name, false);
						}
						for (const param of node.params ?? []) {
							bindPatternUnsafe(param);
						}
						preBindHoistedVars(node.body);
					},
					"FunctionExpression:exit": popScope,

					ArrowFunctionExpression(node) {
						pushScope(true);
						for (const param of node.params ?? []) {
							bindPatternUnsafe(param);
						}
						preBindHoistedVars(node.body);
					},
					"ArrowFunctionExpression:exit": popScope,

					CatchClause(node) {
						pushScope(false);
						if (node.param) {
							bindPatternUnsafe(node.param);
						}
					},
					"CatchClause:exit": popScope,

					ClassDeclaration(node) {
						if (node.id?.type === "Identifier") {
							bindInCurrentScope(node.id.name, false);
						}
					},

					ImportDeclaration(node) {
						for (const spec of node.specifiers ?? []) {
							if (spec.local?.type === "Identifier") {
								bindInCurrentScope(spec.local.name, false);
							}
						}
					},

					VariableDeclaration(node) {
						for (const decl of node.declarations ?? []) {
							if (
								node.kind === "const" &&
								decl.id?.type === "Identifier" &&
								isSideOptionsBuilderCall(decl.init)
							) {
								bindInCurrentScope(decl.id.name, true);
								continue;
							}
							if (decl.init) {
								invalidateExprRoots(decl.init);
							}
							const names = [];
							collectPatternIdentifiers(decl.id, names);
							for (const name of names) {
								if (node.kind === "var") {
									bindVarUnsafe(name);
								} else {
									bindInCurrentScope(name, false);
								}
							}
						}
					},

					AssignmentExpression(node) {
						invalidateExprRoots(node.right);
						const rootName = getRootIdentifierName(node.left);
						if (rootName) {
							invalidateBinding(rootName);
							return;
						}
						const names = [];
						collectPatternIdentifiers(node.left, names);
						for (const name of names) {
							invalidateBinding(name);
						}
					},

					ObjectExpression(node) {
						for (const prop of node.properties ?? []) {
							if (prop.type === "SpreadElement") {
								invalidateExprRoots(prop.argument);
							} else if (prop.type === "Property") {
								invalidateExprRoots(prop.value);
							}
						}
					},

					ArrayExpression(node) {
						for (const elem of node.elements ?? []) {
							if (!elem) continue;
							if (elem.type === "SpreadElement") {
								invalidateExprRoots(elem.argument);
							} else {
								invalidateExprRoots(elem);
							}
						}
					},

					ReturnStatement(node) {
						if (node.argument) {
							invalidateExprRoots(node.argument);
						}
					},

					YieldExpression(node) {
						if (node.argument) {
							invalidateExprRoots(node.argument);
						}
					},

					UpdateExpression(node) {
						const rootName = getRootIdentifierName(node.argument);
						if (rootName) invalidateBinding(rootName);
					},

					UnaryExpression(node) {
						if (node.operator !== "delete") return;
						const rootName = getRootIdentifierName(node.argument);
						if (rootName) invalidateBinding(rootName);
					},

					NewExpression(node) {
						invalidateArgList(node.arguments);
					},

					CallExpression(node) {
						const callee = unwrapTypeAndParens(node.callee);
						if (isObjectAssignCallee(callee)) {
							const targetName = getRootIdentifierName(node.arguments?.[0]);
							if (targetName) invalidateBinding(targetName);
							invalidateArgList(node.arguments);
							return;
						}
						if (!isModelRegistryStreamCallee(callee)) {
							invalidateArgList(node.arguments);
							return;
						}
						invalidateArgList(node.arguments, 2);
						const optionsArg = unwrapTypeAndParens(node.arguments?.[2]);
						if (isSideOptionsBuilderCall(optionsArg)) {
							return;
						}
						if (optionsArg?.type === "Identifier") {
							deferredChecks.push({ node, cell: resolveBindingCell(optionsArg.name) });
							return;
						}
						context.report({ node, message });
					},
				};
			},
		},
	},
};
