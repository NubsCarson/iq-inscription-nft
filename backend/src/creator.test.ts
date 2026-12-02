import { afterAll, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";

// Real SQLite and creator code, isolated from operator keys and databases.
const dir = mkdtempSync(join(tmpdir(), "nft-creator-test-"));
process.env.DB_PATH = join(dir, "test.sqlite");
process.env.REGISTRAR_KEYPAIR = join(dir, "registrar.json");
process.env.ARWEAVE_KEYPAIR = process.env.REGISTRAR_KEYPAIR;
writeFileSync(process.env.REGISTRAR_KEYPAIR, JSON.stringify(Array.from(Keypair.generate().secretKey)));
const { db } = await import("./db.ts");
const { recordCollection, stageCollection } = await import("./creator.ts");
const { listCollections } = await import("./collections.ts");
afterAll(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

const spec = { slug: "regression", name: "Test", symbol: "TEST", description: "", price: 0, deposit: 0, royaltyBps: 0, sequential: true };
const item = (index: number) => ({ index, name: `Item ${index}`, bytes: Buffer.alloc(0), mime: "image/png", template: {} });
function args(indices: number[]) {
  const items = indices.map(item);
  return {
    spec, items, collectionPubkey: Keypair.generate().publicKey, registry: Keypair.generate().publicKey,
    creatorPubkey: Keypair.generate().publicKey, manifestSig: "manifest", metaSig: "metadata",
    staged: { seed: Buffer.alloc(32), shuffleCommit: "commit", manifestHash: "hash", manifestJson: "", collectionJson: "", itemCount: items.length,
      manifestItems: items.map(it => ({ index: it.index, name: it.name, image_sha256: "image", image_mime: it.mime, meta_sha256: "meta", arweave_id: "arweave" })) },
  };
}

test("failed item insert rolls back all rows and allows the next transaction", () => {
  try {
    expect(() => recordCollection(args([1, 1]))).toThrow();
    expect(db.inTransaction).toBe(false);
    expect(db.query("SELECT * FROM collection").all()).toHaveLength(0);
    expect(db.query("SELECT * FROM item").all()).toHaveLength(0);
    db.run("BEGIN IMMEDIATE"); db.run("COMMIT");
    recordCollection(args([1, 2]));
    expect(db.query("SELECT * FROM collection").all()).toHaveLength(1);
    expect(db.query("SELECT * FROM item").all()).toHaveLength(2);
  } finally {
    if (db.inTransaction) db.run("ROLLBACK");
    db.run("DELETE FROM item"); db.run("DELETE FROM collection");
  }
});

for (const indices of [[1, 1], [0], [-1], [1.5], [2], [1, 3], [NaN], [Infinity]]) {
  test(`reject invalid indices before uploading: ${indices}`, async () => {
    await expect(stageCollection(spec, indices.map(item))).rejects.toThrow(/indices must be unique integers from 1 to/);
  });
}
test("single collection can stage without items", async () => {
  expect((await stageCollection(spec, [])).itemCount).toBe(0);
});

test("stage API rejects duplicate and invalid indices with HTTP 400", async () => {
  const { app } = await import("./server.ts");
  for (const indices of [[1, 1], [0], [-1], [1.5], [2], [1, 3], [null], ["bad"]]) {
    const response = await app.request("/creator/stage", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...spec, creator: Keypair.generate().publicKey.toBase58(), items: indices.map(index => ({ index, name: "Test" })) }),
    });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/indices must be unique integers/);
  }
  const response = await app.request("/creator/stage", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...spec, creator: Keypair.generate().publicKey.toBase58(), single: true, items: [] }),
  });
  expect(response.status).toBe(200);
  expect((await response.json()).itemCount).toBe(0);
});

// A fresh launch is activity too: it must not sink below every collection that
// ever had a mint, or creators cannot find what they just deployed.
test("collections list by latest activity, launch or mint", () => {
  const record = (slug: string, createdAt: number, lastMintAt: number) => {
    recordCollection({ ...args([1]), spec: { ...spec, slug } });
    db.run("UPDATE collection SET created_at = ?2, last_mint_at = ?3 WHERE slug = ?1", [slug, createdAt, lastMintAt]);
  };
  try {
    record("old-minted-recently", 10, 200);
    record("minted-a-while-ago", 50, 80);
    record("just-launched", 100, 0);
    expect(listCollections().map((c) => c.slug)).toEqual(["old-minted-recently", "just-launched", "minted-a-while-ago"]);
  } finally {
    db.run("DELETE FROM item"); db.run("DELETE FROM collection");
  }
});

test("Irys devnet follows only the expected immutable CDN path", async () => {
  const { readArweaveImage } = await import("./arweave.ts");
  const preconnect = globalThis.fetch.preconnect;
  const fetching = spyOn(globalThis, "fetch"),
    id = "A".repeat(43),
    host = "a".repeat(52) + ".devnet-1.datasprite-cdn.com";
  let calls = 0;
  try {
    fetching.mockImplementation(Object.assign(async () => ++calls === 1
      ? new Response(null, { status: 307, headers: { location: `https://${host}/${id}/` } })
      : new Response("fixture"), { preconnect }));
    expect((await readArweaveImage(id)).toString()).toBe("fixture");
    expect(calls).toBe(2);
    for (const location of [
      `http://${host}/${id}/`,
      `https://evil.invalid/${id}/`,
      `https://${host}/wrong/`,
      `https://${host}/${id}/?url=evil`,
    ]) {
      calls = 0;
      fetching.mockImplementation(Object.assign(async () => {
        calls++;
        return new Response(null, { status: 307, headers: { location } });
      }, { preconnect }));
      await expect(readArweaveImage(id)).rejects.toThrow("Unexpected Irys devnet redirect");
      expect(calls).toBe(1);
    }
  } finally { fetching.mockRestore(); }
});

test("concurrent Irys uploads reserve funds and release reservations after failure", async () => {
  const { default: BigNumber } = await import("bignumber.js");
  let balance = new BigNumber(0), funds = 0, starts = 0, failNext = false;
  let releaseBatch!: () => void;
  const batch = new Promise<void>((resolve) => { releaseBatch = resolve; });
  const irys = {
    getPrice: async () => new BigNumber(10),
    getLoadedBalance: async () => balance,
    fund: async (amount: InstanceType<typeof BigNumber>) => {
      funds++; balance = balance.plus(amount);
    },
    upload: async () => {
      const n = ++starts;
      if (n === 4) releaseBatch();
      if (n <= 4) await batch;
      if (failNext) { failNext = false; throw Error("upload failed"); }
      expect(balance.isGreaterThanOrEqualTo(10)).toBe(true);
      balance = balance.minus(10);
      return { id: "test-receipt" };
    },
  };
  const builder = {
    withWallet() { return this; }, withRpc() { return this; }, devnet() { return this; },
    build: async () => irys,
  };
  mock.module("@irys/upload", () => ({ Uploader: () => builder }));
  const { uploadToArweave } = await import("./arweave.ts");
  await Promise.all(Array.from({ length: 4 }, () => uploadToArweave(Buffer.from("test"), "image/png")));
  expect(funds).toBe(2);
  expect(balance.toString()).toBe("20");
  failNext = true;
  await expect(uploadToArweave(Buffer.from("test"), "image/png")).rejects.toThrow("upload failed");
  await uploadToArweave(Buffer.from("test"), "image/png");
  expect(funds).toBe(2);
  expect(balance.toString()).toBe("10");
});
