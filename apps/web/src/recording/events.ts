import type { EventInput } from "@nsl/contracts";
import { engineFailure, isRetryableTransportError } from "./errors";
import type { EngineError } from "./types";

export interface EventSenderOptions {
  send: (event: EventInput) => Promise<unknown>;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
  maxQueued?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  retryable?: (error: unknown) => boolean;
  onChange?: () => void;
  onFailure?: (error: EngineError) => void;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Ordered, bounded timeline-event sender. Events are independent of media
 * chunks on the wire but must keep their own relative order.
 */
export class EventSender {
  private readonly send: (event: EventInput) => Promise<unknown>;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxAttempts: number;
  private readonly maxQueued: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly retryable: (error: unknown) => boolean;
  private readonly onChange: () => void;
  private readonly onFailure: ((error: EngineError) => void) | undefined;

  private readonly items: EventInput[] = [];
  private running = false;
  private failure: EngineError | null = null;
  private sentCount = 0;
  private readonly idleWaiters: Array<() => void> = [];

  constructor(options: EventSenderOptions) {
    this.send = options.send;
    this.sleep = options.sleep ?? defaultSleep;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 5);
    this.maxQueued = Math.max(1, options.maxQueued ?? 64);
    this.backoffBaseMs = Math.max(1, options.backoffBaseMs ?? 200);
    this.backoffMaxMs = Math.max(this.backoffBaseMs, options.backoffMaxMs ?? 5_000);
    this.retryable = options.retryable ?? isRetryableTransportError;
    this.onChange = options.onChange ?? (() => {});
    this.onFailure = options.onFailure;
  }

  get size(): number {
    return this.items.length;
  }

  get capacity(): number {
    return this.maxQueued;
  }

  get full(): boolean {
    return this.items.length >= this.maxQueued;
  }

  get sent(): number {
    return this.sentCount;
  }

  get currentFailure(): EngineError | null {
    return this.failure;
  }

  /** Returns false when the bounded queue is full; the caller must fail visibly. */
  enqueue(event: EventInput): boolean {
    if (this.full) {
      const failure = engineFailure("event", `Event queue overflow (${this.maxQueued} events).`);
      this.failure = failure;
      this.onFailure?.(failure);
      this.onChange();
      return false;
    }
    this.items.push(event);
    this.kick();
    return true;
  }

  kick(): void {
    if (this.running || this.failure || this.items.length === 0) return;
    void this.run();
  }

  async flush(): Promise<void> {
    this.kick();
    if (this.running) {
      await new Promise<void>((resolve) => {
        this.idleWaiters.push(resolve);
      });
    }
    if (this.failure) throw this.failure;
  }

  reset(): void {
    this.failure = null;
  }

  private async run(): Promise<void> {
    this.running = true;
    this.onChange();
    try {
      for (;;) {
        const event = this.items[0];
        if (!event) return;
        let attempts = 0;
        for (;;) {
          attempts += 1;
          try {
            await this.send(event);
            this.items.shift();
            this.sentCount += 1;
            this.onChange();
            break;
          } catch (error) {
            if (!this.retryable(error) || attempts >= this.maxAttempts) {
              const failure = engineFailure("event", error);
              this.failure = failure;
              this.onFailure?.(failure);
              return;
            }
            const delay = Math.min(this.backoffBaseMs * 2 ** (attempts - 1), this.backoffMaxMs);
            this.onChange();
            await this.sleep(delay);
          }
        }
      }
    } finally {
      this.running = false;
      const waiters = this.idleWaiters.splice(0);
      for (const resolve of waiters) resolve();
      this.onChange();
    }
  }
}
