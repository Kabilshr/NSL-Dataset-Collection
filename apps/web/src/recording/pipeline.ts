import type { ChunkAck } from "@nsl/contracts";
import { engineFailure, isRetryableTransportError } from "./errors";
import { sha256Hex } from "./hash";
import type { BoundedChunkQueue } from "./queue";
import type { EngineError, QueuedChunk } from "./types";

export interface UploadPipelineOptions {
  queue: BoundedChunkQueue;
  send: (chunk: QueuedChunk, sha256: string) => Promise<ChunkAck>;
  hash?: (blob: Blob) => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  retryable?: (error: unknown) => boolean;
  onChange?: () => void;
  onAck?: (chunk: QueuedChunk, ack: ChunkAck) => void;
  onFailure?: (error: EngineError) => void;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Strictly sequential uploader. One chunk is in flight at a time, retries
 * reuse the same head chunk and the same cached SHA-256, and a non-retryable
 * error stops the loop instead of skipping ahead (order is never broken).
 */
export class UploadPipeline {
  private readonly queue: BoundedChunkQueue;
  private readonly send: (chunk: QueuedChunk, sha256: string) => Promise<ChunkAck>;
  private readonly hash: (blob: Blob) => Promise<string>;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxAttempts: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly retryable: (error: unknown) => boolean;
  private readonly onChange: () => void;
  private readonly onAck: ((chunk: QueuedChunk, ack: ChunkAck) => void) | undefined;
  private readonly onFailure: ((error: EngineError) => void) | undefined;

  private running = false;
  private attempt = 0;
  private failure: EngineError | null = null;
  private readonly idleWaiters: Array<() => void> = [];

  constructor(options: UploadPipelineOptions) {
    this.queue = options.queue;
    this.send = options.send;
    this.hash = options.hash ?? sha256Hex;
    this.sleep = options.sleep ?? defaultSleep;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 5);
    this.backoffBaseMs = Math.max(1, options.backoffBaseMs ?? 250);
    this.backoffMaxMs = Math.max(this.backoffBaseMs, options.backoffMaxMs ?? 8_000);
    this.retryable = options.retryable ?? isRetryableTransportError;
    this.onChange = options.onChange ?? (() => {});
    this.onAck = options.onAck;
    this.onFailure = options.onFailure;
  }

  get busy(): boolean {
    return this.running;
  }

  get currentFailure(): EngineError | null {
    return this.failure;
  }

  get retryState(): { attempt: number; maxAttempts: number } | null {
    if (!this.running || this.attempt <= 1) return null;
    return { attempt: this.attempt, maxAttempts: this.maxAttempts };
  }

  /** Starts draining unless already running or stopped on a permanent failure. */
  kick(): void {
    if (this.running || this.failure) return;
    if (this.queue.isEmpty) return;
    void this.run();
    this.onChange();
  }

  waitForIdle(): Promise<void> {
    if (!this.running) return Promise.resolve();
    return new Promise((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  reset(): void {
    this.failure = null;
    this.attempt = 0;
  }

  private async run(): Promise<void> {
    this.running = true;
    this.onChange();
    try {
      for (;;) {
        const chunk = this.queue.peek();
        if (!chunk) return;
        this.attempt = 0;
        for (;;) {
          this.attempt += 1;
          let digest = chunk.sha256;
          if (!digest) {
            try {
              digest = await this.hash(chunk.blob);
              chunk.sha256 = digest;
            } catch (error) {
              const failure = engineFailure("hash", error);
              this.failure = failure;
              this.onFailure?.(failure);
              return;
            }
          }
          try {
            const ack = await this.send(chunk, digest);
            this.queue.shift();
            this.attempt = 0;
            this.onAck?.(chunk, ack);
            this.onChange();
            break;
          } catch (error) {
            if (!this.retryable(error) || this.attempt >= this.maxAttempts) {
              const failure = engineFailure("upload", error);
              this.failure = failure;
              this.onFailure?.(failure);
              return;
            }
            const delay = Math.min(this.backoffBaseMs * 2 ** (this.attempt - 1), this.backoffMaxMs);
            this.onChange();
            await this.sleep(delay);
          }
        }
      }
    } finally {
      this.running = false;
      this.attempt = 0;
      const waiters = this.idleWaiters.splice(0);
      for (const resolve of waiters) resolve();
      this.onChange();
    }
  }
}
