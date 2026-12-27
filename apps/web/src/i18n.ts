// UI strings in English and Chinese. Keys are English phrases so a missing
// translation degrades to readable English.
//
// Preference order: ?lang= URL → saved localStorage → host IDE → browser.

import { useEffect, useState } from "react";

export type Locale = "en" | "zh";

const STORAGE_KEY = "codepilot.locale";

import { setUiLocale } from "@codepilot/ui-kit";
import { ZH } from "./zh.js";

const listeners = new Set<() => void>();

function normalizeLocale(raw: string | undefined | null): Locale | undefined {
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  if (lower.startsWith("zh")) return "zh";
  if (lower.startsWith("en")) return "en";
  return undefined;
}

function readSavedLocale(): Locale | undefined {
  try {
    return normalizeLocale(localStorage.getItem(STORAGE_KEY));
  } catch {
    return undefined;
  }
}

function detectLocale(): Locale {
  try {
    const forced = normalizeLocale(new URLSearchParams(window.location.search).get("lang"));
    if (forced) return forced;
    const saved = readSavedLocale();
    if (saved) return saved;
    // IDE webview often has navigator.language=en even when the host UI is
    // Chinese — prefer the bootstrap locale injected by the extension/IDE.
    const hostLocale =
      typeof window !== "undefined" ? normalizeLocale((window as Window & { __codepilotHost?: { locale?: string } }).__codepilotHost?.locale) : undefined;
    if (hostLocale) return hostLocale;
    return normalizeLocale(navigator.language) ?? "en";
  } catch {
    return "en";
  }
}

let current: Locale = detectLocale();
setUiLocale(current);
try {
  document.documentElement.lang = current === "zh" ? "zh-CN" : "en";
} catch {
  /* SSR / non-DOM */
}

function notify(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      /* ignore listener errors */
    }
  }
}

export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Whether the user has an explicit saved language preference. */
export function hasSavedLocale(): boolean {
  return readSavedLocale() !== undefined;
}

/**
 * Set UI locale. Pass `{ persist: true }` when the user chooses a language in
 * Settings so it survives refresh. Host/IDE calls should omit persist (or use
 * {@link applyHostLocale}) so a user preference is not overwritten.
 */
export function setLocale(locale: string | undefined, opts?: { persist?: boolean }): void {
  const next = normalizeLocale(locale);
  if (!next) return;
  const changed = next !== current;
  current = next;
  setUiLocale(current);
  try {
    document.documentElement.lang = current === "zh" ? "zh-CN" : "en";
  } catch {
    /* ignore */
  }
  if (opts?.persist) {
    try {
      localStorage.setItem(STORAGE_KEY, current);
    } catch {
      /* ignore */
    }
  }
  if (changed || opts?.persist) notify();
}

/** Apply IDE/host locale only when the user has not chosen a language yet. */
export function applyHostLocale(locale: string | undefined): void {
  if (hasSavedLocale()) return;
  // Prefer the host language even if detectLocale already picked navigator.en
  // inside an IDE webview (Electron often reports en-US there).
  setLocale(locale, { persist: false });
}

export function getLocale(): Locale {
  return current;
}

/** Subscribe to locale changes so the React tree re-renders with new `t()` strings. */
export function useLocale(): Locale {
  const [locale, set] = useState<Locale>(() => getLocale());
  useEffect(() => subscribeLocale(() => set(getLocale())), []);
  return locale;
}

/** Translate an English UI phrase. */
export function t(key: string): string {
  if (current === "zh") return ZH[key] ?? key;
  return key;
}
