import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, MessageV0, VersionedTransaction } from "@solana/web3.js";
import {
  requestSealedListTx,
  requestSealedBuyTx,
  requestSealedDelistTx,
} from "../sealed-trade.mjs";

function sampleTxV0(payer) {
  const msg = new MessageV0({
    header: {
      numRequiredSignatures: 1,
      numReadonlySignedAccounts: 0,
      numReadonlyUnsignedAccounts: 0,
    },
    staticAccountKeys: [payer.publicKey],
    recentBlockhash: Keypair.generate().publicKey.toBase58(),
    compiledInstructions: [],
    addressTableLookups: [],
  });
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64");
}

test("sealed trade client delegates list, buy and delist to backend tensor-trade routes with currency support", async () => {
  const mint = Keypair.generate().publicKey.toBase58();
  const seller = Keypair.generate();
  const buyer = Keypair.generate();
  const stockMint = Keypair.generate().publicKey.toBase58();
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ path: new URL(url).pathname, body });
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          txV0: sampleTxV0(seller),
          lastValidBlockHeight: 12345,
          totalCost: body.maxPrice ?? null,
          royaltyBps: 500,
        };
      },
    };
  };

  const listed = await requestSealedListTx({
    apiBase: "https://nft.iqlabs.dev",
    mint,
    owner: seller.publicKey.toBase58(),
    price: 250000000n,
    currency: stockMint,
    fetchImpl,
  });
  assert.equal(listed.lastValidBlockHeight, 12345);
  assert.ok(listed.transaction instanceof VersionedTransaction);
  assert.deepEqual(calls[0], {
    path: "/market/list",
    body: {
      mint,
      owner: seller.publicKey.toBase58(),
      price: 250000000,
      currency: stockMint,
    },
  });

  const bought = await requestSealedBuyTx({
    apiBase: "https://nft.iqlabs.dev",
    mint,
    buyer: buyer.publicKey.toBase58(),
    owner: seller.publicKey.toBase58(),
    maxPrice: 265000000,
    currency: stockMint,
    fetchImpl,
  });
  assert.equal(bought.totalCost, 265000000);
  assert.equal(bought.royaltyBps, 500);
  assert.equal(calls[1].path, "/market/buy");
  assert.equal(calls[1].body.currency, stockMint);

  const delisted = await requestSealedDelistTx({
    apiBase: "https://nft.iqlabs.dev",
    mint,
    owner: seller.publicKey.toBase58(),
    fetchImpl,
  });
  assert.ok(delisted.transaction instanceof VersionedTransaction);
  assert.deepEqual(calls[2], {
    path: "/market/delist",
    body: { mint, owner: seller.publicKey.toBase58() },
  });
});

test("sealed trade client rejects invalid pubkeys, non-positive amounts and backend errors", async () => {
  const mint = Keypair.generate().publicKey.toBase58();
  const owner = Keypair.generate().publicKey.toBase58();
  await assert.rejects(
    () => requestSealedListTx({ apiBase: "https://nft.iqlabs.dev", mint: "bad", owner, price: 10 }),
    /Invalid mint/,
  );
  await assert.rejects(
    () => requestSealedListTx({ apiBase: "https://nft.iqlabs.dev", mint, owner, price: 0 }),
    /positive integer/,
  );
  await assert.rejects(
    () =>
      requestSealedDelistTx({
        apiBase: "https://nft.iqlabs.dev",
        mint,
        owner,
        fetchImpl: async () => ({
          ok: false,
          status: 404,
          async json() {
            return { error: "not a minted item in this registry" };
          },
        }),
      }),
    /not a minted item/,
  );
});
