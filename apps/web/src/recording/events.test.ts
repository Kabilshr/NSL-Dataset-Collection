import type { EventInput } from "@nsl/contracts";
import { describe, expect, it } from "bun:test";
import { EventSender } from "./events";

function event(seq: number): EventInput {
  return { seq, clientEventId: `e-${seq}`, type: "marker", wallMs: seq, mediaMs: seq };
}

describe("EventSender", () => {
  it("retries the head event with backoff and keeps relative order", async () => {
    const sent: number[] = [];
    const delays: number[] = [];
    let firstAttempts = 0;
    const sender = new EventSender({
      sleep: async (ms) => {
        delays.push(ms);
      },
      send: async (item) => {
        sent.push(item.seq);
        if (item.seq === 1 && firstAttempts < 1) {
          firstAttempts += 1;
          throw new TypeError("offline");
        }
        return {};
      },
    });

    sender.enqueue(event(1));
    sender.enqueue(event(2));
    await sender.flush();

    expect(sent).toEqual([1, 1, 2]);
    expect(delays).toEqual([200]);
    expect(sender.size).toBe(0);
    expect(sender.sent).toBe(2);
  });

  it("stops on a permanent event failure instead of skipping ahead", async () => {
    const sender = new EventSender({
      sleep: async () => {},
      maxAttempts: 3,
      send: async () => {
        throw Object.assign(new Error("labels are closed"), { retryable: false });
      },
    });

    sender.enqueue(event(1));
    sender.enqueue(event(2));
    await expect(sender.flush()).rejects.toBeDefined();
    expect(sender.currentFailure?.code).toBe("event");
    expect(sender.size).toBe(2);
  });

  it("reports an explicit overflow when the bounded event queue is full", () => {
    const sender = new EventSender({ maxQueued: 1, send: async () => ({}) });
    expect(sender.full).toBe(false);
    expect(sender.enqueue(event(1))).toBe(true);
    expect(sender.full).toBe(true);
    expect(sender.enqueue(event(2))).toBe(false);
    expect(sender.currentFailure?.code).toBe("event");
    expect(sender.capacity).toBe(1);
  });
});
