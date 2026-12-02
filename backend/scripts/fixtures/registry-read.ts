import { expect, spyOn } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Connection, Keypair } from "@solana/web3.js";
import BN from "bn.js";

const dir = mkdtempSync(join(tmpdir(), "iq-registry-read-"));
process.env.REGISTRAR_KEYPAIR = join(dir, "registrar.json");
writeFileSync(process.env.REGISTRAR_KEYPAIR, JSON.stringify(Array.from(Keypair.generate().secretKey)), { mode: 0o600 });
const { fetchRegistry, program } = await import("../../src/program.ts");


try {
 await (async () => {
  const address = Keypair.generate().publicKey, key = Keypair.generate().publicKey;
  const data = await program.coder.accounts.encode("registry", {
    bump: 1, collectionAuthBump: 2, collection: key, registrar: key, admin: key, treasury: key,
    maxSupply: 8, minted: 1, priceLamports: new BN(100), depositLamports: new BN(20),
    manifestHash: Array(32).fill(0), manifestSig: Array(64).fill(0), shuffleCommit: Array(32).fill(0),
    frozen: false, mintedBitmap: Buffer.from([1]),
  });
  const read = spyOn(Connection.prototype, "getAccountInfo");
  try {
    read.mockResolvedValue(null);
    await expect(fetchRegistry(address)).rejects.toThrow("not found on chain");
    const account = { data, executable: false, owner: key, lamports: 1, rentEpoch: 0 };
    read.mockResolvedValue(account);
    await expect(fetchRegistry(address)).rejects.toThrow("wrong program owner");
    read.mockResolvedValue({ ...account, owner: program.programId, data: Buffer.alloc(data.length) });
    await expect(fetchRegistry(address)).rejects.toThrow();
    read.mockResolvedValue({ ...account, owner: program.programId });
    expect(await fetchRegistry(address)).toEqual({ minted: 1, maxSupply: 8, priceLamports: 100, depositLamports: 20, frozen: false, treasury: key.toBase58(), registrar: key.toBase58(), admin: key.toBase58(), bitmap: Uint8Array.from([1]) });
    expect(read).toHaveBeenCalledTimes(4);
  } finally { read.mockRestore(); }
 })();
 console.log("PASS registry identity and decoding");
} finally { rmSync(dir, { recursive: true, force: true }); }
