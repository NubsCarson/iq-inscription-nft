import { open, readdir } from "node:fs/promises";
import path from "node:path";
import type { BulkItem } from "./bulk-stage.ts";

// Keep file discovery separate from upload/signing; bulk staging validates bytes.
export async function readCollectionFiles(
  dir: string,
  collectionName: string,
): Promise<BulkItem[]> {
  const mime: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
  };
  const files = await readdir(dir);
  const images = files.filter(
    (file) => /^\d+\./.test(file) && mime[path.extname(file).toLowerCase()],
  );
  const numbered = images
    .map((file) => ({ file, number: Number(file.split(".")[0]) }))
    .sort((a, b) => a.number - b.number);
  if (!numbered.length) throw Error("no numbered images in the folder");
  const base = numbered[0].number;
  if (base !== 0 && base !== 1) throw Error("images must start at 0 or 1");
  const result: BulkItem[] = [];
  for (const [i, entry] of numbered.entries()) {
    if (entry.number !== base + i)
      throw Error("duplicate or missing image number " + (base + i));
    let raw: unknown = {};
    try {
      const file = path.join(dir, entry.number + ".json");
      const handle = await open(file, "r");
      try {
        if ((await handle.stat()).size > 16 * 1024)
          throw Error("metadata template exceeds 16 KiB");
        raw = JSON.parse(await handle.readFile("utf8"));
      } finally {
        await handle.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      throw Error("metadata must be an object");
    const {
      image: _image,
      animation_url: _animation,
      properties: _properties,
      external_url: _external,
      ...rest
    } = raw as Record<string, unknown>;
    const index = i + 1;
    const name =
      typeof rest.name === "string" && rest.name
        ? rest.name
        : `${collectionName} #${index}`;
    if (Buffer.byteLength(name) > 80)
      throw Error("name over 80 bytes at " + entry.file);
    result.push({
      index,
      name,
      file: entry.file,
      mime: mime[path.extname(entry.file).toLowerCase()],
      template: { ...rest, name },
    });
  }
  return result;
}
