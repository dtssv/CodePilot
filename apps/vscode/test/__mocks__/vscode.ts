// Minimal mock of the `vscode` module for unit tests.
//
// The real `vscode` module only exists inside the VSCode extension host, so
// under vitest we substitute this stub via the `test.alias` entry in
// vitest.config.ts. It implements just the API surface our extension code
// touches (workspace config, status bar, commands, Uri, Disposable), with a
// mutable configuration store so tests can simulate settings changes.

export interface MockConfigurationChangeEvent {
  affectsConfiguration(section: string): boolean;
}

type ConfigurationChangeListener = (e: MockConfigurationChangeEvent) => void;

/** In-memory backing store for workspace configuration, keyed by full
 * section path (e.g. "codepilot.serverPath"). Tests mutate this via
 * `__setConfig` / `__resetConfig`. */
const configStore = new Map<string, unknown>();

export function __setConfig(key: string, value: unknown): void {
  configStore.set(key, value);
}

export function __resetConfig(values: Record<string, unknown> = {}): void {
  configStore.clear();
  for (const [k, v] of Object.entries(values)) configStore.set(k, v);
}

/** Fire the registered onDidChangeConfiguration listeners, pretending the
 * given section changed. */
export function __fireConfigChange(section = "codepilot"): void {
  const e: MockConfigurationChangeEvent = {
    affectsConfiguration: (s: string) => section === s || section.startsWith(`${s}.`),
  };
  for (const l of configChangeListeners) l(e);
}

const configChangeListeners = new Set<ConfigurationChangeListener>();

export class Disposable {
  private readonly fn: () => void;
  constructor(fn: () => void) {
    this.fn = fn;
  }
  dispose(): void {
    this.fn();
  }
  static from(...disposables: Array<{ dispose(): void }>): Disposable {
    return new Disposable(() =>
      disposables.forEach((d) => {
        d.dispose();
      }),
    );
  }
}

export interface WorkspaceConfiguration {
  get<T>(key: string, defaultValue: T): T;
}

class MockWorkspaceConfiguration implements WorkspaceConfiguration {
  constructor(private readonly section: string) {}
  get<T>(key: string, defaultValue: T): T {
    // The extension passes full keys (e.g. "codepilot.serverPath") even when
    // the configuration object was created for the "codepilot" section, so
    // honor full keys verbatim and fall back to section-relative lookup.
    const full = !this.section || key.startsWith(`${this.section}.`) ? key : `${this.section}.${key}`;
    const v = configStore.get(full);
    return (v === undefined ? defaultValue : v) as T;
  }
  async update(key: string, value: unknown): Promise<void> {
    const full = !this.section || key.startsWith(`${this.section}.`) ? key : `${this.section}.${key}`;
    if (value === undefined) configStore.delete(full);
    else configStore.set(full, value);
  }
}

/** Workspace folders exposed via `workspace.workspaceFolders`. Tests set
 * this to control the cwd passed to the server. */
export let __workspaceFolders: Array<{ uri: { fsPath: string } }> | undefined = undefined;
export function __setWorkspaceFolders(folders: Array<{ uri: { fsPath: string } }> | undefined): void {
  __workspaceFolders = folders;
}

export enum ConfigurationTarget {
  Global = 1,
  Workspace = 2,
  WorkspaceFolder = 3,
}

export const workspace = {
  getConfiguration(section?: string): WorkspaceConfiguration {
    return new MockWorkspaceConfiguration(section ?? "");
  },
  onDidChangeConfiguration(listener: ConfigurationChangeListener): Disposable {
    configChangeListeners.add(listener);
    return new Disposable(() => configChangeListeners.delete(listener));
  },
  get workspaceFolders() {
    return __workspaceFolders;
  },
  asRelativePath(uri: { fsPath?: string } | string): string {
    return typeof uri === "string" ? uri : (uri.fsPath ?? "");
  },
};

/* ---------------- status bar ---------------- */

export enum StatusBarAlignment {
  Left = 1,
  Right = 2,
}

export interface StatusBarItem {
  text: string;
  tooltip: string | undefined;
  command: string | undefined;
  show(): void;
  hide(): void;
  dispose(): void;
}

/** Every status bar item created through the mock, so tests can inspect the
 * last-rendered text without spying on the factory. */
export const __statusBarItems: StatusBarItem[] = [];

export const ColorThemeKind = {
  Light: 1,
  Dark: 2,
  HighContrast: 3,
  HighContrastLight: 4,
} as const;

const themeListeners = new Set<(t: { kind: number }) => void>();

export function __setColorTheme(kind: number): void {
  window.activeColorTheme = { kind };
  for (const l of themeListeners) l({ kind });
}

