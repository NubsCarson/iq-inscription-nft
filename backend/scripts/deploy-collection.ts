// Deploy one collection against the deployed program, the way the creator
// wizard will, but from a keypair: folder of `N.png` (+ optional `N.json`) ->
// Arweave -> manifest -> inscriptions -> Core collection under the program PDA
// -> initialize_registry -> backend DB -> feed row. No compression here: the
// wizard compresses in the browser before upload; pass already-small images.
//
//   bun --env-file backend/.env.devnet run backend/scripts/deploy-collection.ts \
//     --dir backend/test-assets --slug test-monks --name "Test Monks" --symbol TMONK \
//     --price 10000000 --deposit 2000000 --creator ~/Desktop/deploy/deploy.json
//
//   --single --slug iq6900-inscriptions --name "IQ6900 Inscriptions" --symbol IQNFT
//     creates a max_supply 0 registry for single NFTs (no folder).

import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Connection, Keypair, sendAndConfirmTransaction } from "@solana/web3.js";
import { writer } from "@iqlabs-official/solana-sdk";
import { config } from "../src/config.ts";
import { db } from "../src/db.ts";
import { stageCollection, buildCollectionJson, buildDeploy, recordCollection, type DeploySpec, type Staged } from "../src/creator.ts";
import { readCollectionFiles } from "../src/collection-files.ts";
import { stageBulkCollection } from "../src/bulk-stage.ts";
import { prepareArweaveUpload, readArweaveImage } from "../src/arweave.ts";
import { dbRootSeed, feedSeed, userInventoryPda } from "../src/feed.ts";

const { values: a } = parseArgs({
  options: {
    dir: { type: "string" },
    slug: { type: "string" },
    name: { type: "string" },
    symbol: { type: "string" },
    description: { type: "string", default: "" },
    price: { type: "string", default: "0" },
    deposit: { type: "string", default: "0" },
    "royalty-bps": { type: "string", default: "500" },
    sequential: { type: "boolean", default: false },
    single: { type: "boolean", default: false },
    creator: { type: "string" },
    "skip-feed": { type: "boolean", default: false },
    checkpoint: { type: "string" },
    "stage-only": { type: "boolean", default: false },
  },
});
for (const k of ["slug", "name", "symbol", "creator"] as const) if (!a[k]) throw new Error(`--${k} required`);
if (!a.single && !a.dir) throw new Error("--dir required (or --single)");
if (a.single && (a.checkpoint || a["stage-only"])) throw new Error("bulk staging requires numbered items");
if (a["stage-only"] && !a.checkpoint) throw new Error("--stage-only requires --checkpoint");
if (!/^[a-z0-9-]{3,32}$/.test(a.slug!)) throw new Error("slug must be 3..32 of [a-z0-9-]");
if (db.query("SELECT 1 FROM collection WHERE slug = ?").get(a.slug!)) throw new Error(`slug ${a.slug} already exists in the backend DB`);

const creator = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(a.creator!.replace(/^~/, process.env.HOME!), "utf8"))));
const connection = new Connection(config.rpcUrls[0], "confirmed");
const price = Number(a.price);
const deposit = Number(a.deposit);
if (deposit > price) throw new Error("deposit cannot exceed price");
for (const [name, value] of Object.entries({ price, deposit, royaltyBps: Number(a["royalty-bps"]) })) {
  if (!Number.isSafeInteger(value) || value < 0 || (name === "royaltyBps" && value > 10000))
    throw new Error(`invalid ${name}`);
}

