import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { stageBulkCollection, type BulkItem } from "./bulk-stage.ts";

const root = await mkdtemp(path.join(tmpdir(), "iq-bulk-stage-test-"));
afterAll(() => rm(root, { recursive: true, force: true }));
const spec = { slug: "nubbies-test", name: "Nubbies Test" };
const id = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex").slice(0, 43);
const webp = (label: string) =>
  Buffer.concat([Buffer.from("RIFF0000WEBPVP8 "), Buffer.from(label)]);

test("prepared ID recovers an accepted upload without sending it again", async () => {
  const source = path.join(root, "resume-images"),
    checkpoint = path.join(root, "resume-checkpoint");
  await mkdir(source);
  const items: BulkItem[] = Array.from({ length: 3 }, (_, n) => ({
    index: n + 1,
    name: "Nubby #" + (n + 1),
    file: n + 1 + ".webp",
    mime: "image/webp",
    template: { name: "Nubby #" + (n + 1) },
  }));
  for (const item of items)
    await writeFile(path.join(source, item.file), webp("image-" + item.index));
  const store = new Map<string, Buffer>(),
    calls: number[] = [];
  let reads = 0;
  const prepare = async (bytes: Buffer) => {
    const key = id(bytes);
    return {
      id: key,
      send: async () => {
        const index = calls.length + 1;
        calls.push(index);
        store.set(key, bytes);
        if (index === 2) throw Error("simulated lost upload response");
        return key;
      },
    };
  };
  const readStored = async (key: string) => {
    reads++;
    const bytes = store.get(key);
    if (!bytes) throw Error("not in fake store");
    return bytes;
  };
  await expect(
    stageBulkCollection({
      spec,
      items,
      sourceDir: source,
      checkpointDir: checkpoint,
      storageIdentity: "fake:local:v1",
      prepare,
      readStored,
    }),
  ).rejects.toThrow("lost upload response");
  expect(calls).toEqual([1, 2, 3]);
  const first = await stageBulkCollection({
    spec,
    items,
    sourceDir: source,
    checkpointDir: checkpoint,
    storageIdentity: "fake:local:v1",
    prepare,
    readStored,
  });
  expect(calls).toEqual([1, 2, 3]);
  expect(first.records).toHaveLength(3);
  expect(first.manifest.manifestItems.map((item) => item.index)).toEqual([
    1, 2, 3,
  ]);
  const firstReads = reads;
  const second = await stageBulkCollection({
    spec,
    items,
    sourceDir: source,
    checkpointDir: checkpoint,
    storageIdentity: "fake:local:v1",
    prepare,
    readStored,
  });
  expect(calls).toEqual([1, 2, 3]);
  expect(second.manifest.manifestHash).toBe(first.manifest.manifestHash);
  expect(reads).toBe(firstReads);
  await expect(
    stageBulkCollection({
      spec,
      items,
      sourceDir: source,
      checkpointDir: checkpoint,
      storageIdentity: "mainnet:other-wallet",
      prepare,
      readStored,
    }),
  ).rejects.toThrow("different collection plan");
  expect(calls).toEqual([1, 2, 3]);
  expect(
    (await stat(path.join(checkpoint, "shuffle-seed.json"))).mode & 0o077,
  ).toBe(0);
  await writeFile(path.join(source, "3.webp"), webp("changed-image"));
  await expect(
    stageBulkCollection({
      spec,
      items,
      sourceDir: source,
      checkpointDir: checkpoint,
      storageIdentity: "fake:local:v1",
      prepare,
      readStored,
    }),
  ).rejects.toThrow("different collection plan");
  expect(calls).toEqual([1, 2, 3]);
});

