import { expect, test } from "bun:test";
import path from "node:path";

test("registry read checks ownership and Anchor discriminator before decoding", async () => {
  // Separate process keeps module-level configuration and operator keys out of
  // the other backend tests; all RPC reads are intercepted by the fixture.
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "../scripts/fixtures/registry-read.ts")], { stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(err).not.toContain("error:");
  expect(code).toBe(0);
  expect(out).toContain("PASS registry identity and decoding");
}, 15_000);
