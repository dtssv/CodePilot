// Durable inbox ownership: pending steers, follow-ups, and in-flight claims.
// Arrays stay private so callers cannot splice the restart-reconciliation
// queues from outside the inbox methods.

import type { ClaimedFollowUpItem, FollowUpItem } from "@codepilot/contracts/events.js";
import type { ImageAttachment, SavedUpload } from "@codepilot/contracts/blocks.js";
import type { ClaimedSteeringItem, SteeringItem } from "./sessionSteer.js";

export class InboxState {
  #steering: SteeringItem[] = [];
  #followUps: FollowUpItem[] = [];
  #claimedFollowUps: ClaimedFollowUpItem[] = [];
  #claimedSteering: ClaimedSteeringItem[] = [];
  #seq = 0;
  #draining = false;
  #steer: AbortController | null = null;

  seq(): number {
    return this.#seq;
  }

  bumpSeq(): number {
    this.#seq += 1;
    return this.#seq;
  }

  listSteering(): readonly SteeringItem[] {
    return this.#steering.map((item) => ({ ...item }));
  }

  peekSteering(): readonly SteeringItem[] {
    return [...this.#steering];
  }

  steeringCount(): number {
    return this.#steering.length;
  }

  hasPendingSteer(): boolean {
    return this.#steering.some((item) => item.source === "system" || (item.source === "user" && item.delivery === "steer"));
  }

  pushSteer(item: SteeringItem): void {
    this.#steering.push(item);
  }

  insertSteerBySeq(item: SteeringItem): void {
    let insertAt = this.#steering.length;
    if (item.seq !== undefined) {
      const before = this.#steering.findIndex((queued) => queued.seq !== undefined && queued.seq > (item.seq as number));
      if (before >= 0) insertAt = before;
    }
    this.#steering.splice(insertAt, 0, item);
  }

  unshiftSteerIfAbsent(item: SteeringItem): void {
    if (!this.#steering.some((queued) => queued.id === item.id)) this.#steering.unshift(item);
  }

  takeAllSteering(): readonly SteeringItem[] {
    const taken = this.#steering;
    this.#steering = [];
    return taken;
  }

  takeSteeringScope(scope: "all" | "steer"): readonly SteeringItem[] {
    if (scope === "all") return this.takeAllSteering();
    const take: SteeringItem[] = [];
    const keep: SteeringItem[] = [];
    for (const item of this.#steering) {
      if (item.source === "system" || item.delivery === "steer") take.push(item);
      else keep.push(item);
    }
    this.#steering = keep;
    return take;
  }

  takeUserSteering(): readonly SteeringItem[] {
    const late = this.#steering.filter((item) => item.source === "user");
    if (late.length === 0) return [];
    this.#steering = this.#steering.filter((item) => item.source !== "user");
    return late;
  }

  replaceSteering(items: SteeringItem[]): void {
    this.#steering = items;
  }

  listFollowUps(): readonly FollowUpItem[] {
    return this.#followUps.map((item) => ({ ...item }));
  }

  peekFollowUps(): readonly FollowUpItem[] {
    return [...this.#followUps];
  }

  followUpCount(): number {
    return this.#followUps.length;
  }

  firstFollowUp(): FollowUpItem | undefined {
    return this.#followUps[0];
  }

  findFollowUp(id: string): FollowUpItem | undefined {
    return this.#followUps.find((item) => item.id === id);
  }

  hasFollowUp(id: string): boolean {
    return this.#followUps.some((item) => item.id === id);
  }

  pushFollowUp(item: FollowUpItem): void {
    this.#followUps.push(item);
  }

  unshiftFollowUps(items: readonly FollowUpItem[]): void {
    this.#followUps.unshift(...items);
  }

  unshiftFollowUp(item: FollowUpItem): void {
    this.#followUps.unshift(item);
  }

  insertFollowUpAt(index: number, item: FollowUpItem): void {
    this.#followUps.splice(index, 0, item);
  }

  takeFollowUpAt(index: number): FollowUpItem | undefined {
    const [item] = this.#followUps.splice(index, 1);
    return item;
  }

  followUpIndex(id: string): number {
    return this.#followUps.findIndex((item) => item.id === id);
  }

  shiftFollowUp(): FollowUpItem | undefined {
    return this.#followUps.shift();
  }

  removeFollowUp(id: string): boolean {
    const before = this.#followUps.length;
    this.#followUps = this.#followUps.filter((item) => item.id !== id);
    return this.#followUps.length !== before;
  }

  clearFollowUps(): boolean {
    if (this.#followUps.length === 0) return false;
    this.#followUps = [];
    return true;
  }

  replaceFollowUps(items: FollowUpItem[]): void {
    this.#followUps = items;
  }

  finishFollowUpPreparation(
    id: string,
    expectedRawText: string,
    prepared: {
      text: string;
      images?: ImageAttachment[] | undefined;
      savedFiles?: SavedUpload[] | undefined;
    } | null,
  ): boolean {
    const item = this.findFollowUp(id);
    if (!item) return false;
    delete item.preparing;
    if (prepared === null) item.preparationFailed = true;
    if (prepared !== null && item.text === expectedRawText) {
      item.prepared = true;
      item.preparedText = prepared.text;
      if (prepared.images?.length) item.preparedImages = prepared.images;
      else delete item.preparedImages;
      if (prepared.savedFiles?.length) item.savedFiles = prepared.savedFiles;
      else delete item.savedFiles;
    }
    return true;
  }

  updateFollowUpText(id: string, text: string): boolean {
    const item = this.findFollowUp(id);
    if (!item) return false;
    if (item.text === text) return true;
    item.text = text;
    delete item.prepared;
    delete item.preparedText;
    delete item.preparedImages;
    delete item.preparationFailed;
    return true;
  }

  listClaimedFollowUps(): readonly ClaimedFollowUpItem[] {
    return this.#claimedFollowUps.map((item) => ({ ...item }));
  }

  peekClaimedFollowUps(): readonly ClaimedFollowUpItem[] {
    return [...this.#claimedFollowUps];
  }

  findClaimedFollowUp(id: string): ClaimedFollowUpItem | undefined {
    return this.#claimedFollowUps.find((item) => item.id === id);
  }

  hasClaimedFollowUp(id: string): boolean {
    return this.#claimedFollowUps.some((item) => item.id === id);
  }

  claimFollowUp(item: FollowUpItem): void {
    this.#claimedFollowUps.push({ ...item, claimedAt: Date.now() });
  }

  dropClaimedFollowUp(id: string): void {
    this.#claimedFollowUps = this.#claimedFollowUps.filter((item) => item.id !== id);
  }

  replaceClaimedFollowUps(items: ClaimedFollowUpItem[]): void {
    this.#claimedFollowUps = items;
  }

  takeClaimedFollowUp(id: string): ClaimedFollowUpItem | undefined {
    const index = this.#claimedFollowUps.findIndex((item) => item.id === id);
    if (index < 0) return undefined;
    const [claim] = this.#claimedFollowUps.splice(index, 1);
    return claim;
  }

  listClaimedSteering(): readonly ClaimedSteeringItem[] {
    return this.#claimedSteering.map((item) => ({ ...item }));
  }

  peekClaimedSteering(): readonly ClaimedSteeringItem[] {
    return [...this.#claimedSteering];
  }

  claimSteering(items: readonly SteeringItem[]): void {
    const now = Date.now();
    for (const item of items) {
      if (item.source !== "user") continue;
      const id = item.id ?? "";
      if (!id) continue;
      this.#claimedSteering.push({ ...item, id, claimedAt: now });
    }
  }

  confirmSteering(ids: readonly string[]): boolean {
    if (ids.length === 0) return false;
    const done = new Set(ids);
    const before = this.#claimedSteering.length;
    this.#claimedSteering = this.#claimedSteering.filter((item) => !done.has(item.id));
    return this.#claimedSteering.length !== before;
  }

  releaseSteering(ids: readonly string[]): void {
    for (const id of [...ids].reverse()) {
      const index = this.#claimedSteering.findIndex((item) => item.id === id);
      if (index < 0) continue;
      const [claimed] = this.#claimedSteering.splice(index, 1);
      if (!claimed) continue;
      const { claimedAt: _claimedAt, ...queued } = claimed;
      this.unshiftSteerIfAbsent(queued);
    }
  }

  replaceClaimedSteering(items: ClaimedSteeringItem[]): void {
    this.#claimedSteering = items;
  }

  isDraining(): boolean {
    return this.#draining;
  }

  beginDrain(): boolean {
    if (this.#draining) return false;
    this.#draining = true;
    return true;
  }

  endDrain(): void {
    this.#draining = false;
  }

  abortSteer(): void {
    this.#steer?.abort();
  }

  rotateSteerIfAborted(): void {
    if (this.#steer?.signal.aborted) this.#steer = new AbortController();
  }

  resetSteerController(): void {
    this.#steer = new AbortController();
  }

  steerSignal(): AbortSignal | undefined {
    return this.#steer?.signal;
  }

  clearMemoryQueues(): void {
    this.#followUps = [];
    this.#steering = [];
  }

  snapshotForPersist(): {
    steering: readonly SteeringItem[];
    followUps: readonly FollowUpItem[];
    claimedFollowUps: readonly ClaimedFollowUpItem[];
    claimedSteering: readonly ClaimedSteeringItem[];
    inboxSeq: number;
  } {
    return {
      steering: this.listSteering(),
      followUps: this.listFollowUps(),
      claimedFollowUps: this.listClaimedFollowUps(),
      claimedSteering: this.listClaimedSteering(),
      inboxSeq: this.#seq,
    };
  }
}
