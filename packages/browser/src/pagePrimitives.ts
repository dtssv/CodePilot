/** In-page primitives shared verbatim across backends. Every function is
 * self-contained and serialization-safe: no closures, no imports — they run
 * inside the page via playwright's evaluate or a desktop webview's
 * executeJavaScript. The registry they build on `window` dies with the
 * document, which is what makes generation invalidation physical rather than
 * bookkeeping. */

/** In-page extraction walker. Runs inside the browser via evaluate; returns
 * the interactive/structural node list in document order and stashes element
 * handles in a window-scoped registry so actions can re-find nodes within the
 * same document. Navigation destroys the registry with the window, which is
 * exactly the generation invalidation semantics the contract requires. */
export function extractInPage(maxNodes: number): Array<{
  role: string;
  name: string;
  tag: string;
  backendKey: string;
  depth: number;
  box?: { x: number; y: number; width: number; height: number };
  inputType?: string;
  autocomplete?: string;
  submitsForm?: boolean;
}> {
  const inRealm = (el: object, ctor: string): boolean => {
    const win = (el as Node).ownerDocument?.defaultView as unknown as Record<string, unknown> | null;
    const c = win?.[ctor];
    return typeof c === "function" && el instanceof (c as new () => object);
  };
  const w = window as unknown as {
    __cpRefs?: Record<string, Element>;
    __cpCounter?: number;
  };
  w.__cpRefs = {};
  w.__cpCounter = 0;
  const nodes: Array<{
    role: string;
    name: string;
    tag: string;
    backendKey: string;
    depth: number;
    box?: { x: number; y: number; width: number; height: number };
    inputType?: string;
    autocomplete?: string;
    submitsForm?: boolean;
  }> = [];

  const INTERACTIVE_TAGS = new Set(["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA"]);
  const WIDGET_ROLES = new Set([
    "button",
    "link",
    "textbox",
    "checkbox",
    "radio",
    "combobox",
    "listbox",
    "menuitem",
    "option",
    "searchbox",
    "slider",
    "spinbutton",
    "switch",
    "tab",
  ]);

  function roleOf(el: Element): string {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit;
    const tag = el.tagName;
    if (tag === "IFRAME") return "iframe";
    if (tag === "A") return "link";
    if (tag === "BUTTON") return "button";
    if (tag === "SELECT") return "combobox";
    if (tag === "TEXTAREA") return "textbox";
    if (tag === "INPUT") {
      const type = (el.getAttribute("type") ?? "text").toLowerCase();
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "range") return "slider";
      if (type === "number") return "spinbutton";
      if (type === "search") return "searchbox";
      if (["button", "submit", "reset", "image"].includes(type)) return "button";
      return "textbox";
    }
    if (/^H[1-6]$/.test(tag)) return "heading";
    if (tag === "IMG") return "img";
    return "generic";
  }

  function nameOf(el: Element): string {
    const aria = el.getAttribute("aria-label");
    if (aria?.trim()) return aria.trim().slice(0, 120);
    const labelledby = el.getAttribute("aria-labelledby");
    if (labelledby) {
      const text = labelledby
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
        .filter(Boolean)
        .join(" ");
      if (text) return text.slice(0, 120);
    }
    if (inRealm(el, "HTMLInputElement") || inRealm(el, "HTMLTextAreaElement")) {
      // Labels are safe to expose even on password fields — they name the
      // control, they are not the secret. The value never enters the snapshot.
      {
        const id = el.id;
        if (id) {
          const label = document.querySelector(`label[for="${id}"]`);
          if (label?.textContent?.trim()) return label.textContent.trim().slice(0, 120);
        }
        const wrapping = el.closest("label");
        if (wrapping?.textContent?.trim()) return wrapping.textContent.trim().slice(0, 120);
      }
      const placeholder = (el as HTMLInputElement).placeholder;
      if (placeholder) return placeholder.slice(0, 120);
      if (inRealm(el, "HTMLInputElement") && ["button", "submit", "reset"].includes((el as HTMLInputElement).type) && (el as HTMLInputElement).value) {
        return (el as HTMLInputElement).value.slice(0, 120);
      }
    }
    const alt = el.getAttribute("alt");
    if (alt?.trim()) return alt.trim().slice(0, 120);
    const title = el.getAttribute("title");
    if (title?.trim()) return title.trim().slice(0, 120);
    const text = el.textContent?.trim().replace(/\s+/g, " ") ?? "";
    return text.slice(0, 120);
  }

  function isVisible(el: Element): boolean {
    if (!inRealm(el, "HTMLElement") && !inRealm(el, "SVGElement")) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function walk(el: Element, depth: number): void {
    if (nodes.length >= maxNodes) return;
    if (el.tagName === "SCRIPT" || el.tagName === "STYLE" || el.tagName === "NOSCRIPT") return;
    if (!isVisible(el)) return;
    const role = roleOf(el);
    const interactive =
      INTERACTIVE_TAGS.has(el.tagName) || WIDGET_ROLES.has(role) || el.hasAttribute("tabindex") || el.getAttribute("contenteditable") === "true";
    const structural = role === "heading" || role === "img" || el.tagName === "IFRAME";
    if (interactive || structural) {
      w.__cpCounter = (w.__cpCounter ?? 0) + 1;
      const backendKey = `k${w.__cpCounter}`;
      w.__cpRefs![backendKey] = el;
      const rect = el.getBoundingClientRect();
      const inputType = inRealm(el, "HTMLInputElement") ? (el as HTMLInputElement).type : undefined;
      const autocomplete = inRealm(el, "HTMLInputElement") ? (el.getAttribute("autocomplete") ?? undefined) : undefined;
      const submitsForm =
        (inRealm(el, "HTMLButtonElement") && (el as HTMLButtonElement).type === "submit") ||
        (inRealm(el, "HTMLInputElement") && ((el as HTMLInputElement).type === "submit" || (el as HTMLInputElement).type === "image")) ||
        undefined;
      let name = nameOf(el);
      if (inRealm(el, "HTMLIFrameElement") && !(el as HTMLIFrameElement).contentDocument) {
        const src = el.getAttribute("src") ?? "";
        let host = "unknown";
        try {
          host = new URL(src, location.href).host;
        } catch {
          /* keep unknown */
        }
        name = `cross-origin frame (${host}) — not inspectable`;
      }
      nodes.push({
        role,
        name,
        tag: el.tagName.toLowerCase(),
        backendKey,
        depth,
        box: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        ...(inputType ? { inputType } : {}),
        ...(autocomplete ? { autocomplete } : {}),
        ...(submitsForm ? { submitsForm: true } : {}),
      });
    }
    if (inRealm(el, "HTMLIFrameElement")) {
      const inner = (el as HTMLIFrameElement).contentDocument;
      if (inner?.documentElement) {
        // same-origin: frame DOM objects live in the same agent-reachable heap,
        // so the main-window ref registry can hold them directly
        walk(inner.documentElement, depth + 1);
      }
    }
    for (const child of Array.from(el.children)) {
      walk(child, depth + 1);
    }
  }

  walk(document.documentElement, 0);
  return nodes;
}

