import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import { Buffer } from "buffer";

function pubkey(value, label) {
  try {
    return new PublicKey(value).toBase58();
  } catch {
    throw Error(`Invalid ${label} public key`);
  }
}

function positiveAmount(value, label) {
  const n = typeof value === "bigint" ? Number(value) : Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw Error(`${label} must be a positive integer base-unit amount`);
  }
  return n;
}

async function postTrade(apiBase, path, body, fetchImpl = globalThis.fetch) {
  const url = new URL(path, apiBase);
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    credentials: "omit",
    redirect: "error",
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw Error(payload?.error || `Trade request ${path} failed (${response.status})`);
  }
  if (typeof payload?.txV0 !== "string" || !payload.txV0) {
    throw Error(`Trade request ${path} returned no transaction`);
  }
  const bytes = Uint8Array.from(Buffer.from(payload.txV0, "base64"));
  return {
    txV0: payload.txV0,
    transaction: VersionedTransaction.deserialize(bytes),
    lastValidBlockHeight: payload.lastValidBlockHeight ?? null,
    totalCost: payload.totalCost ?? null,
    royaltyBps: payload.royaltyBps ?? null,
  };
}

// Reuses backend/src/tensor-trade.ts (/market/list, /market/buy, /market/delist)
// so sealed packs inherit multi-currency validation, geo-fencing and broker fees.
export async function requestSealedListTx({ apiBase, mint, owner, price, currency, fetchImpl }) {
  const body = {
    mint: pubkey(mint, "mint"),
    owner: pubkey(owner, "owner"),
    price: positiveAmount(price, "price"),
  };
  if (typeof currency === "string" && currency) body.currency = currency;
  return postTrade(apiBase, "/market/list", body, fetchImpl);
}

export async function requestSealedBuyTx({ apiBase, mint, buyer, owner, maxPrice, currency, fetchImpl }) {
  const body = {
    mint: pubkey(mint, "mint"),
    buyer: pubkey(buyer, "buyer"),
    owner: pubkey(owner, "owner"),
    maxPrice: positiveAmount(maxPrice, "maxPrice"),
  };
  if (typeof currency === "string" && currency) body.currency = currency;
  return postTrade(apiBase, "/market/buy", body, fetchImpl);
}

export async function requestSealedDelistTx({ apiBase, mint, owner, fetchImpl }) {
  return postTrade(
    apiBase,
    "/market/delist",
    {
      mint: pubkey(mint, "mint"),
      owner: pubkey(owner, "owner"),
    },
    fetchImpl,
  );
}
