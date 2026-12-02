import { afterAll, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, writeFile, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Keypair } from "@solana/web3.js";
const dir = await mkdtemp(path.join(tmpdir(), "iq-bulk-cli-"));
afterAll(() => rm(dir, { recursive: true, force: true }));

test("operator CLI stages and resumes without deploying or making network calls", async () => {
  const images = path.join(dir, "images"),
    checkpoint = path.join(dir, "checkpoint"),
    storage = path.join(dir, "store");
  await mkdir(images);
  await mkdir(storage);
  const key = path.join(dir, "key.json");
  await writeFile(
    key,
    JSON.stringify(Array.from(Keypair.generate().secretKey)),
    { mode: 0o600 },
  );
  for (let i = 1; i <= 3; i++)
    await writeFile(
      path.join(images, i + ".webp"),
      "RIFF0000WEBPVP8 synthetic " + i,
    );
  const run = async (extra: string[] = []) => {
    const child = Bun.spawn(
      [
        process.execPath,
        "--preload",
        path.join(import.meta.dir, "fixtures/bulk-upload.ts"),
        path.join(import.meta.dir, "deploy-collection.ts"),
        "--dir",
        images,
        "--slug",
        "cli-synthetic",
        "--name",
        "Synthetic",
        "--symbol",
        "TEST",
        "--creator",
        key,
        "--checkpoint",
        checkpoint,
        "--stage-only",
        ...extra,
      ],
      {
        env: {
          ...process.env,
          QA_STORAGE: storage,
          CLUSTER: "devnet",
          REGISTRAR_KEYPAIR: key,
          ARWEAVE_KEYPAIR: key,
          DB_PATH: path.join(dir, "db.sqlite"),
          RPC_URLS: "http://127.0.0.1:1",
          TENSOR_API_KEY: "",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, out, err };
  };
  const first = await run();
  expect(first.code).toBe(0);
  expect(first.out).toContain("no inscription or collection deployment");
  expect(first.err).not.toContain("NETWORK DISABLED");
  const sends = await readFile(path.join(storage, "sends"), "utf8");
  expect(sends.trim().split("\n")).toHaveLength(3);
  const manifest = await readFile(
    path.join(checkpoint, "manifest.json"),
    "utf8",
  );
  await writeFile(checkpoint + ".lock", "prior process");
  const locked = await run();
  expect(locked.code).not.toBe(0);
  expect(locked.err).toContain("bulk checkpoint is locked");
  expect(await readFile(path.join(storage, "sends"), "utf8")).toBe(sends);
  await unlink(checkpoint + ".lock");
  const second = await run();
  expect(second.code).toBe(0);
  expect(await readFile(path.join(storage, "sends"), "utf8")).toBe(sends);
  expect(await readFile(path.join(checkpoint, "manifest.json"), "utf8")).toBe(
    manifest,
  );
  await writeFile(path.join(images, "3.webp"), "RIFF0000WEBPVP8 changed");
  const changed = await run();
  expect(changed.code).not.toBe(0);
  expect(changed.err).toContain("different collection plan");
  expect(await readFile(path.join(storage, "sends"), "utf8")).toBe(sends);
  const invalid = await run(["--price", "NaN"]);
  expect(invalid.code).not.toBe(0);
  expect(invalid.err).toContain("invalid price");
}, 20_000);
