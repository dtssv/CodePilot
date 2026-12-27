import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { Codepilot } from "../state/useCodepilot.js";
import { describeError } from "../protocol/client.js";
import { t } from "../i18n.js";
import { safeExternalUrl } from "../state/safeUrl.js";

export type MarketLink = {
  id: string;
  name: string;
  description: string;
  url: string;
};

export type InstalledMcp = {
  name: string;
  enabled: boolean;
  summary: string;
  command?: string;
  url?: string;
  type?: string;
};

export type Caps = {
  connected: boolean;
  tools: Array<{ name: string; description: string }>;
  resources: Array<{ uri: string; name: string; description?: string }>;
  prompts: Array<{ name: string; description?: string }>;
  error?: string;
  needsAuth?: boolean;
};

export type CapsState = Caps | "loading" | "idle";

export type OauthEntry = {
  state: string;
  url: string | undefined;
  error: string | undefined;
};

export const DEFAULT_JSON = `{
  "mcpServers": {
    "example": {
      "command": "npx",
      "args": ["-y", "some-server"]
    }
  }
}`;

export const CAPS_PREVIEW = 40;

export function isRemoteMcp(s: InstalledMcp): boolean {
  return Boolean(s.url?.trim()) || s.type === "http" || s.type === "sse";
}

function openExternal(url: string): void {
  try {
    const u = safeExternalUrl(url);
    if (u) window.open(u, "_blank", "noopener,noreferrer");
  } catch {
    /* ignore */
  }
}

async function fetchCaps(client: Codepilot["client"], name: string): Promise<Caps> {
  try {
    const r = await client.inspectMcp(name);
    const caps: Caps = {
      connected: r.connected,
      tools: r.tools,
      resources: r.resources,
      prompts: r.prompts,
    };
    if (r.error !== undefined) caps.error = r.error;
    if (r.needsAuth !== undefined) caps.needsAuth = r.needsAuth;
    return caps;
  } catch (err) {
    return {
      connected: false,
      tools: [],
      resources: [],
      prompts: [],
      error: describeError(err),
    };
  }
}

export function useCustomMcpPanel(cp: Codepilot) {
  const { client, state } = cp;
  const [servers, setServers] = useState<InstalledMcp[]>([]);
  const [markets, setMarkets] = useState<MarketLink[]>([]);
  const [query, setQuery] = useState("");
  const [capsFilter, setCapsFilter] = useState("");
  const [view, setView] = useState<"list" | "add">("list");
  const [pasteJson, setPasteJson] = useState(DEFAULT_JSON);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  const [expanded, setExpanded] = useState<string | null>(null);
  const [capsByName, setCapsByName] = useState<Record<string, CapsState>>({});
  const [oauthByName, setOauthByName] = useState<Record<string, OauthEntry>>({});
  const [showAllTools, setShowAllTools] = useState<Record<string, boolean>>({});
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const reload = useCallback(async () => {
    if (state.connection !== "connected") return;
    try {
      const [s, m] = await Promise.all([client.listInstalledMcp(), client.listMcpMarkets()]);
      setServers(s.servers);
      setMarkets(m.markets);
      setError(undefined);
    } catch (err) {
      setError(describeError(err));
    }
  }, [client, state.connection]);

  useEffect(() => {
    void reload();
    setView("list");
    setNotice(undefined);
    setError(undefined);
  }, [reload]);

  useEffect(() => {
    const onRequired = (p: { name: string; url: string }): void => {
      setOauthByName((m) => ({
        ...m,
        [p.name]: { state: "pending", url: p.url, error: undefined },
      }));
      setNotice(`${t("Authorize")} ${p.name}: ${t("Open the URL if the browser did not.")}`);
      openExternal(p.url);
    };
    client.setMcpOauthRequiredHandler(onRequired);
    return () => client.setMcpOauthRequiredHandler(null);
  }, [client]);

  useEffect(() => {
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return servers;
    return servers.filter((s) => s.name.toLowerCase().includes(q) || s.summary.toLowerCase().includes(q));
  }, [servers, query]);

  const enabledCount = servers.filter((s) => s.enabled).length;
  const hub = markets[0];

  const loadCaps = async (name: string): Promise<void> => {
    setCapsByName((m) => ({ ...m, [name]: "loading" }));
    const caps = await fetchCaps(client, name);
    setCapsByName((m) => ({ ...m, [name]: caps }));
  };

  const stopOauthPoll = (): void => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  };

  const startOauth = async (name: string): Promise<void> => {
    setBusy(true);
    setNotice(undefined);
    setError(undefined);
    try {
      const start = await client.startMcpOauth(name);
      setOauthByName((m) => ({
        ...m,
        [name]: { state: start.state, url: start.url, error: start.error },
      }));
      if (start.url) openExternal(start.url);
      stopOauthPoll();
      pollRef.current = setInterval(() => {
        void (async () => {
          try {
            const st = await client.mcpOauthStatus(name);
            setOauthByName((m) => ({
              ...m,
              [name]: { state: st.state, url: st.url, error: st.error },
            }));
            if (st.state === "authorized") {
              stopOauthPoll();
              setNotice(t("Authorization complete."));
              void loadCaps(name);
            } else if (st.state === "error" || st.state === "idle") {
              stopOauthPoll();
              if (st.error) setError(st.error);
            }
          } catch {
            /* keep polling */
          }
        })();
      }, 1500);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const expand = (name: string): void => {
    const next = expanded === name ? null : name;
    setExpanded(next);
    setCapsFilter("");
    if (next) {
      const cur = capsByName[next];
      if (!cur || cur === "idle") void loadCaps(next);
    }
  };

  const installPaste = async (): Promise<void> => {
    setBusy(true);
    setNotice(undefined);
    try {
      const r = await client.installMcpJson(pasteJson);
      setNotice(r.message);
      setPasteJson(DEFAULT_JSON);
      setView("list");
      await reload();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (name: string, enabled: boolean): Promise<void> => {
    setBusy(true);
    setNotice(undefined);
    try {
      const r = await client.setMcpEnabled(name, enabled);
      setNotice(r.message);
      await reload();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const revealAllTools = (name: string): void => {
    setShowAllTools((m) => ({ ...m, [name]: true }));
  };

  return {
    servers,
    markets,
    query,
    setQuery,
    capsFilter,
    setCapsFilter,
    view,
    setView,
    pasteJson,
    setPasteJson,
    busy,
    error,
    setError,
    notice,
    setNotice,
    expanded,
    capsByName,
    oauthByName,
    showAllTools,
    filtered,
    enabledCount,
    hub,
    loadCaps,
    startOauth,
    expand,
    installPaste,
    toggle,
    revealAllTools,
  };
}
