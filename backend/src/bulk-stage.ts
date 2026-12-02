// Private local bulk staging core. Upload transport is supplied by the caller;
// this module never signs, funds, sends a transaction or chooses an RPC host.
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  stat,
} from "node:fs/promises";
import path from "node:path";
import {
  buildManifest,
  sha256,
  validateItemIndices,
  type ManifestItem,
} from "./manifest.ts";

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_TEMPLATE_BYTES = 16 * 1024;
const ID = /^[A-Za-z0-9_-]{43,64}$/;
const MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export type BulkItem = {
  index: number;
  name: string;
  file: string;
  mime: string;
  template: Record<string, unknown>;
};
export type BulkPrepare = (
  bytes: Buffer,
  mime: string,
  anchor: string,
) => Promise<{ id: string; send: () => Promise<string> }>;
export type StoredRead = (id: string) => Promise<Buffer>;

async function readImageBytes(file: string) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of createReadStream(file)) {
    size += chunk.length;
    if (size > MAX_IMAGE_BYTES) throw Error("image exceeds 8 MiB");
    chunks.push(Buffer.from(chunk));
  }
  if (!size) throw Error("image is empty");
  return Buffer.concat(chunks, size);
}

async function fileDigest(file: string, mime: string) {
  const bytes = await readImageBytes(file);
  const header = bytes.subarray(0, 12);
  const valid =
    (mime === "image/png" &&
      header.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) ||
    (mime === "image/jpeg" &&
      header.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) ||
    (mime === "image/webp" &&
      header.toString("ascii", 0, 4) === "RIFF" &&
      header.toString("ascii", 8, 12) === "WEBP") ||
    (mime === "image/gif" &&
      ["GIF87a", "GIF89a"].includes(header.toString("ascii", 0, 6)));
  if (!valid) throw Error("image bytes do not match declared MIME");
  return { sha256: sha256(bytes), size: bytes.length };
}

async function sourceFile(sourceRoot: string, file: string) {
  if (
    !file ||
    path.isAbsolute(file) ||
    file.split(/[\\/]/).some((part) => part === ".." || part === ".")
  )
    throw Error("invalid relative image path");
  const actual = await realpath(path.join(sourceRoot, file));
  const relative = path.relative(sourceRoot, actual);
  if (
    relative === ".." ||
    relative.startsWith(".." + path.sep) ||
    path.isAbsolute(relative) ||
    !(await stat(actual)).isFile()
  )
    throw Error("image escaped source folder");
  return actual;
}

async function atomicJson(file: string, value: unknown) {
  const temp = file + "." + randomBytes(8).toString("hex") + ".tmp";
  const handle = await open(temp, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(value));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, file);
  await syncDirectory(path.dirname(file));
}

