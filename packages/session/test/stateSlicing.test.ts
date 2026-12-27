import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const STATE_CLASSES: Array<[string, string]> = [
  ["InboxState", "packages/session/src/inboxState.ts"],
  ["UndoState", "packages/session/src/undoState.ts"],
  ["CompactionState", "packages/session/src/compactionState.ts"],
  ["UsageState", "packages/session/src/usageState.ts"],
  ["PluginState", "packages/session/src/pluginState.ts"],
  ["SessionStateOwner", "packages/session/src/sessionStateOwner.ts"],
];

const MUTABLE_COLLECTION_TYPES = new Set(["Array", "Set", "Map", "WeakMap", "WeakSet", "Record"]);

function isMutableCollectionType(node: ts.TypeNode | undefined): boolean {
  if (!node) return false;
  if (ts.isParenthesizedTypeNode(node)) return isMutableCollectionType(node.type);
  if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) return node.types.some((part) => isMutableCollectionType(part));
  if (ts.isTypeOperatorNode(node) && node.operator === ts.SyntaxKind.ReadonlyKeyword) return false;
  if (ts.isArrayTypeNode(node) || ts.isTupleTypeNode(node)) return true;
  if (ts.isTypeLiteralNode(node)) {
    return node.members.some((member) => ts.isPropertySignature(member) && isMutableCollectionType(member.type));
  }
  if (ts.isTypeReferenceNode(node)) {
    const name = node.typeName.getText();
    return MUTABLE_COLLECTION_TYPES.has(name);
  }
  return false;
}

function isPublicMember(node: ts.Node): boolean {
  const mods = ts.canHaveModifiers(node) ? (ts.getModifiers(node) ?? []).map((m) => m.kind) : [];
  const name = node.name ? node.name.getText() : "";
  if (name.startsWith("#")) return false;
  return !mods.includes(ts.SyntaxKind.PrivateKeyword) && !mods.includes(ts.SyntaxKind.ProtectedKeyword);
}

function isReadonlyCollectionViewType(node: ts.TypeNode | undefined): boolean {
  if (!node) return false;
  if (ts.isParenthesizedTypeNode(node)) return isReadonlyCollectionViewType(node.type);
  if (ts.isTypeOperatorNode(node) && node.operator === ts.SyntaxKind.ReadonlyKeyword) return ts.isArrayTypeNode(node.type) || ts.isTupleTypeNode(node.type);
  if (ts.isTypeReferenceNode(node)) {
    const name = node.typeName.getText();
    return /^(ReadonlyArray|ReadonlySet|ReadonlyMap|Readonly)$/.test(name);
  }
  if (ts.isUnionTypeNode(node)) return node.types.some((part) => isReadonlyCollectionViewType(part) || !isMutableCollectionType(part));
  return false;
}

function isCollectionDeclaration(member: ts.PropertyDeclaration): boolean {
  if (isMutableCollectionType(member.type)) return true;
  if (member.type) {
    const type = member.type;
    if (ts.isTypeOperatorNode(type) && type.operator === ts.SyntaxKind.ReadonlyKeyword) return true;
    if (ts.isTypeReferenceNode(type)) {
      const name = type.typeName.getText();
      if (/^(Readonly)?(Array|Set|Map|Record)$/.test(name)) return true;
    }
  }
  const init = member.initializer;
  if (
    init &&
    (ts.isArrayLiteralExpression(init) || (ts.isNewExpression(init) && ts.isIdentifier(init.expression) && MUTABLE_COLLECTION_TYPES.has(init.expression.text)))
  ) {
    return true;
  }
  return false;
}

