#!/usr/bin/env node
// Host contract width gate: every host/capability contract stays narrow.
// Contracts are declared interfaces/type literals whose names end in Host,
// HostPartN, Group, or Slice. A host's reachable member surface includes
// members reached through nested group/slice interfaces and inline object
// members, so grouping fields behind a substring interface cannot hide width.
// Large hosts may be composed from named *HostPartN capability parts; each
// part is checked independently against the same budget.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("..", import.meta.url));
export const MAX_HOST_MEMBERS = 25;
const CONTRACT_RE = /(?:Host(?:Part\d+)?|Group|Slice)$/;
const PART_RE = /HostPart\d+$/;

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (["node_modules", "dist", "dist-embed", ".git", "build", "coverage", ".cache"].includes(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) yield* walk(full);
    else if ((entry.endsWith(".ts") || entry.endsWith(".tsx")) && !entry.endsWith(".d.ts")) yield full;
  }
}

function srcRoots(base) {
  const roots = [];
  for (const top of ["packages", "apps"]) {
    const topDir = join(base, top);
    if (!existsSync(topDir)) continue;
    for (const pkg of readdirSync(topDir)) {
      const src = join(topDir, pkg, "src");
      if (existsSync(src) && statSync(src).isDirectory()) roots.push(src);
    }
  }
  return roots;
}

function readFileSyncSafe(file) {
  try {
    return ts.sys.readFile(file) ?? "";
  } catch {
    return "";
  }
}

function memberCount(node) {
  if (ts.isInterfaceDeclaration(node)) return node.members.length;
  if (ts.isTypeAliasDeclaration(node)) {
    if (ts.isTypeLiteralNode(node.type)) return node.type.members.length;
    if (ts.isIntersectionTypeNode(node.type)) {
      return node.type.types.reduce((n, part) => n + (ts.isTypeLiteralNode(part) ? part.members.length : 0), 0);
    }
  }
  return 0;
}

function typeReferences(node, out) {
  if (!node) return;
  if (ts.isTypeReferenceNode(node)) out.push(node);
  ts.forEachChild(node, (child) => typeReferences(child, out));
}

