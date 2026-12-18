import type { RecordValue } from "./bot_api";

const DEFAULT_MAX_CONTROL_QUEUE = 1024;
export const MIN_DRAIN_TIMEOUT_MS = 1;
export const MAX_DRAIN_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_DRAIN_TIMEOUT_MS = 30_000;
const MAX_SYNC_FRAMES_PER_TICK = 32;
const MAX_DIRECT_DRAIN_FRAMES = 4096;

export interface PulledStreamFrame {
  frame: RecordValue;
  hasMore: boolean;
}

export type StreamFramePuller = (streamKey: string) => PulledStreamFrame | null;

export interface FrameDispatcher {
  sendControl(frame: RecordValue): void;
  notifyStreamReady(streamKey: string): void;
  removeStream(streamKey: string): void;
  setStreamPuller(puller: StreamFramePuller): void;
  isHealthy(): boolean;
}

export interface FairStdioWriterOptions {
  maxControlQueue?: number;
  drainTimeoutMs?: number;
  onFailure?: () => void;
}

/**
 * Serialized newline-delimited JSON writer shared by ordinary RPC responses,
 * terminal stream errors, and per-stream push notifications.
 *
 * Handles `Writable.write() === false`, `"drain"`, output errors/closures,
 * bounded control buffering, and round-robin fairness across active streams.
 */
export class FairStdioWriter implements FrameDispatcher {
  private readonly controlQueue: RecordValue[] = [];
  private readonly readyStreams: string[] = [];
  private readonly readySet = new Set<string>();
  private readonly flushWaiters: Array<() => void> = [];
  private readonly maxControlQueue: number;
  private readonly drainTimeoutMs: number;
  private readonly onFailure?: () => void;

  private puller?: StreamFramePuller;
  private waitingDrain = false;
  private pumpScheduled = false;
  private pumpTimer?: ReturnType<typeof setImmediate>;
  private drainTimer?: ReturnType<typeof setTimeout>;
  private lastSourceWasControl = false;
  private failed = false;
  private closed = false;

  private readonly handleOutputFailure = () => {
    this.fail();
  };

  private readonly handleDrain = () => {
    if (!this.waitingDrain) return;
    this.waitingDrain = false;
    this.clearDrainTimer();
    if (!this.failed && !this.closed) {
      this.pump();
    }
    this.maybeResolveFlush();
  };

  constructor(
    private readonly output: NodeJS.WritableStream,
    options: FairStdioWriterOptions = {},
  ) {
    this.maxControlQueue = options.maxControlQueue ?? DEFAULT_MAX_CONTROL_QUEUE;
    const rawDrainTimeout = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
    if (
      typeof rawDrainTimeout !== "number" ||
      !Number.isSafeInteger(rawDrainTimeout) ||
      rawDrainTimeout < MIN_DRAIN_TIMEOUT_MS ||
      rawDrainTimeout > MAX_DRAIN_TIMEOUT_MS
    ) {
      throw new RangeError(
        `drainTimeoutMs must be an integer between ${MIN_DRAIN_TIMEOUT_MS} and ${MAX_DRAIN_TIMEOUT_MS}.`,
      );
    }
    this.drainTimeoutMs = rawDrainTimeout;
    this.onFailure = options.onFailure;
    this.output.on?.("error", this.handleOutputFailure);
    this.output.on?.("close", this.handleOutputFailure);
  }

  setStreamPuller(puller: StreamFramePuller): void {
    this.puller = puller;
  }

  isHealthy(): boolean {
    return !this.failed && !this.closed;
  }

  sendControl(frame: RecordValue): void {
    if (this.failed || this.closed) return;
    if (this.controlQueue.length >= this.maxControlQueue) {
      this.fail();
      return;
    }
    this.controlQueue.push(frame);
    this.schedulePump();
  }

  notifyStreamReady(streamKey: string): void {
    if (this.failed || this.closed) return;
    if (!this.readySet.has(streamKey)) {
      this.readySet.add(streamKey);
      this.readyStreams.push(streamKey);
    }
    this.schedulePump();
  }

  removeStream(streamKey: string): void {
    if (!this.readySet.delete(streamKey)) return;
    const idx = this.readyStreams.indexOf(streamKey);
    if (idx !== -1) this.readyStreams.splice(idx, 1);
    this.maybeResolveFlush();
  }

  async flushAndClose(): Promise<void> {
    if (!this.failed && !this.closed) {
      this.pump();
      if (this.hasPendingWork() || this.waitingDrain) {
        await new Promise<void>((resolve) => {
          this.flushWaiters.push(resolve);
        });
      }
    }
    this.close();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearTimers();
    this.controlQueue.length = 0;
    this.readyStreams.length = 0;
    this.readySet.clear();
    this.detachListeners();
    this.resolveAllFlushWaiters();
  }

  private fail(): void {
    if (this.failed) return;
    this.failed = true;
    this.waitingDrain = false;
    this.clearTimers();
    this.controlQueue.length = 0;
    this.readyStreams.length = 0;
    this.readySet.clear();
    this.detachListeners();
    this.resolveAllFlushWaiters();
    this.onFailure?.();
  }

