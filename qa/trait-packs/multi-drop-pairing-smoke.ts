import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { catalogSetup } from "../../extensions/trait-packs/creator/catalog.mjs";
import { account, instruction, readPool } from "../../extensions/trait-packs/client/protocol.mjs";
import {
  buySealedPack, initializeSealedRelease, openSealedPack,
  readSealedPack, readSealedRelease, sealedAddresses,
} from "../../extensions/trait-packs/client/sealed.mjs";
import { inputsFromEnvironment, startSyntheticFixture, ORAO_ID } from "./fixture.mjs";

const inputs = await inputsFromEnvironment();
const f = await startSyntheticFixture(inputs);
const send = f.send;
f.send = (label, ...args) => {
  console.log(label);
  return send(label, ...args);
};
const program = f.program, collection = f.collection, creator = f.creator.publicKey;
const keys = sealedAddresses(program, collection);
try {
  const spec = {
    program, collection, registry: f.registry, nftProgram: f.iqId,
    authority: creator, treasury: f.treasury.publicKey,
    provider: new PublicKey(ORAO_ID), providerTreasury: f.providerTreasury.publicKey,
    price: 100000000, window: 100000, timeout: 1000,
    definitions: [{
      id: 0, name: "Local trait", slot: 0, bodyMask: 1, supply: 8,
      hash: createHash("sha256").update("{}").digest("hex"), uri: "http://127.0.0.1/trait.json",
      requiredSlot: 255, requiredDefinition: 255,
    }],
  };
  for (const step of catalogSetup(spec, null)) await f.send("catalog-" + step.stage, [step.instruction]);
  await f.send("reserve", [SystemProgram.transfer({
    fromPubkey: creator, toPubkey: keys.ops, lamports: 2000000000,
  })]);
  const purchases = [];
  for (const [drop, price] of [100000000, 150000000].entries()) {
    const packCollection = Keypair.generate();
    await f.send("release-" + drop, [initializeSealedRelease({
      program, collection, creator, packCollection: packCollection.publicKey, supply: 1,
      name: "Local drop " + drop, uri: "http://127.0.0.1/drop.json", drop, creatorPrice: price,
    })], [f.creator, packCollection]);

    const asset = Keypair.generate();
    const expectedTotal = price + price / 20;
    await f.send("buy-" + drop, [buySealedPack({
      program, collection, drop, buyer: f.buyer.publicKey, packCollection: packCollection.publicKey,
      asset: asset.publicKey, serial: 0, expectedTotal,
    })], [f.buyer, asset]);
    purchases.push({ drop, asset: asset.publicKey, packCollection: packCollection.publicKey, expectedTotal });
  }
  assert.equal(readPool((await f.connection.getAccountInfo(keys.pool))!.data).activeDrop, 1);
  await f.send("open-first-sale-window", [instruction(program, 1, [
    account(creator, true, true), account(keys.pool, true), account(keys.epoch, true), account(SystemProgram.programId),
  ])]);
  for (const entry of purchases) {
    await f.send("open-" + entry.drop, [openSealedPack({
      program, collection, holder: f.buyer.publicKey, epoch: 0, ticket: entry.drop, ...entry,
    })], [f.buyer]);
    const address = sealedAddresses(program, collection, entry.asset, entry.drop);
    const release = readSealedRelease((await f.connection.getAccountInfo(address.release))!.data);
    const receipt = readSealedPack((await f.connection.getAccountInfo(address.receipt!))!.data);
    assert.equal(release.opened, 1);
    assert.equal(receipt.opened, true);
    assert.equal(Number(receipt.paid), entry.expectedTotal);
  }
  const result = {
    state: "PASS", cluster: "isolated Surfpool", drops: purchases.length,
    pricesPaidLamports: purchases.map(entry => entry.expectedTotal),
    firstDropOpenedAfterSecondRelease: true, verifiedProgramSha256: inputs.packs.sha256,
    mainnetWrites: 0, externalUploads: 0,
  };
  await writeFile(new URL("../../../evidence/multi-drop-chain-receipt.json", import.meta.url), JSON.stringify(result, null, 2) + "\n");
  console.log(result);
} finally {
  f.stop();
}
