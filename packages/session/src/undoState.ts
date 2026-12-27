// Per-turn undo ownership: pre-images, shadow-git trees, and the undo/redo stacks.

import type { WorkspaceTracker } from "@codepilot/workspace/workspaceTracker.js";
import type { UndoEntry } from "./sessionHistory.js";

export class UndoState {
  #touched = new Set<string>();
  #preImages = new Map<string, Buffer | null>();
  #pendingWrites = new Map<string, string[]>();
  #baseTree: string | null = null;
  #treePending = false;
  #tracker: WorkspaceTracker | null | undefined;
  #undo: UndoEntry[] = [];
  #redo: UndoEntry[] = [];

  touchedFiles(): readonly string[] {
    return [...this.#touched];
  }

  addTouched(path: string): void {
    this.#touched.add(path);
  }

  beginTurn(): void {
    this.#preImages = new Map();
    this.#pendingWrites = new Map();
    this.#baseTree = null;
    this.#treePending = true;
  }

  endTurn(): void {
    this.#preImages = new Map();
    this.#pendingWrites = new Map();
    this.#baseTree = null;
    this.#treePending = false;
  }

  treePending(): boolean {
    return this.#treePending;
  }

  markTreeCaptured(): void {
    this.#treePending = false;
  }

  baseTree(): string | null {
    return this.#baseTree;
  }

  setBaseTree(tree: string | null): void {
    this.#baseTree = tree;
  }

  pendingWrites(toolCallId: string): readonly string[] {
    return this.#pendingWrites.get(toolCallId) ?? [];
  }

  setPendingWrites(toolCallId: string, paths: string[]): void {
    this.#pendingWrites.set(toolCallId, paths);
  }

  clearPendingWrites(toolCallId: string): void {
    this.#pendingWrites.delete(toolCallId);
  }

  hasPreImage(abs: string): boolean {
    return this.#preImages.has(abs);
  }

  setPreImage(abs: string, bytes: Buffer | null): void {
    this.#preImages.set(abs, bytes);
  }

  preImages(): ReadonlyMap<string, Buffer | null> {
    return new Map(this.#preImages);
  }

  preImagePaths(): readonly string[] {
    return [...this.#preImages.keys()];
  }

  preImageCount(): number {
    return this.#preImages.size;
  }

  undoDepth(): number {
    return this.#undo.length;
  }

  redoDepth(): number {
    return this.#redo.length;
  }

  peekUndo(): UndoEntry | undefined {
    return this.#undo[this.#undo.length - 1];
  }

  pushUndo(entry: UndoEntry): void {
    this.#undo.push(entry);
  }

  popUndo(): UndoEntry | undefined {
    return this.#undo.pop();
  }

  replaceUndo(entries: UndoEntry[]): void {
    this.#undo = entries;
  }

  undoEntries(): readonly UndoEntry[] {
    return [...this.#undo];
  }

  clearRedo(): void {
    this.#redo = [];
  }

  pushRedo(entry: UndoEntry): void {
    this.#redo.push(entry);
  }

  popRedo(): UndoEntry | undefined {
    return this.#redo.pop();
  }

  replaceRedo(entries: UndoEntry[]): void {
    this.#redo = entries;
  }

  tracker(): WorkspaceTracker | null | undefined {
    return this.#tracker;
  }

  setTracker(tracker: WorkspaceTracker | null): void {
    this.#tracker = tracker;
  }
}
