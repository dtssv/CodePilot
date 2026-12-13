// Declarative tool contribution shared helpers: picking ToolDef-shaped values
// out of a contributes.tools module's exports. Used by the in-process loader
// and mirrored by the isolated worker (which cannot import host modules —
// keep the two implementations byte-equivalent).

/** Shape of a plugin tool export: structural check only — deep wire
 * validation happens at registration (validatePluginToolDef). */
export function isToolDefShape(v: unknown): boolean {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.name === "string" &&
    typeof o.description === "string" &&
    typeof o.execute === "function"
  );
}

/** Pick ToolDef-shaped values out of a module's exports: the default export,
 * a `tool`/`tools` export, or any export value carrying the shape. */
export function collectToolDefs(mod: Record<string, unknown>): unknown[] {
  const out: unknown[] = [];
  const push = (v: unknown): void => {
    if (isToolDefShape(v)) out.push(v);
    else if (Array.isArray(v)) for (const item of v) if (isToolDefShape(item)) out.push(item);
  };
  push(mod.default);
  push(mod.tool);
  push(mod.tools);
  if (out.length === 0) {
    for (const [key, value] of Object.entries(mod)) {
      if (key === "default" || key === "tool" || key === "tools") continue;
      push(value);
    }
  }
  return out;
}
