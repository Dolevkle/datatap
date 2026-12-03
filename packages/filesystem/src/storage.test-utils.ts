import { describe, expect, it } from "vite-plus/test";

import { PART_SIZE } from "./s3.ts";
import type { Storage } from "./storage.ts";

const bytes = (value: string) => new TextEncoder().encode(value);

const textOf = (stored: { readonly body: Uint8Array } | undefined) =>
  stored === undefined ? undefined : new TextDecoder().decode(stored.body);

const conflict = { _tag: "StateConflict", kind: "transient" };

export const describeStorage = (name: string, makeStorage: () => Promise<Storage>) => {
  describe(`${name} storage`, () => {
    it("reads nothing for a key that was never written", async () => {
      const storage = await makeStorage();

      expect(await storage.read("missing.json")).toBeUndefined();
    });

    it("creates an object only when none exists", async () => {
      const storage = await makeStorage();

      await storage.write("state.json", bytes("first"), { ifVersion: null });

      await expect(
        storage.write("state.json", bytes("second"), { ifVersion: null }),
      ).rejects.toMatchObject(conflict);
      expect(textOf(await storage.read("state.json"))).toBe("first");
    });

    it("replaces an object only at the version it read", async () => {
      const storage = await makeStorage();
      await storage.write("state.json", bytes("first"), { ifVersion: null });
      const first = await storage.read("state.json");
      await storage.write("state.json", bytes("second"), { ifVersion: first?.version ?? null });

      await expect(
        storage.write("state.json", bytes("third"), { ifVersion: first?.version ?? null }),
      ).rejects.toMatchObject(conflict);
      expect(textOf(await storage.read("state.json"))).toBe("second");
    });

    it("rejects a write at a version of an object that no longer exists", async () => {
      const storage = await makeStorage();
      await storage.write("state.json", bytes("first"), { ifVersion: null });
      const first = await storage.read("state.json");
      await storage.delete("state.json");

      await expect(
        storage.write("state.json", bytes("second"), { ifVersion: first?.version ?? null }),
      ).rejects.toMatchObject(conflict);
    });

    it("lets exactly one of many writers at the same version win", async () => {
      const storage = await makeStorage();
      await storage.write("state.json", bytes("base"), { ifVersion: null });
      const base = await storage.read("state.json");
      const writers = Array.from({ length: 8 }, (_, index) =>
        storage.write("state.json", bytes(`writer ${index}`), { ifVersion: base?.version ?? null }),
      );

      const outcomes = await Promise.allSettled(writers);
      const winners = outcomes.flatMap((outcome, index) =>
        outcome.status === "fulfilled" ? [index] : [],
      );

      expect(winners).toHaveLength(1);
      expect(textOf(await storage.read("state.json"))).toBe(`writer ${winners[0]}`);
    });

    it("keeps an upload invisible until it completes", async () => {
      const storage = await makeStorage();
      const upload = await storage.upload("table/file.jsonl");
      await upload.part(bytes("a\n"));
      await upload.part(bytes("b\n"));

      expect(await storage.read("table/file.jsonl")).toBeUndefined();
      await upload.complete();
      expect(textOf(await storage.read("table/file.jsonl"))).toBe("a\nb\n");
    });

    it("leaves nothing behind when an upload is aborted", async () => {
      const storage = await makeStorage();
      const upload = await storage.upload("table/file.jsonl");
      await upload.part(bytes("a\n"));

      await upload.abort();

      expect(await storage.read("table/file.jsonl")).toBeUndefined();
    });

    it("joins uploads larger than one part in order", async () => {
      const storage = await makeStorage();
      const upload = await storage.upload("table/large.bin");
      const chunks = [PART_SIZE - 1, 2, PART_SIZE, 3].map((size, index) =>
        new Uint8Array(size).fill(index + 1),
      );

      for (const chunk of chunks) {
        await upload.part(chunk);
      }
      await upload.complete();

      const stored = await storage.read("table/large.bin");
      const expected = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
      chunks.reduce((offset, chunk) => {
        expected.set(chunk, offset);
        return offset + chunk.length;
      }, 0);
      expect(stored?.body.length).toBe(expected.length);
      expect(Buffer.compare(stored?.body ?? new Uint8Array(), expected)).toBe(0);
    });

    it("deletes an object, and deleting a missing key succeeds", async () => {
      const storage = await makeStorage();
      await storage.write("state.json", bytes("first"), { ifVersion: null });

      await storage.delete("state.json");
      await storage.delete("state.json");

      expect(await storage.read("state.json")).toBeUndefined();
    });
  });
};
