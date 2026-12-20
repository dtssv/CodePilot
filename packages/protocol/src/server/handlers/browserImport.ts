import type { ServerContext } from "../context.js";
import {
  detectImportSources,
  importCookiesFromSource,
  persistCookiesToJar,
} from "@codepilot/browser/cookieImport.js";

/** Detected browser profiles the user can pull sign-in state from. Only ids
 * and display names cross the wire — paths and keychain specifics stay
 * server-side. */
export async function handleBrowserListImportSources(
  _ctx: ServerContext,
): Promise<{ sources: Array<{ id: string; name: string }> }> {
  return { sources: detectImportSources().map(({ id, name }) => ({ id, name })) };
}

/** Import cookies from one detected source into the encrypted jar. Live
 * browser sessions pick the jar up the next time a backend launches; the
 * session that triggered the import can `/browser close` and reopen to
 * inherit immediately. */
export async function handleBrowserImportLoginState(
  _ctx: ServerContext,
  params: { sourceId: string },
): Promise<{ imported: number; source: string }> {
  const source = detectImportSources().find((s) => s.id === params.sourceId);
  if (!source) {
    throw new Error(
      `unknown import source "${params.sourceId}" — run browser/listImportSources for the current set`,
    );
  }
  const cookies = await importCookiesFromSource(source);
  await persistCookiesToJar(source.id, cookies);
  return { imported: cookies.length, source: source.name };
}
