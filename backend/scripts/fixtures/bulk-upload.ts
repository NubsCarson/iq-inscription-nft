// Child-process CLI fixture: synthetic storage and no network access.
import { mock } from "bun:test";
import { createHash } from "node:crypto";
import { readFile, writeFile, appendFile } from "node:fs/promises";
import path from "node:path";
const storage = process.env.QA_STORAGE!;
globalThis.fetch = Object.assign(async () => {
  throw Error("NETWORK DISABLED IN CLI TEST");
}, { preconnect: () => { throw Error("NETWORK DISABLED IN CLI TEST"); } });
mock.module(path.resolve(import.meta.dir, "../../src/arweave.ts"), () => ({
  prepareArweaveUpload: async (bytes: Buffer) => {
    const id = createHash("sha256").update(bytes).digest("base64url");
    return {
      id,
      send: async () => {
        await writeFile(path.join(storage, id), bytes);
        await appendFile(path.join(storage, "sends"), "send\n");
        return id;
      },
    };
  },
  readArweaveImage: (id: string) => readFile(path.join(storage, id)),
  uploadToArweave: async () => {
    throw Error("legacy upload must not run");
  },
}));