async function main() {
  const items = a.single ? [] : await readCollectionFiles(a.dir!, a.name!);
  const spec: DeploySpec = { slug: a.slug!, name: a.name!, symbol: a.symbol!, description: a.description!, price, deposit, royaltyBps: Number(a["royalty-bps"]), sequential: !!a.sequential };
  console.log(`${spec.slug}: ${items.length} items, price ${price}, deposit ${deposit}, creator ${creator.publicKey.toBase58()}`);

  // Images to Arweave + the manifest/collection.json bytes (shuffle seed stays server-side).
  let staged: Staged;
  if (a.checkpoint) {
    if (!config.arweaveKeypairPath) throw new Error("ARWEAVE_KEYPAIR is required for bulk staging");
    const storageWallet = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(config.arweaveKeypairPath, "utf8"))));
    const lockFile = resolve(a.checkpoint) + ".lock";
    await mkdir(dirname(lockFile), { recursive: true });
    const lock = await open(lockFile, "wx", 0o600).catch((error) => {
      if (error.code === "EEXIST") throw new Error("bulk checkpoint is locked; confirm no staging process is running before removing " + lockFile);
      throw error;
    });
    try {
      await lock.writeFile(String(process.pid));
      const bulk = await stageBulkCollection({
        spec, items, sourceDir: a.dir!, checkpointDir: a.checkpoint!,
        storageIdentity: `${config.cluster}:${config.arweaveGateway}:${storageWallet.publicKey.toBase58()}`,
        prepare: prepareArweaveUpload, readStored: readArweaveImage,
      });
      staged = { ...bulk.manifest, collectionJson: buildCollectionJson(spec, `${config.arweaveGateway}/${bulk.records[0].arweave_id}`, "") };
    } finally {
      await lock.close();
      await unlink(lockFile);
    }
  } else {
    staged = await stageCollection(spec, await Promise.all(items.map(async item => ({ ...item, bytes: await readFile(join(a.dir!, item.file)) }))));
  }
  for (const m of staged.manifestItems) console.log(`  item ${m.index} -> arweave ${m.arweave_id}`);
  if (a["stage-only"]) {
    console.log(`staging verified: ${staged.itemCount} items, manifest ${staged.manifestHash}; no inscription or collection deployment`);
    return;
  }

  // The creator inscribes the manifest (unless single) and collection.json.
  const manifestSig = a.single ? "" : await writer.codeIn({ connection, signer: creator }, staged.manifestJson, `${spec.slug}-manifest.json`, 0, "json");
  if (manifestSig) console.log(`  manifest -> ${manifestSig}`);
  const metaSig = await writer.codeIn({ connection, signer: creator }, staged.collectionJson, `${spec.slug}-collection.json`, 0, "json");
  console.log(`  collection.json -> ${metaSig}`);

  // Core collection + initialize_registry in one tx; the creator and the fresh
  // collection keypair sign.
  const collection = Keypair.generate();
  const { tx, registry } = await buildDeploy({ connection, creatorPubkey: creator.publicKey, payerPubkey: creator.publicKey, collectionPubkey: collection.publicKey, spec, itemCount: staged.itemCount, manifestHash: staged.manifestHash, manifestSig, shuffleCommit: staged.shuffleCommit, metaSig });
  await sendAndConfirmTransaction(connection, tx, [creator, collection], { commitment: "confirmed" });
  console.log(`  core collection ${collection.publicKey.toBase58()} + registry ${registry.toBase58()} (one tx)`);

  recordCollection({ spec, collectionPubkey: collection.publicKey, registry, creatorPubkey: creator.publicKey, staged, items, manifestSig, metaSig });

  // Feed row so the site's launchpad list sees it (best effort).
  if (!a["skip-feed"]) {
    try {
      const row = JSON.stringify({ kind: "collection", body: JSON.stringify({ slug: spec.slug, collection: collection.publicKey.toBase58(), registry: registry.toBase58(), meta: metaSig, manifest: manifestSig }), who: creator.publicKey.toBase58() });
      const feedSig = await writer.writeRow(connection, creator, dbRootSeed, feedSeed, row, false, [userInventoryPda(creator.publicKey)]);
      console.log(`  feed row -> ${feedSig}`);
    } catch (e) {
      console.warn(`  feed row skipped: ${e instanceof Error ? e.message : e}`);
    }
  }
  console.log(`\ndeployed ${spec.slug}: collection ${collection.publicKey.toBase58()}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