test("a source file enlarged after preflight is bounded before it can be prepared", async () => {
  const source = path.join(root, "swap-images"),
    checkpoint = path.join(root, "swap-checkpoint");
  await mkdir(source);
  for (const n of [1, 2, 3, 4, 5])
    await writeFile(path.join(source, n + ".webp"), webp("image-" + n));
  const items: BulkItem[] = [1, 2, 3, 4, 5].map((index) => ({
    index,
    name: "Nubby #" + index,
    file: index + ".webp",
    mime: "image/webp",
    template: {},
  }));
  let sends = 0,
    prepares = 0;
  const prepare = async (bytes: Buffer) => {
    prepares++;
    const key = id(bytes);
    return {
      id: key,
      send: async () => {
        sends++;
        if (sends === 1)
          await writeFile(
            path.join(source, "5.webp"),
            Buffer.alloc(9 * 1024 * 1024),
          );
        return key;
      },
    };
  };
  await expect(
    stageBulkCollection({
      spec,
      items,
      sourceDir: source,
      checkpointDir: checkpoint,
      storageIdentity: "fake:local:v1",
      prepare,
      readStored: async () => webp("first"),
    }),
  ).rejects.toThrow("exceeds 8 MiB");
  expect(prepares).toBe(4);
  expect(sends).toBe(4);
});

test("unreadable prepared ID stops without resending until its exact bytes appear", async () => {
  const source = path.join(root, "pending-images"),
    checkpoint = path.join(root, "pending-checkpoint"),
    bytes = webp("pending");
  await mkdir(source);
  await writeFile(path.join(source, "1.webp"), bytes);
  const items: BulkItem[] = [
    {
      index: 1,
      name: "Nubby #1",
      file: "1.webp",
      mime: "image/webp",
      template: {},
    },
  ];
  const key = id(bytes);
  let sends = 0,
    stored: Buffer | null = null;
  const prepare = async () => ({
    id: key,
    send: async () => {
      sends++;
      throw Error("response lost");
    },
  });
  const readStored = async () => {
    if (!stored) throw Error("not visible yet");
    return stored;
  };
  await expect(
    stageBulkCollection({
      spec,
      items,
      sourceDir: source,
      checkpointDir: checkpoint,
      storageIdentity: "fake:local:v1",
      prepare,
      readStored,
    }),
  ).rejects.toThrow("response lost");
  await expect(
    stageBulkCollection({
      spec,
      items,
      sourceDir: source,
      checkpointDir: checkpoint,
      storageIdentity: "fake:local:v1",
      prepare,
      readStored,
    }),
  ).rejects.toThrow("with prepared ID " + key);
  expect(sends).toBe(1);
  stored = webp("wrong");
  await expect(
    stageBulkCollection({
      spec,
      items,
      sourceDir: source,
      checkpointDir: checkpoint,
      storageIdentity: "fake:local:v1",
      prepare,
      readStored,
    }),
  ).rejects.toThrow("different stored bytes");
  expect(sends).toBe(1);
  stored = bytes;
  const result = await stageBulkCollection({
    spec,
    items,
    sourceDir: source,
    checkpointDir: checkpoint,
    storageIdentity: "fake:local:v1",
    prepare,
    readStored,
  });
  expect(result.records[0].arweave_id).toBe(key);
  expect(sends).toBe(1);
});

test("bad last input is rejected before the first paid upload", async () => {
  const source = path.join(root, "invalid-images"),
    checkpoint = path.join(root, "invalid-checkpoint");
  await mkdir(source);
  await writeFile(path.join(source, "1.webp"), webp("okay"));
  await writeFile(path.join(source, "2.webp"), Buffer.alloc(0));
  const items: BulkItem[] = [1, 2].map((index) => ({
    index,
    name: "Nubby #" + index,
    file: index + ".webp",
    mime: "image/webp",
    template: { name: "Nubby #" + index },
  }));
  let uploads = 0;
  await expect(
    stageBulkCollection({
      spec,
      items,
      sourceDir: source,
      checkpointDir: checkpoint,
      storageIdentity: "fake:local:v1",
      prepare: async () => {
        uploads++;
        return { id: "A".repeat(43), send: async () => "A".repeat(43) };
      },
      readStored: async () => Buffer.alloc(0),
    }),
  ).rejects.toThrow("image is empty");
  expect(uploads).toBe(0);
  await expect(stat(checkpoint)).rejects.toThrow();
});