  private hasPendingWork(): boolean {
    return this.controlQueue.length > 0 || this.readyStreams.length > 0;
  }

  private schedulePump(): void {
    if (this.failed || this.closed || this.waitingDrain || this.pumpScheduled) return;
    this.pumpScheduled = true;
    this.pumpTimer = setImmediate(() => {
      this.pumpScheduled = false;
      this.pumpTimer = undefined;
      this.pump();
    });
  }

  private pump(): void {
    if (this.failed || this.closed || this.waitingDrain) return;
    let sent = 0;
    while (sent < MAX_SYNC_FRAMES_PER_TICK && !this.failed && !this.closed && !this.waitingDrain) {
      const frame = this.nextFrame();
      if (!frame) break;
      const line = `${JSON.stringify(frame)}\n`;
      let ok: boolean;
      try {
        ok = this.output.write(line);
      } catch {
        this.fail();
        return;
      }
      sent++;
      if (!ok) {
        this.waitingDrain = true;
        this.output.once?.("drain", this.handleDrain);
        this.drainTimer = setTimeout(() => {
          this.drainTimer = undefined;
          this.fail();
        }, this.drainTimeoutMs);
        return;
      }
    }
    if (this.hasPendingWork() && !this.failed && !this.closed && !this.waitingDrain) {
      this.schedulePump();
    } else {
      this.maybeResolveFlush();
    }
  }

  private nextFrame(): RecordValue | null {
    while (this.hasPendingWork()) {
      const hasControl = this.controlQueue.length > 0;
      const hasStream = this.readyStreams.length > 0;
      const pickControl = hasControl && (!hasStream || !this.lastSourceWasControl);
      if (pickControl) {
        this.lastSourceWasControl = true;
        return this.controlQueue.shift() ?? null;
      }
      if (!hasStream) break;
      this.lastSourceWasControl = false;
      const streamKey = this.readyStreams.shift()!;
      this.readySet.delete(streamKey);
      const pulled = this.puller?.(streamKey) ?? null;
      if (!pulled) continue;
      if (pulled.hasMore && !this.readySet.has(streamKey)) {
        this.readySet.add(streamKey);
        this.readyStreams.push(streamKey);
      }
      return pulled.frame;
    }
    return null;
  }

  private clearDrainTimer(): void {
    if (this.drainTimer !== undefined) {
      clearTimeout(this.drainTimer);
      this.drainTimer = undefined;
    }
  }

  private clearTimers(): void {
    this.clearDrainTimer();
    if (this.pumpTimer !== undefined) {
      clearImmediate(this.pumpTimer);
      this.pumpTimer = undefined;
      this.pumpScheduled = false;
    }
  }

  private detachListeners(): void {
    this.output.off?.("error", this.handleOutputFailure);
    this.output.off?.("close", this.handleOutputFailure);
    this.output.off?.("drain", this.handleDrain);
  }

  private maybeResolveFlush(): void {
    if (this.failed || this.closed || (!this.hasPendingWork() && !this.waitingDrain)) {
      this.resolveAllFlushWaiters();
    }
  }

  private resolveAllFlushWaiters(): void {
    while (this.flushWaiters.length > 0) {
      this.flushWaiters.shift()?.();
    }
  }
}

/**
 * Lightweight synchronous in-memory dispatcher used when `createServer()` is
 * driven directly in tests without `runStdio()`.
 */
export class DirectFrameDispatcher implements FrameDispatcher {
  private readonly readyStreams: string[] = [];
  private readonly readySet = new Set<string>();
  private puller?: StreamFramePuller;
  private draining = false;

  constructor(private readonly emit?: (frame: RecordValue) => void) {}

  setStreamPuller(puller: StreamFramePuller): void {
    this.puller = puller;
  }

  isHealthy(): boolean {
    return true;
  }

  sendControl(frame: RecordValue): void {
    this.emit?.(frame);
  }

  notifyStreamReady(streamKey: string): void {
    if (!this.readySet.has(streamKey)) {
      this.readySet.add(streamKey);
      this.readyStreams.push(streamKey);
    }
    this.drain();
  }

  removeStream(streamKey: string): void {
    if (!this.readySet.delete(streamKey)) return;
    const idx = this.readyStreams.indexOf(streamKey);
    if (idx !== -1) this.readyStreams.splice(idx, 1);
  }

  private drain(): void {
    if (this.draining) return;
    this.draining = true;
    try {
      let sent = 0;
      while (this.readyStreams.length > 0 && sent < MAX_DIRECT_DRAIN_FRAMES) {
        const streamKey = this.readyStreams.shift()!;
        this.readySet.delete(streamKey);
        const pulled = this.puller?.(streamKey) ?? null;
        if (!pulled) continue;
        if (pulled.hasMore && !this.readySet.has(streamKey)) {
          this.readySet.add(streamKey);
          this.readyStreams.push(streamKey);
        }
        this.emit?.(pulled.frame);
        sent++;
      }
      if (this.readyStreams.length > 0) {
        setImmediate(() => this.drain());
      }
    } finally {
      this.draining = false;
    }
  }
}