async function syncDirectory(dir: string) {
  const handle = await open(dir, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function existingJson(file: string) {
  try {
    return JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function stageBulkCollection(args: {
  spec: { slug: string; name: string };
  items: BulkItem[];
  sourceDir: string;
  checkpointDir: string;
  storageIdentity: string;
  prepare: BulkPrepare;
  readStored: StoredRead;
}) {
  validateItemIndices(args.items);
  if (!args.items.length) throw Error("bulk stage needs numbered items");
  if (!args.storageIdentity || Buffer.byteLength(args.storageIdentity) > 256)
    throw Error("storage identity is required");
  if (
    !/^[a-z0-9-]{3,32}$/.test(args.spec.slug) ||
    !args.spec.name ||
    Buffer.byteLength(args.spec.name) > 80
  )
    throw Error("invalid collection identity");
  const items = [...args.items].sort((a, b) => a.index - b.index);
  const sourceRoot = await realpath(args.sourceDir);
  const checked: { item: BulkItem; file: string; image: Awaited<ReturnType<typeof fileDigest>>; meta: string }[] = [];
  for (const item of items) {
    if (
      !MIME.has(item.mime) ||
      Buffer.byteLength(item.name) > 80 ||
      !item.name ||
      !item.template ||
      typeof item.template !== "object" ||
      Array.isArray(item.template)
    )
      throw Error("invalid item name, MIME or template at " + item.index);
    const templateJson = JSON.stringify(item.template);
    if (!templateJson || Buffer.byteLength(templateJson) > MAX_TEMPLATE_BYTES)
      throw Error("metadata template exceeds 16 KiB at item " + item.index);
    const file = await sourceFile(sourceRoot, item.file),
      image = await fileDigest(file, item.mime),
      meta = sha256(templateJson);
    checked.push({ item, file, image, meta });
  }
  const plan = sha256(
    JSON.stringify({
      spec: args.spec,
      storageIdentity: args.storageIdentity,
      items: checked.map(({ item, image, meta }) => ({
        index: item.index,
        name: item.name,
        file: item.file,
        mime: item.mime,
        image_sha256: image.sha256,
        meta_sha256: meta,
      })),
    }),
  );
  const dir = path.resolve(args.checkpointDir),
    contextFile = path.join(dir, "context.json"),
    itemsDir = path.join(dir, "items");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await syncDirectory(path.dirname(dir));
  if ((await stat(dir)).mode & 0o077)
    throw Error("checkpoint directory must be private (0700)");
  const context = await existingJson(contextFile);
  if (context) {
    if (context.plan !== plan || context.count !== items.length)
      throw Error("checkpoint belongs to a different collection plan");
  } else {
    if ((await readdir(dir)).length)
      throw Error("checkpoint directory is not empty");
    await atomicJson(contextFile, { version: 1, plan, count: items.length });
  }
  await mkdir(itemsDir, { recursive: true, mode: 0o700 });
  await syncDirectory(dir);
  const records: ManifestItem[] = [];
  async function uploadItem({ item, file, image, meta }: (typeof checked)[number]) {
    const checkpoint = path.join(itemsDir, item.index + ".json");
    let saved = await existingJson(checkpoint);
    if (saved) {
      if (
        saved.plan !== plan ||
        saved.image_sha256 !== image.sha256 ||
        saved.meta_sha256 !== meta ||
        saved.name !== item.name ||
        saved.mime !== item.mime
      )
        throw Error("source changed after upload at item " + item.index);
      if (saved.state === "attempting") {
        if (typeof saved.id !== "string" || !ID.test(saved.id))
          throw Error("invalid prepared ID at item " + item.index);
        let stored: Buffer;
        try {
          stored = await args.readStored(saved.id);
        } catch {
          throw Error(
            "uncertain upload at item " +
              item.index +
              " with prepared ID " +
              saved.id +
              "; wait for gateway readback before retrying",
          );
        }
        if (stored.length > MAX_IMAGE_BYTES || sha256(stored) !== image.sha256)
          throw Error(
            "prepared ID has different stored bytes at item " + item.index,
          );
        saved = { ...saved, state: "confirmed", verified: true };
        await atomicJson(checkpoint, saved);
      }
      if (
        saved.state !== "confirmed" ||
        typeof saved.id !== "string" ||
        !ID.test(saved.id)
      )
        throw Error("invalid checkpoint at item " + item.index);
    } else {
      const bytes = await readImageBytes(file);
      if (sha256(bytes) !== image.sha256)
        throw Error("source changed during staging at item " + item.index);
      const anchor = createHash("sha256")
        .update("iq-nft-bulk/v1:" + plan + ":" + item.index)
        .digest("base64")
        .slice(0, 32);
      const prepared = await args.prepare(bytes, item.mime, anchor);
      if (!ID.test(prepared?.id) || typeof prepared.send !== "function")
        throw Error(
          "uploader did not prepare a valid ID at item " + item.index,
        );
      await atomicJson(checkpoint, {
        state: "attempting",
        plan,
        image_sha256: image.sha256,
        meta_sha256: meta,
        name: item.name,
        mime: item.mime,
        id: prepared.id,
        anchor,
      });
      const id = await prepared.send();
      if (id !== prepared.id)
        throw Error(
          "uploaded ID differed from prepared ID at item " + item.index,
        );
      saved = {
        state: "confirmed",
        plan,
        image_sha256: image.sha256,
        meta_sha256: meta,
        name: item.name,
        mime: item.mime,
        id: prepared.id,
      };
      await atomicJson(checkpoint, saved);
    }
    records[item.index - 1] = {
      index: item.index,
      name: item.name,
      image_sha256: image.sha256,
      image_mime: item.mime,
      meta_sha256: meta,
      arweave_id: saved.id as string,
    };
  }
  // Bound memory and storage traffic. Drain a batch before reporting an error
  // so all accepted sends have finished writing their recovery checkpoints.
  for (let start = 0; start < checked.length; start += 4) {
    const results = await Promise.allSettled(
      checked.slice(start, start + 4).map(uploadItem),
    );
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }
  for (let start = 0; start < records.length; start += 16)
    await Promise.all(
      records.slice(start, start + 16).map(async (record) => {
        const checkpoint = path.join(itemsDir, record.index + ".json"),
          saved = await existingJson(checkpoint);
        if (saved?.verified === true) return; // immutable storage ID, checked in an earlier run
        const bytes = await args.readStored(record.arweave_id);
        if (
          bytes.length > MAX_IMAGE_BYTES ||
          sha256(bytes) !== record.image_sha256
        )
          throw Error(
            "stored image differs from local source at item " + record.index,
          );
        await atomicJson(checkpoint, { ...saved, verified: true });
      }),
    );
  const seedFile = path.join(dir, "shuffle-seed.json"),
    prior = await existingJson(seedFile);
  if (prior && (await stat(seedFile)).mode & 0o077)
    throw Error("shuffle seed file must be private (0600)");
  if (
    prior &&
    (!/^[0-9a-f]{64}$/.test(String(prior.seed)) || prior.plan !== plan)
  )
    throw Error("invalid saved shuffle seed");
  const seed = prior ? Buffer.from(String(prior.seed), "hex") : randomBytes(32);
  if (!prior) await atomicJson(seedFile, { plan, seed: seed.toString("hex") });
  const manifest = buildManifest(args.spec, records, seed);
  await atomicJson(path.join(dir, "manifest.json"), {
    plan,
    manifestHash: manifest.manifestHash,
    manifestJson: manifest.manifestJson,
  });
  return { manifest, records };
}