export function scanHostWidth(roots, scanRoot) {
  const failures = [];
  const files = [];
  for (const dir of roots) for (const file of walk(dir)) files.push(file);

  const parsed = [];
  const globalDecls = new Map();
  const ambiguous = new Set();
  for (const file of files) {
    const text = readFileSyncSafe(file);
    if (!text) continue;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const local = new Map();
    for (const st of sf.statements) {
      if ((ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st)) && st.name) {
        const entry = { node: st, file };
        local.set(st.name.text, entry);
        const existing = globalDecls.get(st.name.text);
        if (!existing) globalDecls.set(st.name.text, entry);
        else if (existing.file !== file) ambiguous.add(st.name.text);
      }
    }
    parsed.push({ file, sf, local });
  }

  const declared = (name, fileInfo) => {
    if (fileInfo?.local?.has(name)) return fileInfo.local.get(name);
    if (ambiguous.has(name)) return undefined;
    return globalDecls.get(name);
  };

  const isGroupLike = (entry, name) => {
    if (CONTRACT_RE.test(name)) return true;
    if (!entry?.file) return false;
    // Legacy grouped prompt interfaces lived in promptGroups.ts even when
    // their names did not end in Group/Slice.
    return /(?:^|[\\/])promptGroups\.ts$/.test(entry.file) && name.startsWith("Prompt");
  };

  const composedCache = new Map();
  const isComposedAlias = (entry, fileInfo, stack = new Set()) => {
    if (!entry?.node) return false;
    if (composedCache.has(entry.node)) return composedCache.get(entry.node);
    if (stack.has(entry.node)) return false;
    const node = entry.node;
    if (!ts.isTypeAliasDeclaration(node) || !ts.isIntersectionTypeNode(node.type)) {
      composedCache.set(node, false);
      return false;
    }
    const nextStack = new Set(stack);
    nextStack.add(node);
    const parts = node.type.types;
    if (parts.length === 0) {
      composedCache.set(node, false);
      return false;
    }
    for (const part of parts) {
      if (!ts.isTypeReferenceNode(part)) {
        composedCache.set(node, false);
        return false;
      }
      const name = part.typeName.getText();
      if (PART_RE.test(name)) continue;
      const target = declared(name, fileInfo);
      if (!target || !isComposedAlias(target, fileInfo, nextStack)) {
        composedCache.set(node, false);
        return false;
      }
    }
    composedCache.set(node, true);
    return true;
  };

  const reachable = (entry, fileInfo, stack = new Set()) => {
    if (!entry?.node || stack.has(entry.node)) return 0;
    if (isComposedAlias(entry, fileInfo)) return 0;
    const nextStack = new Set(stack);
    nextStack.add(entry.node);
    const node = entry.node;
    if (ts.isInterfaceDeclaration(node)) return reachableMembers(node.members, entry.file, fileInfo, nextStack);
    if (!ts.isTypeAliasDeclaration(node)) return 0;
    return reachableType(node.type, entry.file, fileInfo, nextStack);
  };

  const reachableType = (type, file, fileInfo, stack) => {
    if (ts.isTypeLiteralNode(type)) return reachableMembers(type.members, file, fileInfo, stack);
    if (ts.isIntersectionTypeNode(type)) {
      return type.types.reduce((n, part) => n + reachableType(part, file, fileInfo, stack), 0);
    }
    if (ts.isUnionTypeNode(type)) {
      // A union of capability views exposes the widest branch, not their sum.
      return type.types.reduce((max, part) => Math.max(max, reachableType(part, file, fileInfo, stack)), 0);
    }
    if (ts.isParenthesizedTypeNode(type)) return reachableType(type.type, file, fileInfo, stack);
    if (ts.isTypeReferenceNode(type)) {
      const name = type.typeName.getText();
      if (name === "Pick" && type.typeArguments?.length >= 2) {
        const targetName = type.typeArguments[0].typeName?.getText?.() ?? "";
        const target = declared(targetName, fileInfo);
        if (!target || !isGroupLike(target, targetName)) return 0;
        const keys = type.typeArguments[1];
        return ts.isUnionTypeNode(keys) ? keys.types.length : 1;
      }
      if (name === "Omit" && type.typeArguments?.length >= 1) {
        const targetName = type.typeArguments[0].typeName?.getText?.() ?? "";
        const target = declared(targetName, fileInfo);
        const omitted = type.typeArguments[1] && ts.isUnionTypeNode(type.typeArguments[1]) ? type.typeArguments[1].types.length : 1;
        if (target && isGroupLike(target, targetName)) return Math.max(0, reachable(target, fileInfo, stack) - omitted);
        return 0;
      }
      const target = declared(name, fileInfo);
      if (target && isGroupLike(target, name)) return reachable(target, fileInfo, stack);
      return 0;
    }
    return 0;
  };

  const reachableMembers = (members, file, fileInfo, stack) => {
    let total = 0;
    for (const member of members) {
      total += 1;
      let type;
      if (ts.isPropertySignature(member) || ts.isMethodSignature(member)) type = member.type;
      else if (ts.isPropertyDeclaration(member) || ts.isMethodDeclaration(member)) type = member.type;
      if (!type) continue;
      if (
        ts.isTypeReferenceNode(type) ||
        ts.isUnionTypeNode(type) ||
        ts.isIntersectionTypeNode(type) ||
        ts.isParenthesizedTypeNode(type)
      ) {
        total += reachableType(type, file, fileInfo, stack);
      }
    }
    return total;
  };

  for (const { file, sf, local } of parsed) {
    const fileInfo = { local };
    for (const [name, entry] of local) {
      if (!CONTRACT_RE.test(name)) continue;
      if (isComposedAlias(entry, fileInfo)) {
        // Each named part is checked independently under its own declaration.
        continue;
      }
      const count = reachable(entry, fileInfo);
      if (count > MAX_HOST_MEMBERS) failures.push(`${relative(scanRoot, file)}:${name} has ${count} reachable members`);
    }
  }
  return failures;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  {
    const fixture = mkdtempSync(join(tmpdir(), "host-width-selftest-"));
    try {
      const srcDir = join(fixture, "packages", "fake", "src");
      mkdirSync(srcDir, { recursive: true });
      const wide = Array.from({ length: MAX_HOST_MEMBERS + 1 }, (_, i) => `  f${i}: string;`).join("\n");
      const narrow = Array.from({ length: MAX_HOST_MEMBERS }, (_, i) => `  f${i}: string;`).join("\n");
      writeFileSync(join(srcDir, "wide.ts"), `export interface WideHost {\n${wide}\n}\n`);
      writeFileSync(join(srcDir, "narrow.ts"), `export interface NarrowHost {\n${narrow}\n}\nexport type NarrowHostAlias = NarrowHost;\n`);
      // Negative: a wide grouped interface must fail even though the wrapper
      // Host declares only two direct properties.
      writeFileSync(
        join(srcDir, "wideGroup.ts"),
        `export interface WideGroup {\n${wide}\n}\nexport interface GroupedHost {\n  id: string;\n  group: WideGroup;\n}\n`,
      );
      // Negative: a narrow group (20 members) still pushes a Host over budget
      // through its reachable surface (10 direct + 20 reachable > 25).
      const group20 = Array.from({ length: 20 }, (_, i) => `  g${i}: string;`).join("\n");
      const host10 = Array.from({ length: 9 }, (_, i) => `  h${i}: string;`).join("\n");
      writeFileSync(
        join(srcDir, "reachable.ts"),
        `export interface ReachableGroup {\n${group20}\n}\nexport interface ReachableHost {\n${host10}\n  group: ReachableGroup;\n}\n`,
      );
      const hits = scanHostWidth([srcDir], fixture);
      if (!hits.some((h) => h.includes("WideHost"))) {
        console.error("[self-test] host-width scanner did not fire on a wide fixture");
        process.exit(1);
      }
      if (hits.some((h) => h.includes("NarrowHost"))) {
        console.error("[self-test] host-width scanner fired on a narrow control");
        process.exit(1);
      }
      if (!hits.some((h) => h.includes("WideGroup") || h.includes("GroupedHost"))) {
        console.error("[self-test] host-width scanner did not fire on a wide grouped interface");
        process.exit(1);
      }
      if (!hits.some((h) => h.includes("ReachableHost"))) {
        console.error("[self-test] host-width scanner did not count reachable grouped members");
        process.exit(1);
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  }
  const failures = scanHostWidth(srcRoots(root), root);
  if (failures.length > 0) {
    console.error(`host-width gate violations (max ${MAX_HOST_MEMBERS} members):\n  - ${failures.join("\n  - ")}`);
    process.exit(1);
  }
  console.log(`host-width gate: clean (max ${MAX_HOST_MEMBERS} members)`);
}
