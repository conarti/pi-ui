/* Shared ESTree lexical scope and binding-cell utilities for local oxlint rules */

/**
 * Collects all bound identifier names from an ESTree binding pattern.
 * Accepts either a Set (via .add) or an Array (via .push); returns a new Set when omitted.
 */
export function collectPatternBoundNames(patternNode, out = new Set()) {
	if (!patternNode) return out;
	const addName = typeof out.add === "function" ? (name) => out.add(name) : (name) => out.push(name);
	const visit = (node) => {
		if (!node) return;
		switch (node.type) {
			case "Identifier":
				addName(node.name);
				return;
			case "ObjectPattern":
				for (const prop of node.properties ?? []) {
					if (prop?.type === "RestElement") {
						visit(prop.argument);
					} else if (prop?.type === "Property") {
						visit(prop.value);
					} else {
						visit(prop);
					}
				}
				return;
			case "ArrayPattern":
				for (const elem of node.elements ?? []) {
					if (elem) visit(elem);
				}
				return;
			case "AssignmentPattern":
				visit(node.left);
				return;
			case "RestElement":
				visit(node.argument);
				return;
			case "TSParameterProperty":
				visit(node.parameter);
				return;
			default:
				return;
		}
	};
	visit(patternNode);
	return out;
}

/**
 * Creates a lexical scope and mutable binding-cell tracker for ESTree AST traversals.
 * Pre-binds block-scoped declarations and hoisted `var` bindings on scope entry so
 * forward-shadowed references resolve to their innermost lexical binding cell.
 */
