import { build } from "esbuild";

// Secondary-market Tensor transactions are built server-side via
// backend/src/tensor-trade.ts (/market/list, /market/buy, /market/delist), so
// the browser bundle stays strictly on IQ's web3 v1 dependency boundary.
await build({
  entryPoints: { browser: "browser-entry.mjs", sealed: "sealed-browser.mjs" },
  bundle: true,
  platform: "browser",
  format: "esm",
  outdir: "dist",
  alias: {
    buffer: "./node_modules/buffer",
    "@noble/hashes": "./node_modules/@noble/hashes",
  },
});