test("confirmed ID with mismatched stored bytes cannot finalize", async () => {
  const source = path.join(root, "mismatch-images"),
    checkpoint = path.join(root, "mismatch-checkpoint");
  await mkdir(source);
  await writeFile(path.join(source, "1.webp"), webp("image"));
  const items: BulkItem[] = [
    {
      index: 1,
      name: "Nubby #1",
      file: "1.webp",
      mime: "image/webp",
      template: { name: "Nubby #1" },
    },
  ];
  let uploads = 0;
  const prepare = async () => ({
    id: id(webp("image")),
    send: async () => {
      uploads++;
      return id(webp("image"));
    },
  });
  await expect(
    stageBulkCollection({
      spec,
      items,
      sourceDir: source,
      checkpointDir: checkpoint,
      storageIdentity: "fake:local:v1",
      prepare,
      readStored: async () => Buffer.from("wrong"),
    }),
  ).rejects.toThrow("stored image differs");
  const result = await stageBulkCollection({
    spec,
    items,
    sourceDir: source,
    checkpointDir: checkpoint,
    storageIdentity: "fake:local:v1",
    prepare,
    readStored: async () => webp("image"),
  });
  expect(result.records).toHaveLength(1);
  expect(uploads).toBe(1);
});

test("declared MIME must match image bytes before any upload", async () => {
  const source = path.join(root, "wrong-mime-images"),
    checkpoint = path.join(root, "wrong-mime-checkpoint");
  await mkdir(source);
  await writeFile(path.join(source, "1.webp"), Buffer.from("not an image"));
  let uploads = 0;
  await expect(
    stageBulkCollection({
      spec,
      items: [
        {
          index: 1,
          name: "Nubby #1",
          file: "1.webp",
          mime: "image/webp",
          template: {},
        },
      ],
      sourceDir: source,
      checkpointDir: checkpoint,
      storageIdentity: "fake:local:v1",
      prepare: async () => {
        uploads++;
        return { id: "A".repeat(43), send: async () => "A".repeat(43) };
      },
      readStored: async () => Buffer.alloc(0),
    }),
  ).rejects.toThrow("image bytes do not match declared MIME");
  expect(uploads).toBe(0);
});

test("oversized metadata template is rejected before any paid preparation", async () => {
  const source = path.join(root, "large-template-images"),
    checkpoint = path.join(root, "large-template-checkpoint");
  await mkdir(source);
  await writeFile(path.join(source, "1.webp"), webp("okay"));
  let prepares = 0;
  await expect(
    stageBulkCollection({
      spec,
      items: [
        {
          index: 1,
          name: "Nubby #1",
          file: "1.webp",
          mime: "image/webp",
          template: { description: "x".repeat(17 * 1024) },
        },
      ],
      sourceDir: source,
      checkpointDir: checkpoint,
      storageIdentity: "fake:local:v1",
      prepare: async () => {
        prepares++;
        return { id: "A".repeat(43), send: async () => "A".repeat(43) };
      },
      readStored: async () => webp("okay"),
    }),
  ).rejects.toThrow("template exceeds 16 KiB");
  expect(prepares).toBe(0);
});

test("four uploads are bounded and started sends drain before an error returns", async () => {
  const source = path.join(root, "bounded-images"),
    checkpoint = path.join(root, "bounded-checkpoint");
  await mkdir(source);
  const items: BulkItem[] = Array.from({ length: 8 }, (_, i) => ({
    index: i + 1,
    name: "Bounded #" + (i + 1),
    file: i + 1 + ".webp",
    mime: "image/webp",
    template: {},
  }));
  for (const item of items)
    await writeFile(path.join(source, item.file), webp("bounded-" + item.index));
  let active = 0, peak = 0, started = 0, finished = 0;
  await expect(stageBulkCollection({
    spec, items, sourceDir: source, checkpointDir: checkpoint,
    storageIdentity: "bounded-test",
    prepare: async (bytes) => ({
      id: id(bytes),
      send: async () => {
        const n = ++started;
        active++;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, n === 1 ? 1 : 20));
        active--;
        finished++;
        if (n === 1) throw Error("bounded failure");
        return id(bytes);
      },
    }),
    readStored: async () => { throw Error("must not verify failed batch"); },
  })).rejects.toThrow("bounded failure");
  expect(started).toBe(4);
  expect(finished).toBe(4);
  expect(peak).toBe(4);
  expect(active).toBe(0);
});
