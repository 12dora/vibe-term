// shotgun-check.mjs (EasyUI 霰弹门禁独立版)
// easyui-version: 0.115.1
// body-sha256: f4f4f6db206f6db41a831b12940889e8ebc4077ea7a3387d690494125c576ddb
// 本文件由 EasyUI 的 scripts/build-shotgun-standalone.mjs 生成,请勿手改;升级时用 EasyUI 的 scripts/vendor-shotgun.sh 覆盖。
// 只依赖 node 内置模块;typescript 取运行目录(cwd)里宿主自己的。口径见 EasyUI docs/GATES.md「霰弹门禁」。
// ==== body ====
// scripts/shotgun-standalone.mjs
import { createHash as createHash3 } from "node:crypto";
import { existsSync as existsSync5, readFileSync as readFileSync4, realpathSync, writeFileSync as writeFileSync2 } from "node:fs";
import { createRequire } from "node:module";
import path5 from "node:path";
import process2 from "node:process";
import { fileURLToPath as fileURLToPath2, pathToFileURL } from "node:url";

// scripts/shotgun-cache.mjs
import { createHash as createHash2 } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

// scripts/shotgun-comments.mjs
var EXEMPT_MARK = "霰弹豁免";
var EXEMPTION = new RegExp(`${EXEMPT_MARK}[:：](.*)`);
var PLACEHOLDER_REASONS = /* @__PURE__ */ new Set(["", "<理由>", "<理由>。"]);
function commentBody(raw) {
  if (raw.startsWith("//")) return raw.slice(2);
  return raw.slice(2, -2).split("\n").map((line) => line.replace(/^\s*\*?/, "")).join("\n");
}
function parseExemptComment(raw) {
  const body = commentBody(raw);
  if (!body.includes(EXEMPT_MARK)) return null;
  const match = EXEMPTION.exec(body);
  if (!match) return body.trimStart().startsWith(EXEMPT_MARK) ? { error: "format" } : null;
  const reason = match[1].trim();
  return PLACEHOLDER_REASONS.has(reason) ? { error: "reason" } : { reason };
}
function jsxTextStarts(ts, sf) {
  const starts = /* @__PURE__ */ new Set();
  const visit2 = (node) => {
    if (ts.isJsxText(node)) starts.add(node.pos);
    node.forEachChild((child) => {
      visit2(child);
    });
  };
  visit2(sf);
  return starts;
}
function collectRanges(ts, sf, text) {
  const skip = jsxTextStarts(ts, sf);
  const ranges = /* @__PURE__ */ new Map();
  const scanAt = (pos) => {
    if (skip.has(pos)) return;
    for (const list of [ts.getLeadingCommentRanges(text, pos), ts.getTrailingCommentRanges(text, pos)]) {
      for (const range of list ?? []) ranges.set(range.pos, range);
    }
  };
  const visit2 = (node) => {
    if (ts.isJsxText(node)) return;
    scanAt(node.pos);
    scanAt(node.end);
    for (const child of node.getChildren(sf)) visit2(child);
  };
  visit2(sf);
  return [...ranges.values()];
}
function scanExemptions(ts, sf, text) {
  if (!text.includes(EXEMPT_MARK)) return [];
  const line = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const found = [];
  for (const range of collectRanges(ts, sf, text).sort((a, b) => a.pos - b.pos)) {
    const raw = text.slice(range.pos, range.end);
    const parsed = parseExemptComment(raw);
    if (!parsed) continue;
    const markLine = line(range.pos + raw.indexOf(EXEMPT_MARK));
    found.push(parsed.error ? [line(range.end - 1), "", parsed.error, markLine] : [line(range.end - 1), parsed.reason, null, markLine]);
  }
  return found;
}

// scripts/shotgun-extract.mjs
import { createHash } from "node:crypto";
var GLOBAL_NAMES = [
  "Array",
  "BigInt",
  "Boolean",
  "Date",
  "Error",
  "Infinity",
  "Intl",
  "JSON",
  "Map",
  "Math",
  "NaN",
  "Number",
  "Object",
  "Promise",
  "Reflect",
  "RegExp",
  "Set",
  "String",
  "Symbol",
  "TypeError",
  "URL",
  "URLSearchParams",
  "WeakMap",
  "WeakSet",
  "console",
  "document",
  "globalThis",
  "navigator",
  "process",
  "undefined",
  "window",
  "encodeURIComponent",
  "decodeURIComponent",
  "parseFloat",
  "parseInt",
  "isNaN",
  "fetch",
  "setTimeout",
  "clearTimeout",
  "structuredClone",
  "queueMicrotask"
];
var UPPER_CONST = /^_?[A-Z][A-Z0-9_]*$/;
function constValue(ts, node) {
  const inner = unwrapExpression(ts, node);
  if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) return `s:${inner.text}`;
  if (ts.isNumericLiteral(inner)) return `n:${numberText(inner.text)}`;
  if (inner.kind === ts.SyntaxKind.TrueKeyword) return "b:true";
  if (inner.kind === ts.SyntaxKind.FalseKeyword) return "b:false";
  if (inner.kind === ts.SyntaxKind.NullKeyword) return "null";
  const negative = ts.isPrefixUnaryExpression(inner) && inner.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(inner.operand);
  return negative ? `n:${numberText(`-${inner.operand.text}`)}` : null;
}
function numberText(text) {
  const value = Number(text.replace(/_/g, ""));
  return Number.isNaN(value) ? text : String(value);
}
function displayValue(tagged) {
  if (tagged === "null") return "null";
  return tagged.slice(2);
}
function valueSetKey(values) {
  if (!values.every((value) => typeof value === "string" && (value.startsWith("s:") || value.startsWith("n:")))) return null;
  const unique = [...new Set(values)].sort();
  if (unique.length < 2 || !unique.some((value) => value.startsWith("s:"))) return null;
  return { key: JSON.stringify(unique), display: `{${unique.map(displayValue).join(", ")}}` };
}
function unwrapExpression(ts, node) {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current) || ts.isTypeAssertionExpression(current) || ts.isSatisfiesExpression && ts.isSatisfiesExpression(current)) {
    current = current.expression;
  }
  return current;
}
function outerParent(ts, node) {
  let current = node;
  while (current.parent && unwrapExpression(ts, current.parent) !== current.parent) current = current.parent;
  return { child: current, parent: current.parent };
}
var NAME_SLOTS = [
  ["isPropertyAccessExpression", "name"],
  ["isQualifiedName", "right"],
  ["isJsxAttribute", "name"],
  ["isPropertyAssignment", "name"],
  ["isMethodDeclaration", "name"],
  ["isPropertyDeclaration", "name"],
  ["isGetAccessor", "name"],
  ["isSetAccessor", "name"],
  ["isBindingElement", "propertyName"],
  ["isJsxOpeningElement", "tagName"],
  ["isJsxSelfClosingElement", "tagName"],
  ["isJsxClosingElement", "tagName"]
];
function isPropertyNameSlot(ts, node, parent) {
  if (!parent) return false;
  const slot = NAME_SLOTS.find(([guard]) => ts[guard](parent));
  return Boolean(slot) && parent[slot[1]] === node;
}
function literalToken(ts, node) {
  if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node) || ts.isBigIntLiteral(node)) return `L${node.kind}:${node.text}`;
  if (ts.isRegularExpressionLiteral(node)) return `R:${node.text}`;
  if (node.kind >= ts.SyntaxKind.TemplateHead && node.kind <= ts.SyntaxKind.TemplateTail) return `T:${node.text}`;
  if (ts.isJsxText(node)) return `X:${node.text.trim()}`;
  return null;
}
function normalizeFunction(ts, fn, context) {
  const declared = /* @__PURE__ */ new Set();
  collectDeclared(ts, fn, declared);
  const state = { ts, keep: context.keep, skipped: context.skipped, declared, names: /* @__PURE__ */ new Map(), out: [], count: 0 };
  for (const parameter of fn.parameters ?? []) {
    visitNormalized(state, parameter.name);
    if (parameter.initializer) visitNormalized(state, parameter.initializer);
    state.out.push(parameter.dotDotDotToken ? "...," : ",");
  }
  state.out.push("=>");
  state.count = 0;
  visitNormalized(state, fn.body);
  const fp = createHash("sha1").update(state.out.join(" ")).digest("base64").slice(0, 18);
  return { fp, nodes: state.count };
}
function visitNormalized(state, rawNode) {
  const { ts } = state;
  if (ts.isTypeNode(rawNode) || state.skipped.has(rawNode.kind)) return;
  const node = unwrapExpression(ts, rawNode);
  if (ts.isJsxText(node) && node.text.trim() === "") return;
  state.count += 1;
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
    state.out.push(identifierToken(state, node));
    return;
  }
  const literal = literalToken(ts, node);
  if (literal !== null) {
    state.out.push(literal);
    return;
  }
  state.out.push(String(node.kind), "(");
  if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) state.out.push(`U${node.operator}`);
  node.forEachChild((child) => {
    visitNormalized(state, child);
  });
  state.out.push(")");
}
function isShorthandKey(ts, node, parent) {
  if (!parent) return false;
  if (ts.isShorthandPropertyAssignment(parent)) return parent.name === node;
  return ts.isBindingElement(parent) && !parent.propertyName && parent.name === node && ts.isObjectBindingPattern(parent.parent);
}
function identifierToken(state, node) {
  const { ts } = state;
  const text = node.text;
  if (isPropertyNameSlot(ts, node, node.parent) || ts.isPrivateIdentifier(node)) return `I:${text}`;
  if (state.keep.has(text) && !state.declared.has(text)) return `I:${text}`;
  if (!state.names.has(text)) state.names.set(text, `v${state.names.size}`);
  const local = state.names.get(text);
  return isShorthandKey(ts, node, node.parent) ? `K:${text}/${local}` : local;
}
var DECLARING = ["isVariableDeclaration", "isParameter", "isBindingElement", "isFunctionDeclaration", "isClassDeclaration", "isFunctionExpression", "isClassExpression"];
function collectDeclared(ts, node, out) {
  if (DECLARING.some((guard) => ts[guard](node)) && node.name) {
    const names = [];
    declarationNames(ts, node.name, names);
    for (const name of names) out.add(name.text);
  }
  node.forEachChild((child) => {
    collectDeclared(ts, child, out);
  });
}
function declarationNames(ts, name, out) {
  if (ts.isIdentifier(name)) {
    out.push(name);
    return;
  }
  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) declarationNames(ts, element.name, out);
    }
  }
}
function importNames(ts, statement, keep) {
  const clause = statement.importClause;
  if (!clause) return;
  if (clause.name) keep.add(clause.name.text);
  const bindings = clause.namedBindings;
  if (bindings && ts.isNamespaceImport(bindings)) keep.add(bindings.name.text);
  if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) keep.add(element.name.text);
}
function addSymbol(table, name, node, sf, weak = false) {
  if (!name) return;
  const { syms, weakNames } = table;
  if (Object.hasOwn(syms, name) && (weak || !weakNames.has(name))) return;
  syms[name] = [node.getStart(sf), node.end];
  if (weak) weakNames.add(name);
  else weakNames.delete(name);
}
function isTypeOnly(ts, node) {
  if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return true;
  const bodiless = ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node);
  return bodiless && !node.body;
}
function classSymbols(ts, statement, sf, table) {
  const className2 = statement.name?.text;
  if (!className2) return;
  addSymbol(table, className2, statement, sf);
  for (const member of statement.members) {
    const memberName = member.name && (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)) ? member.name.text : null;
    if (memberName) addSymbol(table, `${className2}.${memberName}`, member, sf, isTypeOnly(ts, member));
  }
}
function objectSymbols(ts, declaration, sf, table) {
  if (!declaration.initializer || !ts.isIdentifier(declaration.name)) return;
  propertySymbols(ts, declaration.initializer, declaration.name.text, { sf, table });
}
function propertySymbols(ts, initializer, prefix, out) {
  const init = unwrapExpression(ts, initializer);
  if (!ts.isObjectLiteralExpression(init)) return;
  for (const property of init.properties) {
    const key = property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? property.name.text : null;
    if (!key) continue;
    addSymbol(out.table, `${prefix}.${key}`, property, out.sf);
    if (ts.isPropertyAssignment(property)) propertySymbols(ts, property.initializer, `${prefix}.${key}`, out);
  }
}
function variableSymbols(ts, statement, sf, table, keep) {
  for (const declaration of statement.declarationList.declarations) {
    const names = [];
    declarationNames(ts, declaration.name, names);
    for (const name of names) {
      keep.add(name.text);
      addSymbol(table, name.text, declaration, sf);
    }
    objectSymbols(ts, declaration, sf, table);
  }
}
function statementSymbols(ts, statement, sf, table, keep) {
  if (ts.isImportDeclaration(statement)) return importNames(ts, statement, keep);
  if (ts.isVariableStatement(statement)) return variableSymbols(ts, statement, sf, table, keep);
  if (ts.isClassDeclaration(statement)) classSymbols(ts, statement, sf, table);
  const name = statement.name && ts.isIdentifier(statement.name) ? statement.name.text : null;
  if (name) {
    const weak = isTypeOnly(ts, statement);
    if (!weak) keep.add(name);
    addSymbol(table, name, statement, sf, weak);
  }
  return void 0;
}
function moduleScope(ts, sf) {
  const keep = new Set(GLOBAL_NAMES);
  const table = { syms: /* @__PURE__ */ Object.create(null), weakNames: /* @__PURE__ */ new Set() };
  for (const statement of sf.statements) statementSymbols(ts, statement, sf, table, keep);
  return { keep, syms: table.syms };
}
function hasSymbol(syms, name) {
  return Boolean(syms) && Object.hasOwn(syms, name);
}