/** Re-find a stashed element and report a fresh bounding box. A missing key
 * means the document was replaced since the snapshot — the registry lives on
 * the window and dies with it. */
export function locateInPage(backendKey: string): {
  found: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const w = window as unknown as { __cpRefs?: Record<string, Element> };
  const el = w.__cpRefs?.[backendKey];
  if (!el || !el.isConnected) return { found: false, x: 0, y: 0, width: 0, height: 0 };
  const rect = el.getBoundingClientRect();
  // Element rects are frame-relative: accumulate the offset of every owner
  // frame up to the top document so mouse coordinates land in viewport space.
  let x = rect.x;
  let y = rect.y;
  let doc: Document | null = el.ownerDocument;
  while (doc?.defaultView && doc.defaultView !== window) {
    const frameEl: Element | null = doc.defaultView.frameElement;
    if (!frameEl) break;
    const fr = frameEl.getBoundingClientRect();
    x += fr.x + (frameEl as HTMLElement).clientLeft;
    y += fr.y + (frameEl as HTMLElement).clientTop;
    doc = frameEl.ownerDocument;
  }
  return { found: true, x, y, width: rect.width, height: rect.height };
}

export function focusInPage(backendKey: string): boolean {
  const inRealm = (el: object, ctor: string): boolean => {
    const win = (el as Node).ownerDocument?.defaultView as unknown as Record<string, unknown> | null;
    const c = win?.[ctor];
    return typeof c === "function" && el instanceof (c as new () => object);
  };
  const w = window as unknown as { __cpRefs?: Record<string, Element> };
  const el = w.__cpRefs?.[backendKey];
  if (!el || !el.isConnected) return false;
  if (inRealm(el, "HTMLElement")) (el as HTMLElement).focus();
  return true;
}

export function writeInPage(input: { backendKey: string; text: string }): boolean {
  const inRealm = (el: object, ctor: string): boolean => {
    const win = (el as Node).ownerDocument?.defaultView as unknown as Record<string, unknown> | null;
    const c = win?.[ctor];
    return typeof c === "function" && el instanceof (c as new () => object);
  };
  const { backendKey, text } = input;
  const w = window as unknown as { __cpRefs?: Record<string, Element> };
  const el = w.__cpRefs?.[backendKey];
  if (!el || !el.isConnected) return false;
  if (inRealm(el, "HTMLInputElement") || inRealm(el, "HTMLTextAreaElement")) {
    const win = el.ownerDocument.defaultView as unknown as {
      HTMLInputElement: typeof HTMLInputElement;
      HTMLTextAreaElement: typeof HTMLTextAreaElement;
    };
    const proto = inRealm(el, "HTMLInputElement") ? win.HTMLInputElement.prototype : win.HTMLTextAreaElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, text);
    else (el as HTMLInputElement).value = text;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }
  return false;
}
