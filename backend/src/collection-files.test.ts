import { afterAll, expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readCollectionFiles } from "./collection-files.ts";
const root = await mkdtemp(path.join(tmpdir(), "iq-collection-files-"));
afterAll(() => rm(root, { recursive: true, force: true }));

test("file inventory normalizes zero-based editions without reading image bytes", async () => {
  const dir = path.join(root, "zero");
  await mkdir(dir);
  await writeFile(path.join(dir, "0.webp"), "not read by inventory");
  await writeFile(path.join(dir, "1.png"), "not read by inventory");
  await writeFile(
    path.join(dir, "0.json"),
    JSON.stringify({
      name: "Custom",
      image: "ignored",
      animation_url: "ignored",
      properties: {},
      external_url: "ignored",
      attributes: [{ trait_type: "Hair", value: "Black" }],
    }),
  );
  const items = await readCollectionFiles(dir, "Test");
  expect(items.map((item) => [item.index, item.file, item.name])).toEqual([
    [1, "0.webp", "Custom"],
    [2, "1.png", "Test #2"],
  ]);
  expect(items[0].template).toEqual({
    name: "Custom",
    attributes: [{ trait_type: "Hair", value: "Black" }],
  });
  expect(items.every((item) => !("bytes" in item))).toBe(true);
});

test("ambiguous image numbers and missing editions reject before upload", async () => {
  for (const [name, files] of [
    ["duplicate", ["1.png", "1.webp"]],
    ["gap", ["1.png", "3.png"]],
    ["start", ["2.png"]],
  ] as const) {
    const dir = path.join(root, name);
    await mkdir(dir);
    for (const file of files) await writeFile(path.join(dir, file), "fixture");
    await expect(readCollectionFiles(dir, "Test")).rejects.toThrow();
  }
});

test("oversized and non-object metadata reject before upload", async () => {
  for (const [name, content] of [
    ["oversized", JSON.stringify({ name: "x".repeat(17000) })],
    ["array", "[]"],
    ["null", "null"],
  ]) {
    const dir = path.join(root, name);
    await mkdir(dir);
    await writeFile(path.join(dir, "1.png"), "fixture");
    await writeFile(path.join(dir, "1.json"), content);
    await expect(readCollectionFiles(dir, "Test")).rejects.toThrow();
  }
});
