import type { QueuedChunk } from "./types";

export const DEFAULT_MAX_QUEUE_CHUNKS = 8;
export const DEFAULT_MAX_QUEUE_BYTES = 16 * 1024 * 1024;

/**
 * Bounded FIFO of recorded chunks. Never grows past the byte or chunk limit,
 * and acknowledged chunks are shifted out so their blobs can be released.
 */
export class BoundedChunkQueue {
  readonly maxChunks: number;
  readonly maxBytes: number;
  private readonly items: QueuedChunk[] = [];
  private bytes = 0;

  constructor(maxChunks = DEFAULT_MAX_QUEUE_CHUNKS, maxBytes = DEFAULT_MAX_QUEUE_BYTES) {
    if (!Number.isFinite(maxChunks) || maxChunks < 1) throw new Error("maxChunks must be >= 1");
    if (!Number.isFinite(maxBytes) || maxBytes < 1) throw new Error("maxBytes must be >= 1");
    this.maxChunks = Math.floor(maxChunks);
    this.maxBytes = Math.floor(maxBytes);
  }

  get depth(): number {
    return this.items.length;
  }

  get byteLength(): number {
    return this.bytes;
  }

  get isEmpty(): boolean {
    return this.items.length === 0;
  }

  get full(): boolean {
    return this.items.length >= this.maxChunks;
  }

  /** Returns false (without throwing) when either bound would be exceeded. */
  tryPush(chunk: QueuedChunk): boolean {
    if (this.items.length >= this.maxChunks) return false;
    if (this.bytes + chunk.bytes > this.maxBytes) return false;
    this.items.push(chunk);
    this.bytes += chunk.bytes;
    return true;
  }

  peek(): QueuedChunk | undefined {
    return this.items[0];
  }

  shift(): QueuedChunk | undefined {
    const chunk = this.items.shift();
    if (chunk) this.bytes -= chunk.bytes;
    return chunk;
  }

  clear(): void {
    this.items.length = 0;
    this.bytes = 0;
  }
}