export function createLexicalScopeTracker() {
	const scopeStack = [];
	const deferredChecks = [];
	const activeSwitchCaseScopes = new WeakSet();

	const pushScope = (isFunctionLike = false) => {
		scopeStack.push({ bindings: new Map(), isFunctionLike });
	};

	const popScope = () => {
		scopeStack.pop();
	};

	const ensureCell = (scope, name) => {
		let cell = scope.bindings.get(name);
		if (!cell) {
			cell = { tracked: false, invalidated: false };
			scope.bindings.set(name, cell);
		}
		return cell;
	};

	const preBindName = (name) => {
		if (scopeStack.length > 0) {
			ensureCell(scopeStack[scopeStack.length - 1], name);
		}
	};

	const preBindPattern = (pattern) => {
		for (const name of collectPatternBoundNames(pattern)) {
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

	const bindCurrentUntracked = (name) => {
		if (scopeStack.length === 0) return;
		const cell = ensureCell(scopeStack[scopeStack.length - 1], name);
		cell.tracked = false;
		cell.invalidated = true;
	};

	const bindPatternUntracked = (pattern) => {
		for (const name of collectPatternBoundNames(pattern)) {
			bindCurrentUntracked(name);
		}
	};

	const bindVarUntracked = (name) => {
		bindCurrentUntracked(name);
		for (let i = scopeStack.length - 1; i >= 0; i -= 1) {
			if (scopeStack[i].isFunctionLike) {
				const cell = ensureCell(scopeStack[i], name);
				cell.tracked = false;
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
				node !== root &&
				(node.type === "FunctionDeclaration" ||
					node.type === "FunctionExpression" ||
					node.type === "ArrowFunctionExpression" ||
					node.type === "StaticBlock" ||
					node.type === "TSModuleBlock")
			) {
				return;
			}
			if (node.type === "VariableDeclaration" && node.kind === "var") {
				for (const decl of node.declarations ?? []) {
					bindPatternUntracked(decl.id);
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

	const resolveCell = (name) => {
		for (let i = scopeStack.length - 1; i >= 0; i -= 1) {
			const cell = scopeStack[i].bindings.get(name);
			if (cell) return cell;
		}
		return null;
	};

	const markTrackedConst = (name) => {
		if (scopeStack.length === 0) return;
		const cell = ensureCell(scopeStack[scopeStack.length - 1], name);
		if (!cell.invalidated) {
			cell.tracked = true;
		}
	};

	const setCurrentBindingTracked = (name, tracked) => {
		if (scopeStack.length === 0) return;
		const cell = ensureCell(scopeStack[scopeStack.length - 1], name);
		cell.tracked = Boolean(tracked);
	};

	const setResolvedBindingTracked = (name, tracked) => {
		const cell = resolveCell(name);
		if (cell) {
			cell.tracked = Boolean(tracked);
			return;
		}
		if (tracked && scopeStack.length > 0) {
			const created = ensureCell(scopeStack[scopeStack.length - 1], name);
			created.tracked = true;
		}
	};

	const invalidateBinding = (name) => {
		const cell = resolveCell(name);
		if (cell) {
			cell.tracked = false;
			cell.invalidated = true;
		}
	};

	const deferCheck = (fn) => {
		deferredChecks.push(fn);
	};

	const createScopeVisitors = () => ({
		Program(node) {
			pushScope(true);
			for (const stmt of node.body ?? []) {
				preBindStatement(stmt);
			}
			preBindHoistedVars(node);
		},
		"Program:exit"() {
			for (const check of deferredChecks) {
				check();
			}
			popScope();
		},

		BlockStatement(node) {
			const isFunctionBody =
				(node.parent?.type === "FunctionDeclaration" ||
					node.parent?.type === "FunctionExpression" ||
					node.parent?.type === "ArrowFunctionExpression") &&
				node.parent.body === node;
			pushScope(isFunctionBody);
			for (const stmt of node.body ?? []) {
				preBindStatement(stmt);
			}
			if (isFunctionBody) {
				preBindHoistedVars(node);
			}
		},
		"BlockStatement:exit": popScope,

		StaticBlock(node) {
			pushScope(true);
			for (const stmt of node.body ?? []) {
				preBindStatement(stmt);
			}
			preBindHoistedVars(node);
		},
		"StaticBlock:exit": popScope,

		TSModuleBlock(node) {
			pushScope(true);
			for (const stmt of node.body ?? []) {
				preBindStatement(stmt);
			}
			preBindHoistedVars(node);
		},
		"TSModuleBlock:exit": popScope,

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

		SwitchCase(node) {
			const parentSwitch = node.parent;
			if (
				parentSwitch?.type === "SwitchStatement" &&
				!activeSwitchCaseScopes.has(parentSwitch)
			) {
				activeSwitchCaseScopes.add(parentSwitch);
				pushScope(false);
				for (const switchCase of parentSwitch.cases ?? []) {
					for (const stmt of switchCase.consequent ?? []) {
						preBindStatement(stmt);
					}
				}
			}
		},
		"SwitchStatement:exit"(node) {
			if (activeSwitchCaseScopes.has(node)) {
				activeSwitchCaseScopes.delete(node);
				popScope();
			}
		},

		FunctionDeclaration(node) {
			if (node.id?.type === "Identifier") {
				bindCurrentUntracked(node.id.name);
			}
			pushScope(false);
			for (const param of node.params ?? []) {
				bindPatternUntracked(param);
			}
		},
		"FunctionDeclaration:exit": popScope,

		FunctionExpression(node) {
			pushScope(false);
			if (node.id?.type === "Identifier") {
				bindCurrentUntracked(node.id.name);
			}
			for (const param of node.params ?? []) {
				bindPatternUntracked(param);
			}
		},
		"FunctionExpression:exit": popScope,

		ArrowFunctionExpression(node) {
			pushScope(false);
			for (const param of node.params ?? []) {
				bindPatternUntracked(param);
			}
		},
		"ArrowFunctionExpression:exit": popScope,

		CatchClause(node) {
			pushScope(false);
			if (node.param) {
				bindPatternUntracked(node.param);
			}
		},
		"CatchClause:exit": popScope,

		ClassDeclaration(node) {
			if (node.id?.type === "Identifier") {
				bindCurrentUntracked(node.id.name);
			}
		},

		ImportDeclaration(node) {
			for (const spec of node.specifiers ?? []) {
				if (spec.local?.type === "Identifier") {
					bindCurrentUntracked(spec.local.name);
				}
			}
		},
	});

	return {
		resolveCell,
		markTrackedConst,
		setCurrentBindingTracked,
		setResolvedBindingTracked,
		bindCurrentUntracked,
		bindPatternUntracked,
		bindVarUntracked,
		invalidateBinding,
		deferCheck,
		createScopeVisitors,
	};
}
