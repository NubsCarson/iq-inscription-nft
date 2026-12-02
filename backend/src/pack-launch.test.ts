import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import {
  createSealedPackIndex,
  lookupSealedCollection,
} from "../../extensions/trait-packs/service/sealed-state.mjs";
import { sealedAddresses } from "../../extensions/trait-packs/client/sealed.mjs";

const dir = mkdtempSync(join(tmpdir(), "nft-pack-launch-test-"));
process.env.DB_PATH ||= join(dir, "test.sqlite");
if (!process.env.REGISTRAR_KEYPAIR) {
  process.env.REGISTRAR_KEYPAIR = join(dir, "registrar.json");
  writeFileSync(
    process.env.REGISTRAR_KEYPAIR,
    JSON.stringify(Array.from(Keypair.generate().secretKey)),
  );
}

const { config } = await import("./config.ts");
const { isTraitPacksEnabled, configuredPackRuntime } = await import("./pack-launch.ts");

test("TRAIT_PACKS_ENABLED defaults to false and gates runtime startup", async () => {
  expect(config.traitPacksEnabled).toBe(false);
  expect(isTraitPacksEnabled({})).toBe(false);
  expect(isTraitPacksEnabled({ TRAIT_PACKS_ENABLED: "false" })).toBe(false);
  expect(isTraitPacksEnabled({ TRAIT_PACKS_ENABLED: "1" })).toBe(false);
  expect(isTraitPacksEnabled({ TRAIT_PACKS_ENABLED: "true" })).toBe(true);

  const disabled = await configuredPackRuntime({
    PACK_RUNTIME_CONFIG: "/tmp/ignored-when-disabled.json",
    PACK_OPERATOR_KEYPAIR: "/tmp/ignored-when-disabled-key.json",
  });
  expect(disabled).toBeUndefined();

  const explicitlyOff = await configuredPackRuntime({
    TRAIT_PACKS_ENABLED: "false",
    PACK_RUNTIME_CONFIG: "/tmp/ignored-when-disabled.json",
    PACK_OPERATOR_KEYPAIR: "/tmp/ignored-when-disabled-key.json",
  });
  expect(explicitlyOff).toBeUndefined();
});

test("lookupSealedCollection maps indexed sealed packs across drops back to their parent collection for tensor-trade reuse", async () => {
  const db = new Database(":memory:");
  try {
    const program = Keypair.generate().publicKey;
    const collection = Keypair.generate().publicKey;
    const packCollection = Keypair.generate().publicKey;
    const asset = Keypair.generate().publicKey;
    const k = sealedAddresses(program, collection, asset, 0);

    // Safe before sealed tables exist.
    expect(lookupSealedCollection(db, program, asset.toBase58())).toBeNull();

    const pool = Buffer.alloc(4352);
    pool.write("NUBSALE5");
    collection.toBuffer().copy(pool, 40);
    pool.writeBigUInt64LE(100000000n, 200);
    pool[250] = 1;
    pool[253] = 1;
    const release = Buffer.alloc(320);
    release.write("NUBSEAL1");
    k.pool.toBuffer().copy(release, 8);
    packCollection.toBuffer().copy(release, 40);
    release.writeUInt32LE(2, 72);
    release.writeUInt32LE(1, 76);
    const receipt = Buffer.alloc(160);
    receipt.write("NUBPACK1");
    k.release.toBuffer().copy(receipt, 16);
    asset.toBuffer().copy(receipt, 48);
    receipt.writeBigUInt64LE(105000000n, 88);

    const index = createSealedPackIndex({
      db,
      connection: {
        getGenesisHash: async () => "local-genesis",
        getMultipleAccountsInfoAndContext: async (keys: any[]) => ({
          context: { slot: 50 },
          value: keys.map((pk) => ({
            owner: program,
            data: pk.equals(k.pool) ? pool : pk.equals(k.release) ? release : receipt,
          })),
        }),
      },
      program,
      collection,
      expectedGenesis: "local-genesis",
      chain: "solana:localnet",
      readCoreAssets: async () => new Map(),
    });

    await index.notify([asset.toBase58()]);
    expect(lookupSealedCollection(db, program, asset.toBase58())).toBe(
      collection.toBase58(),
    );
    expect(
      lookupSealedCollection(db, program, Keypair.generate().publicKey.toBase58()),
    ).toBeNull();
  } finally {
    db.close();
  }
});
