import { describe, expect, it } from "bun:test";
import { sha256Hex } from "./hash";

describe("sha256Hex", () => {
  it("matches the known SHA-256 of 'abc'", async () => {
    const digest = await sha256Hex(new Blob([Uint8Array.from([0x61, 0x62, 0x63])]));
    expect(digest).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("accepts ArrayBuffer and Uint8Array input", async () => {
    const bytes = Uint8Array.from([0x61, 0x62, 0x63]);
    expect(await sha256Hex(bytes)).toBe(await sha256Hex(bytes.buffer as ArrayBuffer));
  });
});
