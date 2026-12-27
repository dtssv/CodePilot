import { detectUiLocale, setUiLocale, t, type Locale } from "@codepilot/ui-kit";

export function initTuiLocale(explicit?: string): Locale {
  const locale = detectUiLocale(explicit ?? process.env.CODEPILOT_LANG ?? process.env.LANG);
  setUiLocale(locale);
  return locale;
}

export { t };