function returnsInternalCollection(body: ts.Node | undefined, collectionFields: ReadonlySet<string>): string[] {
  if (!body) return [];
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node) && node !== body) return;
    if (ts.isReturnStatement(node) && node.expression) {
      let expr = node.expression;
      while (
        ts.isParenthesizedExpression(expr) ||
        (ts.isAsExpression(expr) && ts.isTypeReferenceNode(expr.type) && expr.type.typeName.getText().startsWith("Readonly"))
      ) {
        expr = ts.isParenthesizedExpression(expr) ? expr.expression : expr.expression;
      }
      if (ts.isPropertyAccessExpression(expr) && expr.expression.kind === ts.SyntaxKind.ThisKeyword && collectionFields.has(expr.name.text)) {
        out.push(expr.name.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return out;
}

function publicMutableSurface(file: string, className: string): string[] {
  const full = resolve(root, file);
  const sf = ts.createSourceFile(full, readFileSync(full, "utf8"), ts.ScriptTarget.Latest, true);
  const violations: string[] = [];
  for (const st of sf.statements) {
    if (!ts.isClassDeclaration(st) || st.name?.text !== className) continue;
    const collectionFields = new Set<string>();
    for (const m of st.members) {
      if (ts.isPropertyDeclaration(m) && isCollectionDeclaration(m)) collectionFields.add(m.name.getText());
    }
    for (const m of st.members) {
      if (!isPublicMember(m)) continue;
      if (ts.isPropertyDeclaration(m)) {
        const mods = (m.modifiers ?? []).map((x) => x.kind);
        const readonly = mods.includes(ts.SyntaxKind.ReadonlyKeyword);
        if (!readonly) violations.push(`mutable public field: ${m.name.getText()}`);
        else if (isMutableCollectionType(m.type)) violations.push(`public field exposes mutable collection type: ${m.name.getText()}`);
      } else if (ts.isSetAccessorDeclaration(m)) {
        violations.push(`public setter accessor: ${m.name.getText()}`);
      } else if (ts.isGetAccessorDeclaration(m)) {
        if (isMutableCollectionType(m.type)) violations.push(`public getter exposes mutable collection type: ${m.name.getText()}`);
        if (!isReadonlyCollectionViewType(m.type)) {
          for (const field of returnsInternalCollection(m.body, collectionFields))
            violations.push(`public getter returns internal collection ${field}: ${m.name.getText()}`);
        }
      } else if (ts.isMethodDeclaration(m)) {
        if (isMutableCollectionType(m.type)) violations.push(`public method exposes mutable collection type: ${m.name.getText()}`);
        if (!isReadonlyCollectionViewType(m.type)) {
          for (const field of returnsInternalCollection(m.body, collectionFields))
            violations.push(`public method returns internal collection ${field}: ${m.name.getText()}`);
        }
      }
    }
  }
  return violations;
}

interface SliceWidth {
  name: string;
  members: number;
}

function promptSliceWidths(): SliceWidth[] {
  const full = resolve(root, "packages/session/src/promptGroups.ts");
  const sf = ts.createSourceFile(full, readFileSync(full, "utf8"), ts.ScriptTarget.Latest, true);
  const out: SliceWidth[] = [];
  for (const st of sf.statements) {
    if (ts.isInterfaceDeclaration(st)) {
      out.push({ name: st.name.text, members: st.members.length });
    } else if (ts.isTypeAliasDeclaration(st) && ts.isTypeLiteralNode(st.type)) {
      out.push({ name: st.name.text, members: st.type.members.length });
    }
  }
  return out;
}

describe("session state slicing contract", () => {
  it.each(STATE_CLASSES)("%s exposes no public mutable fields, setters, or internal collections", (name, file) => {
    expect(publicMutableSurface(file, name)).toEqual([]);
  });

  it("prompt capability slices stay within 25 members and no wide PromptHost remains", () => {
    const widths = promptSliceWidths();
    expect(widths.length).toBeGreaterThan(0);
    for (const slice of widths) expect(slice.members, `${slice.name} has ${slice.members} members`).toBeLessThanOrEqual(25);
    const promptTypes = readFileSync(resolve(root, "packages/session/src/sessionPromptTypes.ts"), "utf8");
    expect(promptTypes).not.toMatch(/\bPromptHost\b/);
    const groups = readFileSync(resolve(root, "packages/session/src/promptGroups.ts"), "utf8");
    expect(groups).not.toMatch(/\bPromptHost\b/);
  });
});