export const __infoMessages: Array<{ message: string; items: string[] }> = [];
export const __infoChoiceQueue: Array<string | undefined> = [];
export const __openedExternals: Uri[] = [];

export enum ProgressLocation {
  Notification = 15,
}

export const env = {
  language: "en",
  async openExternal(target: Uri): Promise<boolean> {
    __openedExternals.push(target);
    return true;
  },
};

/** Active editor exposed via `window.activeTextEditor`. Tests set this to
 * drive the completion provider's selection/gating logic. */
export let __activeTextEditor: unknown = undefined;
export function __setActiveTextEditor(editor: unknown): void {
  __activeTextEditor = editor;
}

export const window = {
  activeColorTheme: { kind: 2 } as { kind: number },
  get activeTextEditor() {
    return __activeTextEditor;
  },
  async showInformationMessage(message: string, ...items: string[]): Promise<string | undefined> {
    __infoMessages.push({ message, items });
    const pick = __infoChoiceQueue.shift();
    return pick !== undefined ? pick : undefined;
  },
  async withProgress(_options: unknown, task: (progress: unknown, token: unknown) => Promise<unknown>): Promise<unknown> {
    return task({ report: () => {} }, { isCancellationRequested: false });
  },
  onDidChangeActiveColorTheme(listener: (t: { kind: number }) => void): Disposable {
    themeListeners.add(listener);
    return new Disposable(() => themeListeners.delete(listener));
  },
  createStatusBarItem(_alignment?: StatusBarAlignment, _priority?: number): StatusBarItem {
    const item: StatusBarItem = {
      text: "",
      tooltip: undefined,
      command: undefined,
      show: () => {},
      hide: () => {},
      dispose: () => {},
    };
    __statusBarItems.push(item);
    return item;
  },
};

/* ---------------- commands ---------------- */

/** Recorded executeCommand invocations: [command, ...args]. */
export const __executedCommands: Array<{ command: string; args: unknown[] }> = [];

export function __resetCommands(): void {
  __executedCommands.length = 0;
}

export const commands = {
  async executeCommand(command: string, ...args: unknown[]): Promise<unknown> {
    __executedCommands.push({ command, args });
    return undefined;
  },
};

/* ---------------- Uri ---------------- */

export class Uri {
  readonly scheme: string;
  readonly fsPath: string;
  private constructor(scheme: string, fsPath: string) {
    this.scheme = scheme;
    this.fsPath = fsPath;
  }
  static file(path: string): Uri {
    return new Uri("file", path);
  }

  static parse(value: string): Uri {
    const scheme = value.split(":", 1)[0] ?? "";
    return new Uri(scheme, value);
  }
  static joinPath(base: Uri, ...pathSegments: string[]): Uri {
    const joined = [base.fsPath, ...pathSegments].join("/").replace(/\/+/g, "/");
    return new Uri(base.scheme, joined);
  }
  toString(): string {
    return `${this.scheme}://${this.fsPath}`;
  }
}

/* ---------------- editor primitives (completion) ---------------- */

export class Position {
  constructor(
    readonly line: number,
    readonly character: number,
  ) {}
}

export class Range {
  constructor(
    readonly start: Position,
    readonly end: Position,
  ) {}
}

export class Selection {
  constructor(
    readonly anchor: Position,
    readonly active: Position,
  ) {}
  get isEmpty(): boolean {
    return this.anchor.line === this.active.line && this.anchor.character === this.active.character;
  }
}

export class InlineCompletionItem {
  constructor(
    readonly insertText: string,
    readonly range?: Range,
  ) {}
}

/** Minimal cancellation token + source, enough for the completion provider. */
export class CancellationTokenSource {
  private listeners = new Set<() => void>();
  private cancelled = false;
  readonly token = {
    isCancellationRequested: false,
    onCancellationRequested: (fn: () => void): Disposable => {
      this.listeners.add(fn);
      return new Disposable(() => this.listeners.delete(fn));
    },
  };
  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.token.isCancellationRequested = true;
    for (const fn of this.listeners) fn();
  }
  dispose(): void {
    this.listeners.clear();
  }
}

export const languages = {
  registerInlineCompletionItemProvider(_selector: unknown, _provider: unknown): Disposable {
    return new Disposable(() => {});
  },
};

/* ---------------- misc ---------------- */

/** Reset all mock state between tests. */
export function __resetAll(): void {
  __resetConfig();
  __setWorkspaceFolders(undefined);
  __statusBarItems.length = 0;
  __resetCommands();
  configChangeListeners.clear();
  themeListeners.clear();
  window.activeColorTheme = { kind: 2 };
  __setActiveTextEditor(undefined);
}