// scripts/shotgun-features.mjs
var MIN_LABEL_PAIRS = 3;
var SKIPPED_STRING_ATTRIBUTES = /* @__PURE__ */ new Set(["className", "class"]);
var MAX_LITERAL_LENGTH = 300;
function scriptKind(ts, fileName) {
  if (/\.tsx$/.test(fileName)) return ts.ScriptKind.TSX;
  if (/\.jsx$/.test(fileName)) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/.test(fileName)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}
function constRanges(ts, sf) {
  const line = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  return sf.statements.filter((statement) => ts.isVariableStatement(statement)).map((statement) => [line(statement.getStart(sf)), line(statement.end - 1)]);
}
function extractFeatures({ ts, text, fileName, minNodes }) {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKind(ts, fileName));
  const { keep, syms } = moduleScope(ts, sf);
  const features = {
    fns: [],
    colls: [],
    res: [],
    lits: [],
    calls: [],
    cmps: [],
    maps: [],
    ex: scanExemptions(ts, sf, text),
    consts: constRanges(ts, sf),
    syms
  };
  const ctx = {
    ts,
    sf,
    features,
    minNodes,
    norm: { keep, skipped: skippedKinds(ts) },
    stack: [],
    line: (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
  };
  visit(ctx, sf);
  return features;
}
function skippedKinds(ts) {
  return /* @__PURE__ */ new Set([
    ts.SyntaxKind.TypeParameter,
    ts.SyntaxKind.InterfaceDeclaration,
    ts.SyntaxKind.TypeAliasDeclaration,
    ts.SyntaxKind.HeritageClause
  ]);
}
var VISITORS = [
  [(ts, n) => ts.isArrayLiteralExpression(n), visitArray],
  [(ts, n) => ts.isBinaryExpression(n), visitBinary],
  [(ts, n) => ts.isObjectLiteralExpression(n), visitObject],
  [(ts, n) => ts.isRegularExpressionLiteral(n), visitRegexLiteral],
  [(ts, n) => ts.isCallExpression(n) || ts.isNewExpression(n), visitCall],
  [(ts, n) => ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isNumericLiteral(n), visitLiteral],
  [(ts, n) => ts.isJsxText(n), visitJsxText]
];
function visit(ctx, node) {
  const { ts } = ctx;
  if (ts.isTypeNode(node) || ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
  for (const [matches, handler] of VISITORS) if (matches(ts, node)) handler(ctx, node);
  const pushed = isFunctionLike(ts, node) && visitFunction(ctx, node);
  node.forEachChild((child) => {
    visit(ctx, child);
  });
  if (pushed) ctx.stack.pop();
}
function isFunctionLike(ts, node) {
  return (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isGetAccessor(node) || ts.isSetAccessor(node) || ts.isConstructorDeclaration(node)) && Boolean(node.body);
}
function plainName(ts, name) {
  return name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : null;
}
function className(ts, node) {
  return node.parent && ts.isClassLike(node.parent) ? node.parent.name?.text ?? "<匿名类>" : null;
}
function assignedName(ts, node) {
  const { parent } = outerParent(ts, node);
  if (!parent) return null;
  const named = ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent);
  return named ? plainName(ts, parent.name) : null;
}
function functionName(ts, node) {
  const own = ts.isConstructorDeclaration(node) ? "constructor" : plainName(ts, node.name);
  if (own) {
    const owner = className(ts, node);
    return owner ? `${owner}.${own}` : own;
  }
  return assignedName(ts, node) ?? "<匿名>";
}
function visitFunction(ctx, node) {
  const { ts, features } = ctx;
  const { fp, nodes } = normalizeFunction(ts, node, ctx.norm);
  if (nodes < ctx.minNodes) return false;
  const parent = ctx.stack.length > 0 ? ctx.stack[ctx.stack.length - 1] : -1;
  features.fns.push([fp, ctx.line(node), functionName(ts, node), node.getStart(ctx.sf), node.end, parent]);
  ctx.stack.push(features.fns.length - 1);
  return true;
}
function isModuleUpperConst(ts, declaration) {
  if (!declaration || !ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name)) return false;
  const list = declaration.parent;
  const statement = list?.parent;
  const isConst = list && (list.flags & ts.NodeFlags.Const) !== 0;
  return Boolean(isConst && statement && ts.isVariableStatement(statement) && ts.isSourceFile(statement.parent)) && UPPER_CONST.test(declaration.name.text);
}
function isCalledMember(ts, expression, names) {
  const { parent } = outerParent(ts, expression);
  if (!parent || !ts.isPropertyAccessExpression(parent) || !names.includes(parent.name.text)) return false;
  return Boolean(parent.parent && ts.isCallExpression(parent.parent) && parent.parent.expression === parent);
}
function isPredicateArray(ts, array) {
  if (isCalledMember(ts, array, ["includes"])) return true;
  const { parent } = outerParent(ts, array);
  if (parent && ts.isNewExpression(parent) && ts.isIdentifier(parent.expression) && parent.expression.text === "Set") {
    if (isCalledMember(ts, parent, ["has"])) return true;
    return isModuleUpperConst(ts, outerParent(ts, parent).parent);
  }
  return isModuleUpperConst(ts, parent);
}
function visitArray(ctx, node) {
  const { ts } = ctx;
  if (node.elements.length < 2) return;
  const values = node.elements.map((element) => constValue(ts, element));
  if (values.some((value) => value === null)) return;
  const set = valueSetKey(values);
  if (!set) return;
  const pred = isPredicateArray(ts, node) ? 1 : 0;
  ctx.features.colls.push([set.key, set.display, ctx.line(node), node.getStart(ctx.sf), pred]);
}
function isOrChain(ts, node) {
  return ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.BarBarToken;
}
function chainLeaves(ts, node, out) {
  const inner = unwrapExpression(ts, node);
  if (isOrChain(ts, inner)) {
    chainLeaves(ts, inner.left, out);
    chainLeaves(ts, inner.right, out);
  } else {
    out.push(inner);
  }
  return out;
}
var EQUALS = (ts) => [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken];
function equalityLeaf(ctx, leaf) {
  const { ts, sf } = ctx;
  if (!ts.isBinaryExpression(leaf) || !EQUALS(ts).includes(leaf.operatorToken.kind)) return null;
  const right = constValue(ts, leaf.right);
  if (right !== null) return [leaf.left.getText(sf).replace(/\s+/g, ""), right];
  const left = constValue(ts, leaf.left);
  return left === null ? null : [leaf.right.getText(sf).replace(/\s+/g, ""), left];
}
function orChainSet(ctx, node) {
  const leaves = chainLeaves(ctx.ts, node, []);
  const values = [];
  let subject = null;
  for (const leaf of leaves) {
    const pair = equalityLeaf(ctx, leaf);
    if (!pair || subject !== null && pair[0] !== subject) return null;
    subject = pair[0];
    values.push(pair[1]);
  }
  return valueSetKey(values);
}
function visitBinary(ctx, node) {
  const { ts } = ctx;
  if (isOrChain(ts, node) && !isOrChain(ts, outerParent(ts, node).parent ?? node.parent)) {
    const set = orChainSet(ctx, node);
    if (set) ctx.features.colls.push([set.key, set.display, ctx.line(node), node.getStart(ctx.sf), 1]);
  }
  recordComparison(ctx, node);
}
function recordComparison(ctx, node) {
  const { ts } = ctx;
  const kind = node.operatorToken.kind;
  const negated = kind === ts.SyntaxKind.ExclamationEqualsEqualsToken || kind === ts.SyntaxKind.ExclamationEqualsToken;
  if (!negated && !EQUALS(ts).includes(kind)) return;
  for (const [subject, other] of [[node.left, node.right], [node.right, node.left]]) {
    const value = constValue(ts, other);
    const target = unwrapExpression(ts, subject);
    if (value && value.startsWith("s:") && ts.isPropertyAccessExpression(target)) {
      const op = negated ? "!==" : "===";
      ctx.features.cmps.push([`.${target.name.text} ${op} ${JSON.stringify(value.slice(2))}`, ctx.line(node)]);
      return;
    }
  }
}
function labelPair(ts, property) {
  if (!ts.isPropertyAssignment(property)) return null;
  const { name } = property;
  const key = ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) ? name.text : null;
  const value = constValue(ts, property.initializer);
  return key === null || value === null ? null : [`${key}=${value}`, `${key}=${displayValue(value)}`];
}
function visitObject(ctx, node) {
  const { ts } = ctx;
  if (node.properties.length < MIN_LABEL_PAIRS) return;
  const pairs = node.properties.map((property) => labelPair(ts, property));
  if (pairs.some((pair) => pair === null)) return;
  const sorted = [...pairs].sort((a, b) => a[0].localeCompare(b[0]));
  const display = sorted.map((pair) => pair[1]).join(", ");
  ctx.features.maps.push([JSON.stringify(sorted.map((pair) => pair[0])), `{${display}}`, ctx.line(node)]);
}
function visitRegexLiteral(ctx, node) {
  const text = node.text;
  ctx.features.res.push([text.slice(1, text.lastIndexOf("/")), ctx.line(node), node.getStart(ctx.sf)]);
}
function calleeName(ts, expression) {
  const callee = unwrapExpression(ts, expression);
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return null;
}
function visitCall(ctx, node) {
  const { ts } = ctx;
  const name = calleeName(ts, node.expression);
  if (!name) return;
  ctx.features.calls.push([name, ctx.line(node)]);
  const first = node.arguments?.[0];
  if (name === "RegExp" && first && ts.isStringLiteralLike(first)) {
    ctx.features.res.push([first.text, ctx.line(node), node.getStart(ctx.sf)]);
  }
}
function isSkippedLiteral(ts, node) {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isLiteralTypeNode(parent) || ts.isExternalModuleReference(parent)) return true;
  if (parent.name === node || ts.isComputedPropertyName(parent)) return true;
  if (isSkippedAttribute(ts, parent) || isRegExpPattern(ts, node, parent)) return true;
  return ts.isCallExpression(parent) && parent.expression.kind === ts.SyntaxKind.ImportKeyword;
}
function isSkippedAttribute(ts, parent) {
  return ts.isJsxAttribute(parent) && SKIPPED_STRING_ATTRIBUTES.has(parent.name.getText());
}
function isRegExpPattern(ts, node, parent) {
  if (!ts.isCallExpression(parent) && !ts.isNewExpression(parent)) return false;
  return parent.arguments?.[0] === node && calleeName(ts, parent.expression) === "RegExp";
}
function visitLiteral(ctx, node) {
  const { ts } = ctx;
  if (isSkippedLiteral(ts, node) || node.text.length > MAX_LITERAL_LENGTH) return;
  const negated = ts.isNumericLiteral(node) && ts.isPrefixUnaryExpression(node.parent) && node.parent.operator === ts.SyntaxKind.MinusToken;
  const target = negated ? node.parent : node;
  const value = constValue(ts, target);
  if (value !== null) ctx.features.lits.push([value, ctx.line(target), target.getStart(ctx.sf)]);
}
function visitJsxText(ctx, node) {
  const text = node.text.trim();
  if (text === "" || text.length > MAX_LITERAL_LENGTH) return;
  ctx.features.lits.push([`s:${text}`, ctx.line(node), node.getStart(ctx.sf)]);
}

