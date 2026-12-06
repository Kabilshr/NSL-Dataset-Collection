import { describe, expect, it } from "bun:test";
import { BoundedChunkQueue } from "./queue";
import type { QueuedChunk } from "./types";

function chunk(seq: number, bytes: number): QueuedChunk {
  return {
    seq,
    bytes,
    blob: new Blob([new Uint8Array(bytes)]),
    mediaMs: seq * 1000,
    wallMs: 1_700_000_000_000 + seq * 1000,
  };
}

describe("BoundedChunkQueue", () => {
  it("rejects pushes past the chunk limit instead of growing", () => {
    const queue = new BoundedChunkQueue(2, 1024);
    expect(queue.tryPush(chunk(1, 10))).toBe(true);
    expect(queue.tryPush(chunk(2, 10))).toBe(true);
    expect(queue.tryPush(chunk(3, 10))).toBe(false);
    expect(queue.depth).toBe(2);
    expect(queue.full).toBe(true);
    expect(queue.peek()?.seq).toBe(1);
  });

  it("rejects pushes past the byte limit and tracks released bytes", () => {
    const queue = new BoundedChunkQueue(10, 6);
    expect(queue.tryPush(chunk(1, 4))).toBe(true);
    expect(queue.tryPush(chunk(2, 4))).toBe(false);
    expect(queue.byteLength).toBe(4);
    expect(queue.shift()?.seq).toBe(1);
    expect(queue.byteLength).toBe(0);
    expect(queue.tryPush(chunk(2, 4))).toBe(true);
    expect(queue.byteLength).toBe(4);
  });

  it("keeps FIFO order and releases acknowledged chunks", () => {
    const queue = new BoundedChunkQueue(8, 1024);
    for (let seq = 1; seq <= 5; seq += 1) expect(queue.tryPush(chunk(seq, 3))).toBe(true);
    expect(queue.byteLength).toBe(15);
    expect(queue.shift()?.seq).toBe(1);
    expect(queue.shift()?.seq).toBe(2);
    expect(queue.peek()?.seq).toBe(3);
    expect(queue.byteLength).toBe(9);
    queue.clear();
    expect(queue.isEmpty).toBe(true);
    expect(queue.byteLength).toBe(0);
  });

  it("validates bounds", () => {
    expect(() => new BoundedChunkQueue(0, 10)).toThrow();
    expect(() => new BoundedChunkQueue(1, 0)).toThrow();
  });
});
