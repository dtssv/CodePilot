import { useCallback, useEffect, useRef, useState } from "react";

import type { CodepilotClient } from "../protocol/client.js";
import { t } from "../i18n.js";
import { ExternalIcon, FileIcon, FolderIcon, SpinnerIcon, XIcon } from "./Icons.js";
import { parentPath, parseReference, previewKind } from "../state/paths.js";
import { formatBytes } from "../state/images.js";
import { langFromPath } from "../state/highlighter.js";
import { FindOverlay } from "./FindOverlay.js";
import { useFindShortcut } from "./FindBar.js";
import { HighlightedCode } from "./HighlightedCode.js";
import { Markdown } from "./Markdown.js";

/** One level of a folder shown in the preview: ".." first, then directories,
 * then files. Every row navigates inside the same modal — a folder drills down,
 * a file swaps the modal to that file's content. */
function DirectoryListing({
  entries,
  parent,
  onOpen,
  onUp,
}: {
  entries: Array<{
    name: string;
    path: string;
    kind: "file" | "directory";
    size?: number;
  }>;
  /** Parent path for the ".." row; `null` at a root (no way up). */
  parent: string | null;
  onOpen(path: string): void;
  onUp(): void;
}): React.ReactElement {
  const rowClass =
    "flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left font-mono text-[12px] transition-colors hover:bg-[var(--color-surface-hover)]";
  return (
    <div>
      {parent && (
        <button type="button" className={rowClass} onClick={onUp} title={parent}>
          <FolderIcon className="h-3.5 w-3.5 shrink-0 text-[var(--color-ink-faint)]" />
          <span className="truncate text-[var(--color-ink-dim)]">..</span>
        </button>
      )}
      {entries.length === 0 ? (
        <div className="px-2 py-1.5 text-[12px] text-[var(--color-ink-faint)]">{t("Empty folder")}</div>
      ) : (
        entries.map((e) => (
          <button key={e.path} type="button" className={rowClass} onClick={() => onOpen(e.path)} title={e.path}>
            {e.kind === "directory" ? (
              <FolderIcon className="h-3.5 w-3.5 shrink-0 text-[var(--color-ink-faint)]" />
            ) : (
              <FileIcon className="h-3.5 w-3.5 shrink-0 text-[var(--color-ink-faint)]" />
            )}
            <span className={`truncate ${e.kind === "directory" ? "text-[var(--color-ink)]" : "text-[var(--color-ink-dim)]"}`}>
              {e.name}
              {e.kind === "directory" ? "/" : ""}
            </span>
            {e.kind === "file" && e.size !== undefined && (
              <span className="ml-auto shrink-0 text-[11px] tabular-nums text-[var(--color-ink-faint)]">{formatBytes(e.size)}</span>
            )}
          </button>
        ))
      )}
    </div>
  );
}

/** In-app preview for deliverables / transcript paths (md, code, images, text).
 * A folder (`apps/web/src`) previews its listing: directories drill down, files
 * open in place, so a path link to a directory stays useful instead of EISDIR. */
