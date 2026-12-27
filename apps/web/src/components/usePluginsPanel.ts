import type { PluginCapabilityReport } from "@codepilot/core";
import { useCallback, useEffect, useMemo, useState } from "react";
import { t } from "../i18n.js";
import { describeError } from "../protocol/client.js";
import type { PluginUserConfigField } from "../protocol/clientPlugins.js";
import type { Codepilot } from "../state/useCodepilot.js";

export type MarketPlugin = {
  name: string;
  description: string;
  source: string;
  version?: string;
  author?: string;
  tags?: string[];
};

export type InstalledPlugin = {
  name: string;
  description: string;
  version: string;
  source: string;
  enabled: boolean;
  trusted?: boolean;
  userConfig?: Record<string, PluginUserConfigField>;
  userConfigValues?: Record<string, string | number | boolean>;
};

/**
 * Shared state, effects, and handlers for the plugin manager section.
 */
export function usePluginsPanel(cp: Codepilot) {
  const { client, state } = cp;
  const [installed, setInstalled] = useState<InstalledPlugin[]>([]);
  const [market, setMarket] = useState<MarketPlugin[]>([]);
  const [describe, setDescribe] = useState<Record<string, string>>({});
  const [query, setQuery] = useState("");
  const [view, setView] = useState<"list" | "add">("list");
  const [tab, setTab] = useState<"installed" | "market">("installed");
  const [sourceInput, setSourceInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  // The entry awaiting a confirm click (keyed by name), so we surface the
  // install source before running any third-party code.
  const [confirming, setConfirming] = useState<string | null>(null);
  // Capability / side-effect report for whatever is being confirmed, fetched
  // by inspecting the source (download → read manifest → discard) before any
  // install. `inspecting` is the source currently being inspected.
  const [report, setReport] = useState<PluginCapabilityReport | null>(null);
  const [reportSource, setReportSource] = useState<string | null>(null);
  const [reportError, setReportError] = useState<string | undefined>();
  const [inspecting, setInspecting] = useState<string | null>(null);
  // Which installed plugin's userConfig form is expanded (by name).
  const [configOpen, setConfigOpen] = useState<string | null>(null);

  const reload = useCallback(async () => {
    if (state.connection !== "connected") return;
    try {
      const [inst, mkt] = await Promise.all([client.listInstalledPlugins(), client.listPluginMarket()]);
      setInstalled(inst.plugins);
      setMarket(mkt.plugins);
      setDescribe(mkt.describe);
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
    setConfirming(null);
    setReport(null);
    setReportError(undefined);
  }, [reload]);

  const installedNames = useMemo(() => new Set(installed.map((p) => p.name)), [installed]);

  const filteredInstalled = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return installed;
    return installed.filter((p) => p.name.toLowerCase().includes(q) || p.description.toLowerCase().includes(q));
  }, [installed, query]);

  const filteredMarket = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return market;
    return market.filter(
      (p) => p.name.toLowerCase().includes(q) || p.description.toLowerCase().includes(q) || (p.tags ?? []).some((tag) => tag.toLowerCase().includes(q)),
    );
  }, [market, query]);

  // Inspect a source before installing: fetches what the plugin WILL do
  // (tools / side effects) so the confirm step shows it. Keyed so the UI can
  // reveal the report under the right entry.
  const doInspect = async (source: string, key: string): Promise<void> => {
    setConfirming(key);
    setReport(null);
    setReportSource(null);
    setReportError(undefined);
    setInspecting(source);
    try {
      const r = await client.inspectPlugin(source);
      setReport(r);
      setReportSource(source.trim());
    } catch (err) {
      setReportError(describeError(err));
    } finally {
      setInspecting(null);
    }
  };

  const doInstall = async (source: string): Promise<void> => {
    const trimmed = source.trim();
    const expectedHash = report && reportSource === trimmed ? report.contentHash : undefined;
    if (!expectedHash) {
      setError(t("Inspect the plugin before installing."));
      return;
    }
    setBusy(true);
    setNotice(undefined);
    setError(undefined);
    try {
      const r = await client.installPlugin(source, expectedHash);
      setNotice(`${t("Installed")} ${r.name} — ${t("restart the session to activate it.")}`);
      setConfirming(null);
      setReport(null);
      setReportSource(null);
      setReportError(undefined);
      setSourceInput("");
      setView("list");
      setTab("installed");
      await reload();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const doTrust = async (name: string): Promise<void> => {
    setBusy(true);
    setNotice(undefined);
    setError(undefined);
    try {
      await client.trustPlugin(name);
      setNotice(`${t("Approved")} ${name} — ${t("restart the session to activate it.")}`);
      await reload();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const doUninstall = async (name: string): Promise<void> => {
    setBusy(true);
    setNotice(undefined);
    setError(undefined);
    try {
      const r = await client.uninstallPlugin(name);
      setNotice(r.removed ? `${t("Uninstalled")} ${name}` : `${name}: ${t("not installed")}`);
      await reload();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const doWriteConfig = async (plugin: string, key: string, value: string | number | boolean | null): Promise<void> => {
    setError(undefined);
    try {
      await client.setPluginUserConfig(plugin, key, value);
      await reload();
    } catch (err) {
      setError(describeError(err));
    }
  };

  return {
    installed,
    market,
    describe,
    query,
    setQuery,
    view,
    setView,
    tab,
    setTab,
    sourceInput,
    setSourceInput,
    busy,
    error,
    setError,
    notice,
    setNotice,
    confirming,
    setConfirming,
    report,
    setReport,
    reportError,
    setReportError,
    inspecting,
    setInspecting,
    configOpen,
    setConfigOpen,
    installedNames,
    filteredInstalled,
    filteredMarket,
    doInspect,
    doInstall,
    doTrust,
    doUninstall,
    doWriteConfig,
  };
}
