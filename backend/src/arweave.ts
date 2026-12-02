// Permanent image storage on Arweave via Irys, paid in SOL by the configured
// keypair (the creator's deploy flow or an ops key). Uploads are tiny (~0.00006
// SOL per 115 KB), so a whole collection costs a fraction of a SOL.

import { Uploader } from "@irys/upload";
import { Solana } from "@irys/upload-solana";
import { readFileSync } from "node:fs";
import { config } from "./config.ts";

let irysPromise: Promise<any> | null = null;
let fundingQueue = Promise.resolve();
let reservedLamports = 0n;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

async function getIrys(): Promise<any> {
  if (!config.arweaveKeypairPath) throw new Error("ARWEAVE_KEYPAIR is not set");
  if (!irysPromise) {
    const secret = Uint8Array.from(
      JSON.parse(readFileSync(config.arweaveKeypairPath, "utf8")),
    );
    let builder = Uploader(Solana).withWallet(secret);
    if (config.rpcUrls[0]) builder = builder.withRpc(config.rpcUrls[0]);
    if (config.irysDevnet) builder = builder.devnet();
    irysPromise = builder.build().catch((error) => {
      irysPromise = null;
      throw error;
    });
  }
  return irysPromise;
}

// Upload bytes permanently and return the Arweave id. Funds the Irys balance
// from the keypair only when it is short.
export async function uploadToArweave(
  bytes: Buffer,
  contentType: string,
): Promise<string> {
  const irys = await getIrys();
  const release = await reserveUploadFunds(irys, bytes.length);
  try {
    const receipt = await irys.upload(bytes, {
      tags: [{ name: "Content-Type", value: contentType }],
    });
    return receipt.id as string;
  } finally { release(); }
}

async function reserveUploadFunds(irys: any, bytes: number) {
  const price = await irys.getPrice(bytes);
  const amount = BigInt(price.toString());
  const reserve = fundingQueue.then(async () => {
    const balance = await irys.getLoadedBalance();
    if (BigInt(balance.toString()) - reservedLamports < amount)
      await irys.fund(price.multipliedBy(3).plus(reservedLamports.toString()).minus(balance));
    reservedLamports += amount;
  });
  fundingQueue = reserve.catch(() => {});
  await reserve;
  return () => { reservedLamports -= amount; };
}

// The bulk route pins this signed DataItem ID in a private checkpoint before
// any paid upload. A lost response can then be checked by that exact ID.
export async function prepareArweaveUpload(
  bytes: Buffer,
  contentType: string,
  anchor: string,
) {
  const irys = await getIrys();
  const tx = irys.createTransaction(bytes, {
    tags: [{ name: "Content-Type", value: contentType }],
    anchor,
  });
  await tx.sign();
  return {
    id: tx.id as string,
    send: async (): Promise<string> => {
      const release = await reserveUploadFunds(irys, tx.size);
      try {
        const receipt = await tx.upload();
        if (receipt.id !== tx.id)
          throw new Error("Irys returned a different ID from the signed item");
        return receipt.id as string;
      } finally { release(); }
    },
  };
}

// Only the cluster-pinned Irys gateway is read; never accept a caller URL.
export async function readArweaveImage(id: string): Promise<Buffer> {
  if (!/^[A-Za-z0-9_-]{43,64}$/.test(id)) throw new Error("invalid Irys ID");
  let response = await fetch(`${config.arweaveGateway}/${id}`, {
    signal: AbortSignal.timeout(15000),
    redirect: "manual",
  });
  // The devnet gateway serves immutable data through its item-specific CDN.
  // Follow only this observed service route, retaining the exact signed ID.
  if (config.irysDevnet && response.status === 307) {
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location) throw new Error("Irys redirect has no location");
    const target = new URL(location);
    if (
      target.protocol !== "https:" ||
      target.port || target.username || target.password ||
      !/^[a-z2-7]{52}\.devnet-1\.datasprite-cdn\.com$/.test(target.hostname) ||
      target.pathname !== `/${id}/` ||
      target.search || target.hash
    )
      throw new Error("Unexpected Irys devnet redirect");
    response = await fetch(target, {
      signal: AbortSignal.timeout(15000),
      redirect: "error",
    });
  }
  if (!response.ok || !response.body)
    throw new Error(`Irys image ${id} is not readable (${response.status})`);
  const length = Number(response.headers.get("content-length"));
  if (Number.isFinite(length) && length > MAX_IMAGE_BYTES)
    throw new Error("Irys image exceeds 8 MiB");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_IMAGE_BYTES) throw new Error("Irys image exceeds 8 MiB");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, size);
}
