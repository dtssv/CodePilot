#!/usr/bin/env node
// Request-input ledger gate: every StreamChatOptions key must be accounted for
// as wire-visible or host-only, and every wire-visible key must be classified as
// content or control. TypeScript's exhaustiveness check is compile-time proof;
// this script is the independent CI-readable inventory so a broken type-only
// assertion cannot silently turn into an unclassified provider input channel.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("..", import.meta.url));

function parseSource(path) {
  const text = readFileSync(path, "utf8");
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function interfaceKeys(path, interfaceName) {
  const source = parseSource(path);
  for (const statement of source.statements) {
    if (!ts.isInterfaceDeclaration(statement) || statement.name.text !== interfaceName) continue;
    return statement.members.flatMap((member) => {
      if (!ts.isPropertySignature(member) || !member.name) return [];
      if (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)) return [member.name.text];
      return [];
    });
  }
  throw new Error(`interface ${interfaceName} not found in ${path}`);
}

function exportedStringArray(path, exportName) {
  const source = parseSource(path);
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.name.text !== exportName) continue;
      let initializer = declaration.initializer;
      while (initializer && (ts.isAsExpression(initializer) || ts.isSatisfiesExpression(initializer))) {
        initializer = initializer.expression;
      }
      if (!initializer || !ts.isArrayLiteralExpression(initializer)) {
        throw new Error(`${exportName} must be a direct string array literal`);
      }
      return initializer.elements.map((element) => {
        if (!ts.isStringLiteral(element)) throw new Error(`${exportName} contains a non-literal element`);
        return element.text;
      });
    }
  }
  throw new Error(`export ${exportName} not found in ${path}`);
}

function duplicates(values) {
  const seen = new Set();
  const out = new Set();
  for (const value of values) {
    if (seen.has(value)) out.add(value);
    seen.add(value);
  }
  return [...out].sort();
}

function compareLedger({ contractKeys, wireVisible, hostOnly, wireContent, wireControl }) {
  const failures = [];
  const contract = new Set(contractKeys);
  const visible = new Set(wireVisible);
  const host = new Set(hostOnly);
  const content = new Set(wireContent);
  const control = new Set(wireControl);

  for (const key of contractKeys) {
    if (!visible.has(key) && !host.has(key)) failures.push(`unclassified StreamChatOptions key: ${key}`);
  }
  for (const key of wireVisible) {
    if (!contract.has(key)) failures.push(`wire-visible key not present on StreamChatOptions: ${key}`);
    if (!content.has(key) && !control.has(key)) failures.push(`wire-visible key missing content/control classification: ${key}`);
  }
  for (const key of hostOnly) {
    if (!contract.has(key)) failures.push(`host-only key not present on StreamChatOptions: ${key}`);
    if (visible.has(key)) failures.push(`key classified as both wire-visible and host-only: ${key}`);
  }
  for (const key of [...wireContent, ...wireControl]) {
    if (!visible.has(key)) failures.push(`content/control key is not wire-visible: ${key}`);
  }
  for (const key of wireContent) {
    if (control.has(key)) failures.push(`key classified as both content and control: ${key}`);
  }
  for (const [name, values] of Object.entries({ wireVisible, hostOnly, wireContent, wireControl, contractKeys })) {
    for (const key of duplicates(values)) failures.push(`duplicate ${name} entry: ${key}`);
  }
  return failures.sort();
}

const contractsPath = join(root, "packages", "contracts", "src", "chatProvider.ts");
const inspectionPath = join(root, "packages", "providers", "src", "requestInspection.ts");
const ledger = {
  contractKeys: interfaceKeys(contractsPath, "StreamChatOptions"),
  wireVisible: exportedStringArray(inspectionPath, "WIRE_VISIBLE_STREAM_OPTION_KEYS"),
  hostOnly: exportedStringArray(inspectionPath, "HOST_ONLY_STREAM_OPTION_KEYS"),
  wireContent: exportedStringArray(inspectionPath, "WIRE_CONTENT_STREAM_OPTION_KEYS"),
  wireControl: exportedStringArray(inspectionPath, "WIRE_CONTROL_STREAM_OPTION_KEYS"),
};

const negative = compareLedger({
  ...ledger,
  contractKeys: [...ledger.contractKeys, "unclassifiedFutureChannel"],
});
if (!negative.some((failure) => failure.includes("unclassifiedFutureChannel"))) {
  console.error("request-input ledger self-test failed: an unclassified future key was not reported");
  process.exit(1);
}
const overlapNegative = compareLedger({ ...ledger, hostOnly: [...ledger.hostOnly, ledger.wireVisible[0]] });
if (!overlapNegative.some((failure) => failure.includes("both wire-visible and host-only"))) {
  console.error("request-input ledger self-test failed: an overlapping classification was not reported");
  process.exit(1);
}

const failures = compareLedger(ledger);
if (failures.length > 0) {
  console.error(`request-input ledger: ${failures.length} violation(s)`);
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}
console.log(`request-input ledger: clean (${ledger.contractKeys.length} StreamChatOptions keys classified)`);