// scripts/shotgun-cache.mjs
var EXTRACTOR_SOURCES = ["./shotgun-extract.mjs", "./shotgun-features.mjs", "./shotgun-comments.mjs"];
function sourceTexts() {
  const self = fileURLToPath(import.meta.url);
  const sources = EXTRACTOR_SOURCES.map((source) => fileURLToPath(new URL(source, import.meta.url)));
  const files = sources.every((file) => existsSync(file)) ? sources : [self];
  return files.map((file) => readFileSync(file));
}
function toolVersion(ts) {
  const hash = createHash2("sha1");
  for (const text of sourceTexts()) hash.update(text);
  hash.update(`ts${String(ts.version).split(".")[0]}|node${process.versions.node.split(".")[0]}`);
  return hash.digest("hex").slice(0, 16);
}
function defaultCachePath(repoRoot, env = process.env, home = env.HOME || os.homedir()) {
  const base = env.XDG_CACHE_HOME || path.join(home, ".cache");
  const digest = createHash2("sha1").update(repoRoot).digest("hex");
  return path.join(base, "quality-gates-shotgun", `${digest}-ts.json`);
}
function loadEntries(cachePath, version) {
  if (!cachePath) return {};
  try {
    const json = JSON.parse(readFileSync(cachePath, "utf8"));
    return json && json.v === version && json.files && typeof json.files === "object" ? json.files : {};
  } catch {
    return {};
  }
}
function openFeatureStore({ ts, cachePath, minNodes }) {
  const version = toolVersion(ts);
  const entries = loadEntries(cachePath, version);
  const memo = /* @__PURE__ */ new Map();
  const stats = { hits: 0, misses: 0, dirty: false };
  function compute(abs) {
    let stat;
    try {
      stat = statSync(abs, { bigint: true });
    } catch {
      return null;
    }
    const key = abs;
    const size = String(stat.size);
    const mtime = String(stat.mtimeNs);
    const cached = entries[key];
    if (cached && cached[0] === size && cached[1] === mtime && cached[2] === minNodes) {
      stats.hits += 1;
      return cached[3];
    }
    const features = extractFeatures({ ts, text: readFileSync(abs, "utf8"), fileName: abs, minNodes });
    entries[key] = [size, mtime, minNodes, features];
    stats.misses += 1;
    stats.dirty = true;
    return features;
  }
  function get(abs) {
    if (!memo.has(abs)) memo.set(abs, compute(abs));
    return memo.get(abs);
  }
  function prune() {
    for (const key of Object.keys(entries)) {
      if (!existsSync(key)) delete entries[key];
    }
  }
  function save() {
    if (!cachePath || !stats.dirty) return;
    const merged = { ...loadEntries(cachePath, version), ...entries };
    for (const key of Object.keys(merged)) entries[key] = merged[key];
    prune();
    try {
      mkdirSync(path.dirname(cachePath), { recursive: true });
      const temporary = `${cachePath}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify({ v: version, files: entries }));
      renameSync(temporary, cachePath);
    } catch {
    }
  }
  return { get, save, stats };
}

// scripts/shotgun-core.mjs
import { existsSync as existsSync3, readdirSync as readdirSync2, readFileSync as readFileSync3, statSync as statSync3 } from "node:fs";
import path3 from "node:path";

// scripts/shotgun-registry.mjs
var REGISTRY_FILE = "shotgun-owners.json";
var REGISTRY_RULE = "shotgun-registry";
var FORMAT_HINT = '格式:{"rules": [{"name": "规则名", "owner": "相对路径::符号", "desc": "一句话说明", "mirror": ["另一种语言的同一实现"], "fixture": "两边测试共读的夹具", "forbid": {"values": ["字符串或数字"], "calls": ["函数名"], "regex": ["正则源码"], "columns": ["Model.column"], "attrs": [{"name": "属性名", "ops": ["<", "-"]}], "ignore": ["不当特征的值"]}}], "noise": [{"values": ["取值", "取值"], "reason": "为什么不是业务规则"}, {"clone": "相对路径::函数或 Class.method", "reason": "…"}]}';
var TOP_KEYS = ["rules", "exclude", "noise"];
var NOISE_KEYS = ["values", "clone", "reason"];
var RULE_KEYS = ["name", "owner", "desc", "mirror", "fixture", "forbid"];
var FORBID_KEYS = ["values", "calls", "columns", "regex", "attrs", "ignore"];
var ATTR_KEYS = ["name", "ops"];
var ATTR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
var ATTR_OPS = /* @__PURE__ */ new Set(["<", "<=", ">", ">=", "==", "!=", "-", "+", "*", "/", "//", "%"]);
var SUPPORTED_EXTENSION = /\.(?:py|ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
function languageOf(file) {
  return file.endsWith(".py") ? "py" : "ts";
}
function lineAt(text, offset) {
  return text.slice(0, Math.max(0, offset)).split("\n").length;
}
function ruleLine(text, { name, index, nth }) {
  if (typeof name === "string") {
    const escaped = JSON.stringify(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = [...text.matchAll(new RegExp(`"name"\\s*:\\s*${escaped}`, "g"))][nth];
    if (match) return lineAt(text, match.index);
  }
  const owners = [...text.matchAll(/"owner"\s*:/g)];
  return owners[index] ? lineAt(text, owners[index].index) : 1;
}
function jsonErrorLine(text, error) {
  const lineMatch = /line (\d+)/.exec(error.message);
  if (lineMatch) return Number(lineMatch[1]);
  const position = /position (\d+)/.exec(error.message);
  return position ? lineAt(text, Number(position[1])) : 1;
}
function registryError(line, message) {
  return { file: REGISTRY_FILE, line, rule: REGISTRY_RULE, message: `${REGISTRY_FILE}:${line} ${message}` };
}
var PATH_CHECKS = [
  [({ normalized }) => normalized === "", (raw) => `路径为空(${raw})`],
  [({ normalized }) => normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized), (raw) => `不能写绝对路径(${raw}),请写相对登记表所在目录的路径`],
  [({ normalized }) => normalized.split("/").includes(".."), (raw) => `路径里不能有 ..(${raw})`],
  [({ symbol }) => symbol === "", (raw) => `:: 后面缺少符号名(${raw})`],
  [
    ({ normalized, strict }) => strict && !SUPPORTED_EXTENSION.test(normalized),
    (raw) => `不支持的文件类型(${raw}):属主 / 镜像只能是 .py 或 .ts .tsx .mts .cts .js .jsx .mjs .cjs`
  ]
];
function parseTarget(raw, { needsSupportedExtension = true } = {}) {
  const index = raw.indexOf("::");
  const rawPath = (index === -1 ? raw : raw.slice(0, index)).trim().replace(/\\/g, "/");
  const parts = {
    normalized: rawPath.replace(/^(?:\.\/)+/, ""),
    symbol: index === -1 ? null : raw.slice(index + 2).trim(),
    strict: needsSupportedExtension
  };
  const failed = PATH_CHECKS.find(([bad]) => bad(parts));
  if (failed) return { problem: failed[1](raw) };
  return { path: parts.normalized, symbol: parts.symbol, raw, key: `${parts.normalized}::${parts.symbol ?? ""}` };
}
function checkStringList(value) {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item.length > 0);
}
var isScalar = (value) => typeof value === "string" || typeof value === "number" && Number.isFinite(value);
var isFilledString = (value) => typeof value === "string" && value.trim() !== "";
var isAttrOps = (ops) => Array.isArray(ops) && ops.length > 0 && ops.every((op) => typeof op === "string" && ATTR_OPS.has(op));
var isAttrEntry = (entry) => {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const keys = Object.keys(entry);
  if (keys.length !== ATTR_KEYS.length || !ATTR_KEYS.every((key) => keys.includes(key))) return false;
  return typeof entry.name === "string" && ATTR_NAME.test(entry.name) && isAttrOps(entry.ops);
};
var isIgnoreEntry = (entry) => typeof entry === "string" || Array.isArray(entry) && entry.length > 0 && entry.every(isScalar);
var listOf = (check) => (value) => Array.isArray(value) && value.every(check);
var FORBID_CHECKS = [
  ["calls", checkStringList, "forbid.calls 必须是字符串数组"],
  ["columns", checkStringList, "forbid.columns 必须是字符串数组"],
  ["regex", checkStringList, "forbid.regex 必须是字符串数组"],
  ["attrs", listOf(isAttrEntry), 'forbid.attrs 必须是 {"name": "属性名", "ops": ["<", "-"]} 对象数组'],
  ["values", listOf(isScalar), "forbid.values 只能是字符串或数字的数组(不支持 null / 布尔 / 对象)"],
  ["ignore", listOf(isIgnoreEntry), "forbid.ignore 只能是字符串或「字符串 / 数字数组」的数组"]
];
function forbidProblems(forbid) {
  if (forbid === void 0) return [];
  if (!forbid || typeof forbid !== "object" || Array.isArray(forbid)) return ["forbid 必须是对象"];
  const problems = Object.keys(forbid).filter((key) => !FORBID_KEYS.includes(key)).map((key) => `forbid 里有不认识的字段 ${key}(只能写 ${FORBID_KEYS.join(" / ")})`);
  for (const [key, valid, problem] of FORBID_CHECKS) if (forbid[key] !== void 0 && !valid(forbid[key])) problems.push(problem);
  return problems;
}
var FIELD_CHECKS = [
  ["name", isFilledString, "缺少 name(规则名)", true],
  ["owner", isFilledString, "缺少 owner(属主路径)", true],
  ["desc", isFilledString, "缺少 desc(一句话说明这条规则)", true],
  ["mirror", checkStringList, "mirror 必须是路径字符串数组", false],
  ["fixture", isFilledString, "fixture 必须是路径字符串", false]
];
function fieldProblems(rule) {
  const problems = Object.keys(rule).filter((key) => !RULE_KEYS.includes(key)).map((key) => `有不认识的字段 ${key}(只能写 ${RULE_KEYS.join(" / ")})`);
  for (const [field, valid, problem, required] of FIELD_CHECKS) {
    if ((required || rule[field] !== void 0) && !valid(rule[field])) problems.push(problem);
  }
  return [...problems, ...forbidProblems(rule.forbid)];
}
function buildRule(raw, index, line) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { problems: ["每条规则必须是一个对象"] };
  const problems = fieldProblems(raw);
  if (problems.length > 0) return { problems };
  const owner = parseTarget(raw.owner);
  const mirrors = (raw.mirror ?? []).map((mirror) => parseTarget(mirror));
  const fixture = raw.fixture === void 0 ? null : parseTarget(raw.fixture, { needsSupportedExtension: false });
  const pathProblems = [owner, ...mirrors, fixture].filter((target) => target?.problem).map((target) => target.problem);
  if (pathProblems.length > 0) return { problems: pathProblems };
  return { rule: { index, line, name: raw.name, owner, mirrors, fixture: fixture?.path ?? null, forbid: normalizeForbid(raw.forbid) } };
}
function normalizeForbid(forbid = {}) {
  const ignore = forbid.ignore ?? [];
  return {
    values: forbid.values ?? [],
    calls: forbid.calls ?? [],
    regex: forbid.regex ?? [],
    columns: forbid.columns ?? [],
    attrs: forbid.attrs ?? [],
    ignoreStrings: new Set(ignore.filter((entry) => typeof entry === "string")),
    ignoreSets: new Set(ignore.filter(Array.isArray).map((entry) => valueSetKey(entry.map(taggedValue))?.key).filter(Boolean))
  };
}
function taggedValue(value) {
  return typeof value === "string" ? `s:${value}` : `n:${value}`;
}
function excludeOf(value, errors) {
  if (value === void 0) return [];
  if (checkStringList(value)) return value;
  errors.push(registryError(1, '顶层 exclude 必须是路径片段字符串数组,例如 {"exclude": ["/gallery/"], "rules": [...]}。'));
  return [];
}
function parseRegistry(text) {
  let json;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { rules: [], exclude: [], noise: [], errors: [registryError(jsonErrorLine(text, error), `不是合法的 JSON(${error.message})——请修正这一行附近的格式。${FORMAT_HINT}`)] };
  }
  if (!json || typeof json !== "object" || Array.isArray(json) || !Array.isArray(json.rules)) {
    return { rules: [], exclude: [], noise: [], errors: [registryError(1, `顶层必须是 {"rules": [...]}——${FORMAT_HINT}`)] };
  }
  const errors = Object.keys(json).filter((key) => !TOP_KEYS.includes(key)).map((key) => registryError(1, `顶层有不认识的字段 ${key}——顶层只能有 ${TOP_KEYS.join(" / ")}。`));
  const exclude = excludeOf(json.exclude, errors);
  const rules = [];
  const seenNames = /* @__PURE__ */ new Map();
  json.rules.forEach((raw, index) => {
    const name = raw?.name;
    const nth = seenNames.get(name) ?? 0;
    seenNames.set(name, nth + 1);
    const line = ruleLine(text, { name, index, nth });
    const built = buildRule(raw, index, line);
    const label = typeof name === "string" ? `规则「${name}」` : `第 ${index + 1} 条规则`;
    for (const problem of built.problems ?? []) errors.push(registryError(line, `${label}${problem}——${FORMAT_HINT}`));
    if (built.rule) rules.push(built.rule);
  });
  const noise = parseNoise(json.noise, text);
  return { rules, exclude, noise: noise.entries, errors: [...errors, ...uniquenessErrors(rules), ...noise.errors] };
}
function noiseLine(text, raw) {
  const fallback = /"noise"\s*:/.exec(text);
  const base = fallback ? fallback.index : 0;
  const probe = typeof raw?.clone === "string" ? raw.clone : typeof raw?.reason === "string" ? raw.reason : null;
  if (probe !== null) {
    const at = text.indexOf(JSON.stringify(probe).slice(1, -1), base);
    if (at !== -1) return lineAt(text, at);
  }
  return fallback ? lineAt(text, fallback.index) : 1;
}
function noiseShapeProblems(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return ["必须是一个对象"];
  const problems = Object.keys(raw).filter((key) => !NOISE_KEYS.includes(key)).map((key) => `有不认识的字段 ${key}(只能写 ${NOISE_KEYS.join(" / ")})`);
  if (!isFilledString(raw.reason)) problems.push("缺少 reason(写明为什么这不是业务规则)");
  const kinds = ["values", "clone"].filter((key) => raw[key] !== void 0);
  if (kinds.length !== 1) problems.push("values 与 clone 必须且只能写一个");
  return problems;
}
function buildNoise(raw, line) {
  const problems = noiseShapeProblems(raw);
  if (problems.length > 0) return { problems };
  if (raw.values !== void 0) {
    if (!Array.isArray(raw.values) || !raw.values.every(isScalar)) return { problems: ["values 必须是字符串 / 数字数组"] };
    const unique = [...new Set(raw.values.map(taggedValue))].sort();
    if (unique.length < 2) return { problems: ["values 至少要有 2 个不同的值(与检测器的取值集合口径一致)"] };
    const set = valueSetKey(unique) ?? { key: JSON.stringify(unique), display: `{${unique.map((value) => value.slice(2)).join(", ")}}` };
    return { entry: { kind: "values", key: set.key, display: set.display, reason: raw.reason, line } };
  }
  if (!isFilledString(raw.clone)) return { problems: ["clone 必须是「相对路径::函数或 Class.method」字符串"] };
  const target = parseTarget(raw.clone);
  if (target.problem) return { problems: [target.problem] };
  if (target.symbol === null) return { problems: [`clone 缺少 ::函数名(${raw.clone})`] };
  return { entry: { kind: "clone", target, reason: raw.reason, line } };
}
function parseNoise(noise, text = "") {
  if (noise === void 0) return { entries: [], errors: [] };
  if (!Array.isArray(noise)) return { entries: [], errors: [registryError(noiseLine(text, null), `噪声登记 noise 必须是数组——${FORMAT_HINT}`)] };
  const entries = [];
  const errors = [];
  noise.forEach((raw, index) => {
    const line = noiseLine(text, raw);
    const built = buildNoise(raw, line);
    for (const problem of built.problems ?? []) errors.push(registryError(line, `噪声登记第 ${index + 1} 条${problem}——${FORMAT_HINT}`));
    if (built.entry) entries.push(built.entry);
  });
  return { entries, errors };
}
function uniquenessErrors(rules) {
  const errors = [];
  const byName = /* @__PURE__ */ new Map();
  const byOwner = /* @__PURE__ */ new Map();
  for (const rule of rules) {
    const sameName = byName.get(rule.name);
    if (sameName) errors.push(registryError(rule.line, `规则名「${rule.name}」重复登记(另见第 ${sameName.line} 行)——每条规则只登记一次,请合并或改名。`));
    const sameOwner = byOwner.get(rule.owner.key);
    if (sameOwner) {
      errors.push(registryError(rule.line, `规则「${rule.name}」与「${sameOwner.name}」的属主都是 ${rule.owner.raw}——一个属主只登记一条规则,请合并。`));
    }
    byName.set(rule.name, sameName ?? rule);
    byOwner.set(rule.owner.key, sameOwner ?? rule);
  }
  return errors;
}

// scripts/shotgun-exempt.mjs
var ERROR_TEXT = {
  reason: "霰弹豁免没写理由——豁免须写理由:写成「霰弹豁免：<为什么这里必须单独写一份>」,或删掉这条注释。",
  format: "豁免格式应为 霰弹豁免：理由——在「霰弹豁免」后面加冒号再写理由,或删掉这条注释。"
};
function hardError(file, line, code) {
  return { file: file.rel, line, rule: REGISTRY_RULE, message: `${file.rel}:${line} ${ERROR_TEXT[code]}` };
}
function prepareExemptions(files) {
  const hardErrors = [];
  for (const file of files) {
    const covered = /* @__PURE__ */ new Map();
    for (const [line, , code, markLine] of file.features.ex) {
      if (code) {
        hardErrors.push(hardError(file, markLine, code));
        continue;
      }
      const id = `${file.rel}:${line}`;
      if (!covered.has(line)) covered.set(line, id);
      if (!covered.has(line + 1)) covered.set(line + 1, id);
    }
    file.cover = coverFor(covered, file.features.consts ?? []);
  }
  return hardErrors;
}
function coverFor(covered, consts) {
  if (covered.size === 0) return () => void 0;
  return (line) => {
    const direct = covered.get(line);
    if (direct !== void 0) return direct;
    const statement = consts.find(([start, end]) => line >= start && line <= end);
    return statement ? covered.get(statement[0]) : void 0;
  };
}
function exemptionUsage() {
  const used = /* @__PURE__ */ new Set();
  return {
    mark: (id) => {
      if (id !== void 0) used.add(id);
    },
    count: () => used.size
  };
}

// scripts/shotgun-groups.mjs
var SHOTGUN_CLONE = "shotgun-clone";
var SHOTGUN_VALUESET = "shotgun-valueset";
var EXEMPT_HINT = "确属有意重复,在该行或上一行写「霰弹豁免：<理由>」";
function groupBy(files, pick) {
  const groups = /* @__PURE__ */ new Map();
  for (const file of files) {
    for (const member of pick(file)) {
      const list = groups.get(member.key) ?? [];
      list.push({ ...member, file });
      groups.set(member.key, list);
    }
  }
  return groups;
}
function fileCount(members) {
  return new Set(members.map((member) => member.file.abs)).size;
}
function lineage(member, cloneKeys) {
  const { fns } = member.file.features;
  const ancestors = /* @__PURE__ */ new Set();
  let exemptBy = member.file.cover(member.line);
  let parent = fns[member.index][5];
  while (parent !== -1 && parent !== void 0) {
    if (cloneKeys.has(fns[parent][0])) ancestors.add(fns[parent][0]);
    exemptBy ??= member.file.cover(fns[parent][1]);
    parent = fns[parent][5];
  }
  return { ancestors, exemptBy };
}
function disjoint(left, right) {
  for (const value of left) if (right.has(value)) return false;
  return true;
}
function clonePartner(member, members) {
  return members.find((other) => other.file.abs !== member.file.abs && disjoint(member.ancestors, other.ancestors));
}
function cloneFinding(member, partner) {
  return {
    file: member.file.rel,
    rule: SHOTGUN_CLONE,
    line: member.line,
    message: `${member.file.rel}:${member.line} 函数 ${member.name} 与 ${partner.file.rel}:${partner.line} 的 ${partner.name} 函数体相同——请保留一处并改为调用它;${EXEMPT_HINT}`
  };
}
function cloneFindingsOf(members) {
  const findings = [];
  const seen = /* @__PURE__ */ new Set();
  for (const member of members) {
    if (seen.has(member.file.abs)) continue;
    const partner = clonePartner(member, members);
    if (!partner) continue;
    seen.add(member.file.abs);
    findings.push(cloneFinding(member, partner));
  }
  return findings;
}
function isNoiseMember(member, noise) {
  const { fns } = member.file.features;
  let index = member.index;
  while (index !== -1 && index !== void 0) {
    if (noise.isCloneNoise(member.file, fns[index][2])) return true;
    index = fns[index][5];
  }
  return false;
}
function withoutNoise(members, noise) {
  if (!noise?.hasClones()) return members;
  const kept = members.filter((member) => !isNoiseMember(member, noise));
  if (kept.length < members.length) noise.add("registered", members.length - kept.length);
  return kept;
}
function cloneFindings(files, ownerFps, usage, noise = null) {
  const groups = groupBy(files, (file) => file.features.fns.map(([key, line, name], index) => ({ key, line, name, index })));
  const cloneKeys = new Set([...groups].filter(([, members]) => fileCount(members) >= 2).map(([key]) => key));
  const findings = [];
  for (const key of cloneKeys) {
    if (ownerFps.has(key)) continue;
    const members = withoutNoise(groups.get(key), noise).map((member) => ({ ...member, ...lineage(member, cloneKeys) }));
    for (const member of members) usage.mark(member.exemptBy);
    findings.push(...cloneFindingsOf(members.filter((member) => member.exemptBy === void 0)));
  }
  return findings;
}
function valuesetFinding(member, other, count) {
  return {
    file: member.file.rel,
    rule: SHOTGUN_VALUESET,
    line: member.line,
    message: `${member.file.rel}:${member.line} 取值集合 ${member.display} 在 ${count} 个文件里各写一份(另见 ${other.file.rel}:${other.line})——请定义在一处并引用;确属不同口径写「霰弹豁免：<理由>」`
  };
}
function isNoiseGroup(key, all, noise) {
  if (!noise) return false;
  noise.seeValues(key);
  if (fileCount(all) < 2) return false;
  const kind = noise.valuesetKind(key);
  if (kind) noise.add(kind, fileCount(all));
  return Boolean(kind);
}
function valuesetFindings(files, ownerKeys, usage, noise = null) {
  const groups = groupBy(
    files,
    (file) => file.features.colls.filter((item) => item[4] === 1).map(([key, display, line]) => ({ key, display, line }))
  );
  const findings = [];
  for (const [key, all] of groups) {
    if (ownerKeys.has(key) || isNoiseGroup(key, all, noise) || fileCount(all) < 2) continue;
    const members = all.filter((member) => {
      const exemptBy = member.file.cover(member.line);
      usage.mark(exemptBy);
      return exemptBy === void 0;
    });
    const count = fileCount(members);
    if (count < 2) continue;
    const firstPerFile = /* @__PURE__ */ new Map();
    for (const member of members) if (!firstPerFile.has(member.file.abs)) firstPerFile.set(member.file.abs, member);
    for (const member of firstPerFile.values()) {
      const other = members.find((candidate) => candidate.file.abs !== member.file.abs);
      findings.push(valuesetFinding(member, other, count));
    }
  }
  return findings;
}

// scripts/shotgun-owners.mjs
import { existsSync as existsSync2, readdirSync, readFileSync as readFileSync2, statSync as statSync2 } from "node:fs";
import path2 from "node:path";
var TS_TEST = /\.test\.tsx?$/;
var WALK_SKIP = /* @__PURE__ */ new Set(["node_modules", ".git", ".next", "dist", "build", "coverage", ".turbo", ".venv", "__pycache__"]);
var CJK = /[㐀-鿿]/g;
var IDENTIFIER_LIKE = /^[A-Za-z_][A-Za-z0-9_]*$/;
function hasTsSide(rule) {
  return languageOf(rule.owner.path) === "ts" || rule.mirrors.some((mirror) => languageOf(mirror.path) === "ts");
}
function isFile(abs) {
  return existsSync2(abs) && statSync2(abs).isFile();
}
function targetErrors(rule, target, role, env) {
  const abs = path2.resolve(env.registryRoot, target.path);
  if (!isFile(abs)) {
    return [registryError(rule.line, `规则「${rule.name}」的${role}文件 ${target.path} 不存在——${role}已改名或删除，请更新登记。`)];
  }
  if (!target.symbol || languageOf(target.path) !== "ts") return [];
  if (hasSymbol(env.featuresOf(abs)?.syms, target.symbol)) return [];
  return [registryError(rule.line, `规则「${rule.name}」的${role} ${target.raw} 在文件里找不到 ${target.symbol}——${role}已改名或删除，请更新登记。`)];
}
function fixtureErrors(rule, env) {
  if (rule.mirrors.length > 0 && !rule.fixture) {
    return [registryError(rule.line, `规则「${rule.name}」登记了 mirror 但没有 fixture——两份实现必须读同一份夹具文件:请补 fixture,并让两边的测试都读它。`)];
  }
  if (!rule.fixture) return [];
  if (!existsSync2(path2.resolve(env.registryRoot, rule.fixture))) {
    return [registryError(rule.line, `规则「${rule.name}」的 fixture ${rule.fixture} 不存在——请创建这份夹具或更正路径。`)];
  }
  if (!hasTsSide(rule)) return [];
  const basename = path2.posix.basename(rule.fixture);
  if (env.tsTestTexts().some((text) => text.includes(basename))) return [];
  return [registryError(rule.line, `规则「${rule.name}」的夹具 ${basename} 没有被任何 TS 测试(*.test.ts / *.test.tsx)读到——请在 TS 一侧的测试里读这份夹具。`)];
}
function hasForbid(forbid) {
  return [forbid.values, forbid.calls, forbid.regex, forbid.columns, forbid.attrs].some((list) => list.length > 0);
}
function emptyOwnerErrors(rule, env) {
  if (!rule.owner.symbol || languageOf(rule.owner.path) !== "ts" || hasForbid(rule.forbid)) return [];
  const features = env.featuresOf(path2.resolve(env.registryRoot, rule.owner.path));
  if (!features || !hasSymbol(features.syms, rule.owner.symbol)) return [];
  const ing = ownerIngredients(rule, features);
  if (ing.colls.size + ing.res.size + ing.lits.size + ing.fps.size > 0) return [];
  return [registryError(rule.line, `规则「${rule.name}」的属主 ${rule.owner.raw}——属主里没有可提取的特征，请在 forbid 里写明(values / calls / regex)。`)];
}
function validateRules(rules, env) {
  const errors = [];
  for (const rule of rules) {
    const missing = targetErrors(rule, rule.owner, "属主", env);
    errors.push(...missing);
    for (const mirror of rule.mirrors) errors.push(...targetErrors(rule, mirror, "镜像", env));
    errors.push(...fixtureErrors(rule, env));
    if (missing.length === 0) errors.push(...emptyOwnerErrors(rule, env));
  }
  return errors;
}
function tsTestTextLoader(registryRoot) {
  let cache = null;
  return () => {
    cache ??= walkTests(registryRoot, []).map((file) => readFileSync2(file, "utf8"));
    return cache;
  };
}
function walkTests(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!WALK_SKIP.has(entry.name)) walkTests(path2.join(dir, entry.name), out);
    } else if (TS_TEST.test(entry.name)) {
      out.push(path2.join(dir, entry.name));
    }
  }
  return out;
}
function isDistinctiveString(text) {
  if ((text.match(CJK) ?? []).length >= 2) return true;
  return text.length >= 6 && !IDENTIFIER_LIKE.test(text);
}
function ownerRange(rule, features) {
  if (!rule.owner.symbol) return [0, Number.POSITIVE_INFINITY];
  return hasSymbol(features.syms, rule.owner.symbol) ? features.syms[rule.owner.symbol] : [0, 0];
}
function owned(items, range, keep) {
  return items.filter((item) => item.pos >= range[0] && item.pos < range[1] && keep(item.key));
}
function extractOwned(out, features, range, ignore) {
  const colls = features.colls.map(([key, display, , pos]) => ({ key, display, pos }));
  for (const item of owned(colls, range, (key) => !ignore.ignoreSets.has(key))) out.colls.set(item.key, item.display);
  const res = features.res.map(([key, , pos]) => ({ key, pos }));
  for (const item of owned(res, range, (key) => !ignore.ignoreStrings.has(key))) out.res.add(item.key);
  const lits = features.lits.map(([key, , pos]) => ({ key, pos }));
  for (const item of owned(lits, range, (key) => isAutoString(key, ignore))) out.lits.add(item.key);
  const fns = features.fns.map(([key, , , pos]) => ({ key, pos }));
  for (const item of owned(fns, range, () => true)) out.fps.add(item.key);
}
function isAutoString(tagged, ignore) {
  return tagged.startsWith("s:") && isDistinctiveString(tagged.slice(2)) && !ignore.ignoreStrings.has(tagged.slice(2));
}
function ownerIngredients(rule, features) {
  const out = { colls: /* @__PURE__ */ new Map(), res: /* @__PURE__ */ new Set(), lits: /* @__PURE__ */ new Set(), fps: /* @__PURE__ */ new Set(), calls: new Set(rule.forbid.calls) };
  if (features) extractOwned(out, features, ownerRange(rule, features), rule.forbid);
  for (const source of rule.forbid.regex) out.res.add(source);
  for (const value of rule.forbid.values) out.lits.add(taggedValue(value));
  return out;
}

// scripts/shotgun-noise.mjs
var TEST_SUPPORT_FILE = /(?:\.(?:test-mocks|test-support|test-kit|mocks|fixtures?)|-test-kit)\.(?:ts|tsx|mts)$/;
function isTestSupportFile(rel) {
  return TEST_SUPPORT_FILE.test(rel);
}
var PUNCTUATION_ONLY = /^[^\p{L}\p{N}]*$/u;
var SIGNED_ZERO = /* @__PURE__ */ new Set(["-0", "+0"]);
var CHINESE_NUMERAL = /^[一二三四五六七八九十百千零〇两]+$/u;
var TYPE_NAMES = /* @__PURE__ */ new Set([
  "int",
  "float",
  "str",
  "bool",
  "bytes",
  "number",
  "string",
  "boolean",
  "bigint",
  "symbol",
  "object",
  "undefined",
  "function",
  "null",
  "list",
  "dict",
  "tuple",
  "set"
]);
var BUILTIN_NOISE = [
  ["punctuation", (member) => PUNCTUATION_ONLY.test(member) || SIGNED_ZERO.has(member)],
  ["chinese-numeral", (member) => CHINESE_NUMERAL.test(member)],
  ["type-name", (member) => TYPE_NAMES.has(member)]
];
function builtinNoiseOf(key) {
  let tagged;
  try {
    tagged = JSON.parse(key);
  } catch {
    return null;
  }
  if (!Array.isArray(tagged) || tagged.length === 0) return null;
  const members = tagged.map((value) => value === "null" ? "null" : String(value).slice(2));
  const hit = BUILTIN_NOISE.find(([, matches]) => members.every(matches));
  return hit ? hit[0] : null;
}
function noiseContext(entries = [], { cloneKeyOf = () => null } = {}) {
  const values = new Map(entries.filter((entry) => entry.kind === "values").map((entry) => [entry.key, entry]));
  const clones = new Map(entries.filter((entry) => entry.kind === "clone").map((entry) => [entry.target.key, entry]));
  const counts = { builtin: 0, registered: 0 };
  const matchedValues = /* @__PURE__ */ new Set();
  return {
    counts,
    /** 这组取值是不是噪声:-> "builtin" | "registered" | null(内置优先)。 */
    valuesetKind(key) {
      if (builtinNoiseOf(key)) return "builtin";
      if (values.has(key)) {
        matchedValues.add(key);
        return "registered";
      }
      return null;
    },
    /** 登记过的取值集合在本侧代码里出现过(哪怕只在一个文件里),不算陈旧。 */
    seeValues(key) {
      if (values.has(key)) matchedValues.add(key);
    },
    hasClones: () => clones.size > 0,
    isCloneNoise(file, name) {
      return clones.size > 0 && clones.has(cloneKeyOf(file, name));
    },
    add(kind, count) {
      counts[kind] += count;
    },
    /** 登记了却在本侧代码里一处也没出现的取值集合(只提示)。 */
    staleValues: () => [...values.values()].filter((entry) => !matchedValues.has(entry.key))
  };
}

// scripts/shotgun-report.mjs
var REPORT_LIMIT = 30;
var MIN_COMPARISON_FILES = 5;
var MIN_LABEL_MAP_FILES = 2;
function collect(files, kind, pickDisplay) {
  const groups = /* @__PURE__ */ new Map();
  for (const file of files) {
    for (const item of file.features[kind]) {
      const group = groups.get(item[0]) ?? { display: pickDisplay(item), byFile: /* @__PURE__ */ new Map() };
      if (!group.byFile.has(file.abs)) group.byFile.set(file.abs, { rel: file.rel, line: item[item.length - 1] });
      groups.set(item[0], group);
    }
  }
  return groups;
}
function candidates(groups, minFiles, label, changed) {
  const out = [];
  for (const group of groups.values()) {
    if (group.byFile.size < minFiles) continue;
    const touched = [...group.byFile].filter(([abs]) => changed.has(abs)).map(([, at]) => at);
    if (touched.length === 0) continue;
    const where = touched.slice(0, 3).map((at) => `${at.rel}:${at.line}`).join("、");
    out.push({ files: group.byFile.size, text: `${label} ${group.display} 出现在 ${group.byFile.size} 个文件(本次改动:${where})` });
  }
  return out;
}
function buildReport(files, changed) {
  if (changed.size === 0) return [];
  const comparisons = collect(files, "cmps", (item) => item[0]);
  const labelMaps = collect(files, "maps", (item) => item[1]);
  return [
    ...candidates(comparisons, MIN_COMPARISON_FILES, "比较", changed),
    ...candidates(labelMaps, MIN_LABEL_MAP_FILES, "标签映射", changed)
  ].sort((a, b) => b.files - a.files || a.text.localeCompare(b.text)).slice(0, REPORT_LIMIT).map((entry) => entry.text);
}

// scripts/shotgun-core.mjs
var SHOTGUN_OWNER = "shotgun-owner";
var SHOTGUN_RULES = [SHOTGUN_CLONE, SHOTGUN_VALUESET, SHOTGUN_OWNER];
var DEFAULT_MIN_NODES = 40;
var SCANNED = /\.(?:ts|tsx|mts|cts)$/;
var DECLARATION = /\.d\.[cm]?ts$/;
var SKIPPED_DIRS = /* @__PURE__ */ new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  "coverage",
  ".turbo",
  "test-results",
  "playwright-report",
  "storybook-static",
  "generated"
]);
function toPosix(file) {
  return file.split(path3.sep).join("/");
}
function walk(abs, out) {
  const stat = statSync3(abs, { throwIfNoEntry: false });
  if (!stat) return out;
  if (!stat.isDirectory()) {
    if (SCANNED.test(abs) && !DECLARATION.test(abs)) out.push(abs);
    return out;
  }
  for (const entry of readdirSync2(abs)) {
    if (!SKIPPED_DIRS.has(entry)) walk(path3.join(abs, entry), out);
  }
  return out;
}
function collectProductionFiles({ cwd, targets, isTestFile, isIgnored = () => false }) {
  const all = new Set(targets.flatMap((target) => walk(path3.resolve(cwd, target), [])));
  return [...all].filter((abs) => {
    const rel = toPosix(path3.relative(cwd, abs));
    return !rel.split("/").some((segment) => SKIPPED_DIRS.has(segment)) && !isTestFile(rel) && !isTestSupportFile(rel) && !isIgnored(abs, rel);
  }).sort();
}
function readRegistry(registryRoot) {
  const registryPath = registryRoot ? path3.join(registryRoot, REGISTRY_FILE) : null;
  if (!registryPath || !existsSync3(registryPath)) return { found: false, rules: [], exclude: [], noise: [], errors: [] };
  return { found: true, ...parseRegistry(readFileSync3(registryPath, "utf8")) };
}
function excludedBy(exclude, rel) {
  const padded = `/${rel}`;
  return exclude.some((fragment) => padded.includes(fragment));
}
function loadRules({ rules, noise, errors }, registryRoot, store) {
  const env = { registryRoot, featuresOf: (abs) => store.get(abs), tsTestTexts: tsTestTextLoader(registryRoot) };
  const landing = validateRules(rules, env);
  const owners = rules.filter((rule) => languageOf(rule.owner.path) === "ts").map((rule) => {
    const ownerAbs = path3.resolve(registryRoot, rule.owner.path);
    const mirrors = new Set(rule.mirrors.map((mirror) => path3.resolve(registryRoot, mirror.path)));
    const features = existsSync3(ownerAbs) ? store.get(ownerAbs) : null;
    return { rule, ownerAbs, mirrors, ingredients: ownerIngredients(rule, features) };
  });
  const noiseErrors = noiseLandingErrors(noise, owners, { registryRoot });
  return { owners, noise: noise.filter((entry) => !noiseErrors.has(entry)), errors: [...errors, ...landing, ...noiseErrors.values()] };
}
function textHasSymbol(abs, symbol) {
  const name = symbol.slice(symbol.lastIndexOf(".") + 1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w$])${name}(?![\\w$])`, "u").test(readFileSync3(abs, "utf8"));
}
function cloneTargetProblem(entry, { registryRoot }) {
  const { target } = entry;
  const abs = path3.resolve(registryRoot, target.path);
  if (!existsSync3(abs) || !statSync3(abs).isFile()) return `噪声登记的 clone 文件 ${target.path} 不存在——已移动或删除，请更新或删掉这条登记。`;
  if (textHasSymbol(abs, target.symbol)) return null;
  return `噪声登记的 clone ${target.raw} 在文件里找不到 ${target.symbol}——已改名或删除，请更新或删掉这条登记。`;
}
function noiseLandingErrors(noise, owners, env) {
  const errors = /* @__PURE__ */ new Map();
  for (const entry of noise) {
    if (entry.kind === "clone") {
      const problem = cloneTargetProblem(entry, env);
      if (problem) errors.set(entry, registryError(entry.line, problem));
      continue;
    }
    const owner = owners.find((candidate) => candidate.ingredients.colls.has(entry.key));
    if (owner) {
      errors.set(
        entry,
        registryError(entry.line, `噪声登记的取值集合 ${entry.display} 是规则「${owner.rule.name}」的属主取值——属主规则不能同时登记为噪声，请删掉这条噪声登记。`)
      );
    }
  }
  return errors;
}
var OWNER_KINDS = [
  ["colls", "colls", (item, ing) => `取值集合 ${ing.colls.get(item[0])}`],
  ["res", "res", (item) => `正则 /${item[0]}/`],
  ["lits", "lits", (item) => `常量 ${item[0].startsWith("s:") ? JSON.stringify(displayValue(item[0])) : displayValue(item[0])}`],
  ["fns", "fps", () => "函数体(与属主里的函数相同)"],
  ["calls", "calls", (item) => `调用 ${item[0]}()`]
];
function lineOf(kind, item) {
  return kind === "colls" ? item[2] : item[1];
}
function ownerFinding(file, line, owner, feature) {
  return {
    file: file.rel,
    rule: SHOTGUN_OWNER,
    line,
    message: `${file.rel}:${line} 用到了规则「${owner.rule.name}」的${feature},该规则的属主是 ${owner.rule.owner.raw}——请改为调用属主;确属不同口径写「霰弹豁免：<理由>」`
  };
}
function ownerFindingsFor(file, owners, usage) {
  const findings = /* @__PURE__ */ new Map();
  const active = owners.filter((owner) => owner.ownerAbs !== file.abs && !owner.mirrors.has(file.abs));
  if (active.length === 0) return [];
  for (const [kind, set, describe] of OWNER_KINDS) {
    for (const item of file.features[kind]) {
      const matched = active.filter((owner) => owner.ingredients[set].has(item[0]));
      if (matched.length === 0) continue;
      const line = lineOf(kind, item);
      const exemptBy = file.cover(line);
      usage.mark(exemptBy);
      if (exemptBy !== void 0) continue;
      for (const owner of matched) {
        const id = `${owner.rule.name}|${kind}|${item[0]}`;
        if (!findings.has(id)) findings.set(id, ownerFinding(file, line, owner, describe(item, owner.ingredients)));
      }
    }
  }
  return [...findings.values()];
}
function ownerUnion(owners, set) {
  const out = /* @__PURE__ */ new Set();
  for (const owner of owners) for (const key of owner.ingredients[set].keys()) out.add(key);
  return out;
}
function sortFindings(findings) {
  return findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
}
function findAll(files, owners, usage, noise) {
  return [
    ...files.flatMap((file) => ownerFindingsFor(file, owners, usage)),
    ...cloneFindings(files, ownerUnion(owners, "fps"), usage, noise),
    ...valuesetFindings(files, ownerUnion(owners, "colls"), usage, noise)
  ];
}
function noiseSummary(noise) {
  const warnings = noise.staleValues().map(
    (entry) => `${REGISTRY_FILE}:${entry.line} 噪声登记的取值集合 ${entry.display} 当前在 TS 代码里没有任何出处——只用于 Python 侧可忽略，否则已无用，可删掉这条登记`
  );
  return { ...noise.counts, warnings };
}
function scanShotgun(options) {
  const { ts, cwd, targets, isTestFile, isIgnored, minNodes = DEFAULT_MIN_NODES, cachePath = null, changedFiles: changedFiles2 = null } = options;
  const registryRoot = options.registryRoot ?? options.repoRoot ?? null;
  const store = openFeatureStore({ ts, cachePath, minNodes });
  const registry = readRegistry(registryRoot);
  const skipped = (abs, rel) => excludedBy(registry.exclude, rel) || (isIgnored?.(abs, rel) ?? false);
  const files = collectProductionFiles({ cwd, targets, isTestFile, isIgnored: skipped }).map((abs) => ({ abs, rel: toPosix(path3.relative(cwd, abs)), features: store.get(abs) })).filter((file) => file.features);
  const { owners, noise: noiseEntries, errors } = loadRules(registry, registryRoot, store);
  const exemptErrors = prepareExemptions(files);
  const usage = exemptionUsage();
  const noise = noiseContext(noiseEntries, {
    cloneKeyOf: (file, name) => registryRoot ? `${toPosix(path3.relative(registryRoot, file.abs))}::${name}` : null
  });
  const findings = sortFindings(findAll(files, owners, usage, noise));
  const report = changedFiles2 ? buildReport(files, new Set(changedFiles2)) : [];
  store.save();
  return {
    findings,
    hardErrors: [...errors, ...exemptErrors],
    report,
    exemptions: usage.count(),
    noise: noiseSummary(noise),
    registryFound: registry.found,
    stats: { files: files.length, ...store.stats }
  };
}

// scripts/shotgun-smells.mjs
import { spawnSync } from "node:child_process";
import { existsSync as existsSync4 } from "node:fs";
import path4 from "node:path";
function findRepoRoot(cwd) {
  let dir = path4.resolve(cwd);
  for (; ; ) {
    if (existsSync4(path4.join(dir, ".git"))) return dir;
    const parent = path4.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
function findRegistryRoot(cwd) {
  let dir = path4.resolve(cwd);
  for (; ; ) {
    if (existsSync4(path4.join(dir, REGISTRY_FILE))) return dir;
    const parent = path4.dirname(dir);
    if (existsSync4(path4.join(dir, ".git")) || parent === dir) return null;
    dir = parent;
  }
}
function git(repoRoot, args) {
  const result = spawnSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  });
  return result.status === 0 ? result.stdout : null;
}
function changeBase(repoRoot) {
  for (const ref of ["origin/main", "main"]) {
    const base = git(repoRoot, ["merge-base", "HEAD", ref]);
    if (base) return base.trim();
  }
  return git(repoRoot, ["rev-parse", "--verify", "HEAD"])?.trim() || null;
}
function changedFiles(repoRoot) {
  if (!repoRoot) return null;
  const base = changeBase(repoRoot);
  if (!base) return null;
  const diff = git(repoRoot, ["diff", "--name-only", "-z", base]);
  const untracked = git(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (diff === null || untracked === null) return null;
  return `${diff}\0${untracked}`.split("\0").filter(Boolean).map((rel) => path4.resolve(repoRoot, rel));
}
function missingRegistryError(baselineFiles, result) {
  if (result.registryFound) return null;
  const owned2 = Object.values(baselineFiles ?? {}).some((rules) => (rules?.[SHOTGUN_OWNER] ?? []).length > 0);
  if (!owned2) return null;
  return {
    file: REGISTRY_FILE,
    line: 0,
    rule: REGISTRY_RULE,
    message: `基线里有 ${SHOTGUN_OWNER} 的存量,但从运行目录往上(到 git 仓库根为止)找不到 ${REGISTRY_FILE}——登记表被删或挪走了:请恢复它;确实要撤销全部属主规则,就留一份 {"rules": []} 再用 --update 收紧基线。`
  };
}
function reportHardErrors(result) {
  if (result.hardErrors.length === 0) return false;
  console.error(`霰弹门禁硬失败(${result.hardErrors.length} 处,不进基线,必须修好):`);
  for (const error of result.hardErrors) console.error(`  - ${error.message}`);
  console.error("");
  return true;
}
var COUNT_CHANGE = /违规 (\d+) -> (\d+) 条/;
function reportShotgunDetails(regressions, result) {
  for (const rule of SHOTGUN_RULES) {
    const byFile = /* @__PURE__ */ new Map();
    for (const finding of result.findings.filter((item) => item.rule === rule)) {
      const regression = regressions.find((line) => line.startsWith(`${finding.file} [${rule}]`));
      if (!regression) continue;
      const entry = byFile.get(finding.file) ?? { regression, messages: [] };
      entry.messages.push(finding.message);
      byFile.set(finding.file, entry);
    }
    for (const [file, { regression, messages }] of byFile) {
      const counts = COUNT_CHANGE.exec(regression);
      const added = counts ? Number(counts[2]) - Number(counts[1]) : messages.length;
      console.error(`
${file} [${rule}] 该文件全部霰弹位置(其中 ${added} 条为新增):`);
      for (const message of messages) console.error(`  - ${message}`);
    }
  }
}
function reportExemptions(result) {
  if (result.exemptions > 0) console.log(`霰弹豁免在用 ${result.exemptions} 处。`);
  const noise = result.noise ?? { builtin: 0, registered: 0, warnings: [] };
  console.log(`检测器噪声忽略 ${noise.builtin + noise.registered} 处(内置 ${noise.builtin} / 登记 ${noise.registered})。`);
  for (const warning of noise.warnings) console.log(`  提示:${warning}`);
}
function reportCandidates(result) {
  if (result.report.length === 0) return;
  console.log("\n霰弹候选(仅供评审):");
  for (const line of result.report) console.log(`  - ${line}`);
}

// scripts/shotgun-standalone.mjs
var DEFAULT_BASELINE = ".shotgun-baseline.json";
var DEFAULT_TEST_PATTERNS = [
  /\.(?:test|spec)\.[cm]?[jt]sx?$/,
  /\/__tests__\//,
  /\/tests?\//,
  /\/e2e\//,
  /\.d\.ts$/,
  /\/(?:generated|__generated__)\//,
  /\.generated\.[cm]?[jt]sx?$/
];
var BASELINE_COMMENT = "霰弹门禁(shotgun-check.mjs)的存量基线,由 --update 生成。key 是文件路径,每条规则每处记 1。`rules` 是本基线管辖的规则,不在名单里的规则只提示、下次 --update 时冻结存量。口径见 EasyUI docs/GATES.md「霰弹门禁」。这份文件只应该变小,不要手改。";
var UsageError = class extends Error {
};
function toPattern(source) {
  try {
    return new RegExp(source);
  } catch (error) {
    throw new UsageError(`--test-pattern 不是合法的正则:${source}(${error.message})`);
  }
}
var VALUE_FLAGS = /* @__PURE__ */ new Set(["--baseline", "--test-pattern", "--exclude"]);
function applyValue(flag, value, options) {
  if (flag === "--baseline") options.baseline = value;
  else if (flag === "--exclude") options.excludes.push(value.replace(/\\/g, "/"));
  else options.testPatterns.push(toPattern(value));
}
function applyFlag(arg, options) {
  if (arg === "--update") options.update = true;
  else if (arg === "--no-cache") options.cache = false;
  else if (arg !== "--targets") throw new UsageError(`无法识别的参数 ${arg};用法见 scripts/shotgun-standalone.mjs 顶部注释。`);
}
function parseArgs(argv) {
  const options = { targets: [], baseline: DEFAULT_BASELINE, update: false, cache: true, testPatterns: [], excludes: [] };
  let pending = null;
  let inTargets = false;
  for (const arg of argv) {
    if (pending) {
      if (arg.startsWith("--")) throw new UsageError(`${pending} 后面缺少值。`);
      applyValue(pending, arg, options);
      pending = null;
    } else if (inTargets && !arg.startsWith("--")) {
      options.targets.push(arg);
    } else {
      inTargets = arg === "--targets";
      if (VALUE_FLAGS.has(arg)) pending = arg;
      else applyFlag(arg, options);
    }
  }
  if (pending) throw new UsageError(`${pending} 后面缺少值。`);
  if (options.targets.length === 0) throw new UsageError("必须用 --targets 指定至少一个扫描目录。");
  return options;
}
function assertTargetsExist(cwd, targets) {
  const missing = targets.filter((target) => !existsSync5(path5.resolve(cwd, target)));
  if (missing.length === 0) return;
  throw new UsageError(
    `--targets 里这些路径不存在(相对 ${cwd}):${missing.join(", ")}。
路径拼错会扫出 0 个文件,看起来像存量全清了 —— 所以这里直接退出,不给假绿。`
  );
}
async function loadTypescript(cwd) {
  let resolved;
  try {
    resolved = createRequire(path5.join(cwd, "package.json")).resolve("typescript");
  } catch {
    throw new UsageError(
      `在 ${cwd} 下找不到 typescript:霰弹门禁要用宿主自己的 typescript 解析源码。
请先在该项目里安装(例如 pnpm add -D typescript / npm i -D typescript),再重跑。`
    );
  }
  const mod = await import(pathToFileURL(resolved).href);
  return mod.default ?? mod;
}
function standaloneCachePath(root, selfFile = fileURLToPath2(import.meta.url)) {
  const tag = createHash3("sha1").update(readFileSync4(selfFile)).digest("hex").slice(0, 8);
  return defaultCachePath(root).replace(/-ts\.json$/, `-ts-${tag}.json`);
}
function isTestPath(rel, patterns) {
  const probe = `/${rel}`;
  return patterns.some((pattern) => pattern.test(probe));
}
function readBaseline(baselinePath, displayName) {
  if (!existsSync5(baselinePath)) {
    const self = path5.relative(process2.cwd(), process2.argv[1] ?? "shotgun-check.mjs") || "shotgun-check.mjs";
    throw new UsageError(`缺少基线文件 ${displayName};先跑 node ${self} --targets … --update 生成。`);
  }
  let baseline;
  try {
    const json = JSON.parse(readFileSync4(baselinePath, "utf8"));
    baseline = { files: json.files ?? {}, rules: Array.isArray(json.rules) ? json.rules : [] };
  } catch (error) {
    throw new UsageError(`基线文件无法解析: ${displayName} — ${error.message}`);
  }
  assertOwnBaseline(baseline, displayName);
  return baseline;
}
function foundOf(findings) {
  const found = {};
  for (const finding of [...findings].sort((a, b) => a.file.localeCompare(b.file) || a.rule.localeCompare(b.rule))) {
    ((found[finding.file] ??= {})[finding.rule] ??= []).push(1);
  }
  return found;
}
var descending = (values) => [...values ?? []].sort((a, b) => b - a);
function verdictOf(now, was) {
  if (now.length > was.length || now.some((value, index) => value > was[index])) return "regression";
  return now.length < was.length || now.some((value, index) => value !== was[index]) ? "improvement" : null;
}
function regressionLine(file, rule, now, was) {
  return `${file} [${rule}] 违规 ${was.length} -> ${now.length} 条;当前数值 ${JSON.stringify(now)}(基线 ${JSON.stringify(was)})`;
}
function ruleVerdicts(file, current, frozen, out) {
  const rules = [.../* @__PURE__ */ new Set([...Object.keys(current), ...Object.keys(frozen)])].sort();
  for (const rule of rules) {
    const now = descending(current[rule]);
    const was = descending(frozen[rule]);
    const verdict = verdictOf(now, was);
    if (verdict === "regression") out.regressions.push(regressionLine(file, rule, now, was));
    else if (verdict) out.improvements.push(`${file} [${rule}] ${was.length} -> ${now.length} 条`);
  }
}
function splitAdopted(found, adoptedRules) {
  const adopted = new Set(adoptedRules);
  const mine = {};
  const pending = {};
  for (const [file, rules] of Object.entries(found)) {
    for (const [rule, values] of Object.entries(rules)) {
      if (adopted.has(rule)) (mine[file] ??= {})[rule] = values;
      else pending[rule] = (pending[rule] ?? 0) + values.length;
    }
  }
  return { mine, pending };
}
function judge(found, baseline, fileExists) {
  const { mine, pending } = splitAdopted(found, baseline.rules);
  const verdicts = { regressions: [], improvements: [], pending };
  const files = [.../* @__PURE__ */ new Set([...Object.keys(mine), ...Object.keys(baseline.files)])].sort();
  for (const file of files) {
    if (file in mine || fileExists(file)) {
      ruleVerdicts(file, mine[file] ?? {}, baseline.files[file] ?? {}, verdicts);
    } else {
      verdicts.improvements.push(`${file} 基线里的文件已不存在(死 key),--update 可以清掉`);
    }
  }
  return verdicts;
}
function countViolations(found) {
  return Object.values(found).reduce((total, rules) => total + Object.values(rules).reduce((sum, values) => sum + values.length, 0), 0);
}
function reportRegressions(regressions) {
  console.error(`霰弹门禁失败(${regressions.length} 处回退):`);
  for (const line of regressions) console.error(`  - ${line}`);
  console.error(
    "\n请逐条处理:同一条规则只保留一处、其余改为调用它;确属有意写成不同口径,在该行或上一行写「霰弹豁免：<理由>」。\n不要手改基线;基线只在存量被修好之后用 --update 收紧。"
  );
}
function reportImprovements(improvements) {
  if (improvements.length === 0) return;
  console.log(`有 ${improvements.length} 处优于基线,可以跑 --update 收紧:`);
  for (const line of improvements.slice(0, 20)) console.log(`  - ${line}`);
  if (improvements.length > 20) console.log(`  ... 另有 ${improvements.length - 20} 处`);
}
function reportPending(pending, update) {
  const entries = Object.entries(pending);
  if (entries.length === 0) return;
  const summary = entries.map(([rule, count]) => `${rule} ${count} 条`).join("、");
  console.log(
    update ? `新规则的存量已冻结进基线:${summary}。` : `基线尚未纳入的规则(本次不判定):${summary}。跑 --update 冻结存量。`
  );
}
function assertOwnBaseline(baseline, displayName) {
  const foreign = baseline.rules.filter((rule) => !SHOTGUN_RULES.includes(rule));
  if (foreign.length === 0) return;
  throw new UsageError(
    `${displayName} 还管着别的规则(${foreign.join("、")}),霰弹独立版只能写自己的基线。
请换一个文件名(默认 .shotgun-baseline.json)。`
  );
}
function writeBaseline(baselinePath, found) {
  const payload = { _comment: BASELINE_COMMENT, rules: SHOTGUN_RULES, files: found };
  writeFileSync2(baselinePath, `${JSON.stringify(payload, null, 2)}
`);
}
function updateBaseline(context) {
  const { baselinePath, found, options, fileExists } = context;
  if (existsSync5(baselinePath)) {
    const baseline = readBaseline(baselinePath, options.baseline);
    const { regressions, pending } = judge(found, baseline, fileExists);
    if (regressions.length > 0) {
      reportRegressions(regressions);
      console.error("\n--update 拒绝执行:基线只能变小。先把上面的回退修掉。");
      return 1;
    }
    reportPending(pending, true);
  }
  writeBaseline(baselinePath, found);
  console.log(`基线已更新:${Object.keys(found).length} 个文件 / ${countViolations(found)} 条存量违规 -> ${options.baseline}`);
  return 0;
}
function checkBaseline(context) {
  const { baselinePath, found, options, fileExists, shotgun } = context;
  const baseline = readBaseline(baselinePath, options.baseline);
  const { regressions, improvements, pending } = judge(found, baseline, fileExists);
  if (regressions.length > 0) {
    reportRegressions(regressions);
    reportShotgunDetails(regressions, shotgun);
    return 1;
  }
  console.log(
    `霰弹门禁通过:扫描 ${shotgun.stats.files} 个生产文件,${Object.keys(found).length} 个文件 / ${countViolations(found)} 条存量违规,未超基线。`
  );
  reportExemptions(shotgun);
  reportImprovements(improvements);
  reportPending(pending, false);
  return 0;
}
async function scan(options, cwd) {
  const ts = await loadTypescript(cwd);
  const repoRoot = findRepoRoot(cwd);
  const registryRoot = findRegistryRoot(cwd);
  const patterns = [...DEFAULT_TEST_PATTERNS, ...options.testPatterns];
  return scanShotgun({
    ts,
    cwd,
    registryRoot,
    targets: options.targets,
    isTestFile: (rel) => isTestPath(rel, patterns),
    isIgnored: (abs, rel) => options.excludes.some((part) => rel.includes(part)),
    cachePath: options.cache ? standaloneCachePath(registryRoot ?? repoRoot ?? cwd) : null,
    changedFiles: changedFiles(repoRoot)
  });
}
function addMissingRegistry(baselinePath, shotgun) {
  if (!existsSync5(baselinePath)) return;
  try {
    const error = missingRegistryError(JSON.parse(readFileSync4(baselinePath, "utf8")).files, shotgun);
    if (error) shotgun.hardErrors.push(error);
  } catch {
  }
}
async function main(argv, cwdArg = process2.cwd()) {
  const cwd = path5.resolve(cwdArg);
  const options = parseArgs(argv);
  assertTargetsExist(cwd, options.targets);
  const shotgun = await scan(options, cwd);
  if (shotgun.stats.files === 0) {
    throw new UsageError(`--targets 下没有可扫描的 .ts / .tsx 生产文件(${options.targets.join(" ")}):看起来是路径或 --test-pattern 配错了,不给假绿。`);
  }
  addMissingRegistry(path5.resolve(cwd, options.baseline), shotgun);
  const hardFailure = reportHardErrors(shotgun);
  const context = {
    options,
    shotgun,
    found: foundOf(shotgun.findings),
    baselinePath: path5.resolve(cwd, options.baseline),
    fileExists: (rel) => existsSync5(path5.resolve(cwd, rel))
  };
  let code;
  if (options.update && hardFailure) {
    console.error("--update 拒绝执行:先修好上面的霰弹门禁硬失败(登记表 / 豁免理由)。");
    code = 1;
  } else {
    code = options.update ? updateBaseline(context) : checkBaseline(context);
  }
  reportCandidates(shotgun);
  return hardFailure ? 1 : code;
}
function isEntryPoint() {
  const entry = process2.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath2(import.meta.url));
  } catch {
    return false;
  }
}
if (isEntryPoint()) {
  try {
    process2.exitCode = await main(process2.argv.slice(2));
  } catch (error) {
    console.error(error instanceof UsageError ? error.message : error?.stack ?? String(error));
    process2.exitCode = 2;
  }
}
export {
  DEFAULT_BASELINE,
  DEFAULT_TEST_PATTERNS,
  foundOf,
  judge,
  loadTypescript,
  main,
  parseArgs,
  standaloneCachePath
};