export function FilePreview({
  client,
  path,
  cwd,
  onClose,
  onOpenExternally,
}: {
  client: CodepilotClient;
  path: string;
  cwd?: string;
  onClose(): void;
  onOpenExternally?: (path: string) => void;
}): React.ReactElement {
  const [payload, setPayload] = useState<
    | {
        kind: "file";
        content: string;
        encoding: "utf8" | "base64";
        mediaType?: string;
        truncated?: boolean;
      }
    | {
        kind: "directory";
        entries: Array<{
          name: string;
          path: string;
          kind: "file" | "directory";
          size?: number;
        }>;
      }
    | null
  >(null);
  /** Path the modal currently shows — the opened path, or wherever a folder
   * drill-down landed. Kept apart from the `path` prop so the modal can walk. */
  const initialRef = useRef(parseReference(path));
  const [target, setTarget] = useState(initialRef.current.path);
  const [targetLine, setTargetLine] = useState<number | undefined>(initialRef.current.line);
  // The server resolves a bare/relative name to the real workspace-relative
  // path (e.g. "subagent.ts" → "packages/core/src/subagent/subagent.ts"). Open-in-editor
  // must use THAT, not the original prop, or it joins the wrong path and the
  // host reports "Failed to open path".
  const [resolvedPath, setResolvedPath] = useState<string>(initialRef.current.path);
  const [error, setError] = useState<string | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [showFind, setShowFind] = useState(false);
  /** Bumped on every ⌘F so a repeat press refocuses the field. */
  const [findKey, setFindKey] = useState(0);
  const showFindRef = useRef(false);
  showFindRef.current = showFind;
  // This modal sits above the transcript, so its find scope is registered after
  // the layout's — ⌘F here searches the file, not the conversation.
  const openFind = useCallback(() => {
    setShowFind(true);
    setFindKey((k) => k + 1);
  }, []);
  useFindShortcut(openFind, payload?.kind === "file" && payload.encoding === "utf8");
  // A new target (or a reload of this one) invalidates the old match set.
  useEffect(() => setShowFind(false), []);
  // A fresh `path` prop (another transcript link clicked) restarts from there.
  useEffect(() => {
    const ref = parseReference(path);
    setTarget(ref.path);
    setTargetLine(ref.line);
  }, [path]);

  const navigate = useCallback((next: string, line?: number | null) => {
    setTarget(next);
    setTargetLine(line === null ? undefined : line);
  }, []);

  useEffect(() => {
    let live = true;
    setPayload(null);
    setError(null);
    setResolvedPath(target);
    client
      .readWorkspace(target, cwd)
      .then((r) => {
        if (!live) return;
        if (r.path) setResolvedPath(r.path);
        if (r.kind === "directory") {
          setPayload({ kind: "directory", entries: r.entries ?? [] });
          return;
        }
        setPayload({
          kind: "file",
          content: r.content,
          encoding: r.encoding ?? "utf8",
          mediaType: r.mediaType,
          truncated: r.truncated,
        });
      })
      .catch((err) => live && setError(String(err instanceof Error ? err.message : err)));
    return () => {
      live = false;
    };
  }, [client, target, cwd]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== "Escape") return;
      // Find bar first: closing the whole preview on the same Escape would be a
      // surprise while the user is stepping through matches.
      if (showFindRef.current) {
        setShowFind(false);
        return;
      }
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const kind = previewKind(resolvedPath);
  const name = resolvedPath.split(/[/\\]/).pop() || resolvedPath;
  /** Parent of the shown folder, for the ".." row (`null` at a root). */
  const parent = parentPath(resolvedPath);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm [-webkit-app-region:no-drag] sm:p-6" onClick={onClose}>
      <div
        className="relative flex max-h-full w-full max-w-4xl animate-fade-in flex-col overflow-hidden rounded-sm border border-[var(--color-edge)] bg-[var(--color-surface)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={name}
      >
        <div className="flex items-center gap-2 border-b border-[var(--color-edge-subtle)] px-4 py-2.5">
          {payload?.kind === "directory" ? (
            <FolderIcon className="h-4 w-4 shrink-0 text-[var(--color-ink-faint)]" />
          ) : (
            <FileIcon className="h-4 w-4 shrink-0 text-[var(--color-ink-faint)]" />
          )}
          <div className="min-w-0 flex-1 select-text">
            <div className="truncate text-[13px] font-medium text-[var(--color-ink)]">{name}</div>
            <div className="truncate font-mono text-[11px] text-[var(--color-ink-faint)]">
              {resolvedPath}
              {targetLine !== undefined ? `:${targetLine}` : ""}
            </div>
          </div>
          <div className="ml-auto flex items-center gap-1">
            {onOpenExternally && (
              <button type="button" className="cp-icon-btn" title={t("Open in editor")} onClick={() => onOpenExternally(resolvedPath)}>
                <ExternalIcon />
              </button>
            )}
            <button type="button" className="cp-icon-btn" title={t("Close")} onClick={onClose}>
              <XIcon />
            </button>
          </div>
        </div>
        <div ref={contentRef} data-preview-scroll="" className="min-h-40 flex-1 overflow-auto p-4">
          {error ? (
            /ENOENT|no such file/i.test(error) ? (
              <div className="flex flex-col gap-1 text-[13px]">
                <span className="text-[var(--color-ink-dim)]">{t("File not found — it may have been moved or deleted since it was referenced.")}</span>
                <span className="font-mono text-[11px] text-[var(--color-ink-faint)]">{resolvedPath}</span>
              </div>
            ) : (
              <div className="text-[13px] text-[var(--color-remove)]">{error}</div>
            )
          ) : payload === null ? (
            <SpinnerIcon className="h-4 w-4 text-[var(--color-accent)]" />
          ) : payload.kind === "directory" ? (
            <DirectoryListing entries={payload.entries} parent={parent} onOpen={(p) => navigate(p, null)} onUp={() => parent && navigate(parent, null)} />
          ) : payload.encoding === "base64" && (kind === "image" || payload.mediaType?.startsWith("image/")) ? (
            <div className="flex justify-center">
              <img
                src={`data:${payload.mediaType ?? "image/png"};base64,${payload.content}`}
                alt={name}
                className="max-h-[70vh] max-w-full rounded-sm border border-[var(--color-edge-subtle)] object-contain"
              />
            </div>
          ) : kind === "markdown" ? (
            <Markdown text={payload.content} />
          ) : (
            <HighlightedCode
              code={payload.content}
              lang={langFromPath(resolvedPath)}
              startLine={targetLine}
              scrollRootRef={contentRef}
              className="overflow-x-auto rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] p-3 text-[12px] leading-5 [&>pre]:m-0 [&>pre]:whitespace-pre-wrap"
              preClassName="overflow-x-auto rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] p-3 font-mono text-[12px] leading-5 whitespace-pre-wrap text-[var(--color-ink)]"
            />
          )}
          {payload?.kind === "file" && payload.truncated && (
            <div className="mt-3 text-[11px] text-[var(--color-ink-faint)]">{t("Preview truncated (file larger than 512 KiB).")}</div>
          )}
        </div>
        {showFind && <FindOverlay rootRef={contentRef} onClose={() => setShowFind(false)} placeholder={t("Find in file…")} focusKey={findKey} />}
      </div>
    </div>
  );
}
