// Shared manifest commitment for the existing creator stage and private bulk flow.
import { createHash } from "node:crypto";

export const sha256 = (bytes: Buffer | string): string =>
  createHash("sha256").update(bytes).digest("hex");

export type ManifestItem = {
  index: number;
  name: string;
  image_sha256: string;
  image_mime: string;
  meta_sha256: string;
  arweave_id: string;
};

export function validateItemIndices(items: { index: number }[]): void {
  const seen = new Set<number>();
  for (const { index } of items) {
    if (
      !Number.isInteger(index) ||
      index < 1 ||
      index > items.length ||
      seen.has(index)
    ) {
      throw new Error(
        `item indices must be unique integers from 1 to ${items.length}`,
      );
    }
    seen.add(index);
  }
}

export function buildManifest(
  spec: { slug: string; name: string },
  items: ManifestItem[],
  seed: Buffer,
) {
  validateItemIndices(items);
  if (seed.length !== 32) throw new Error("shuffle seed must be 32 bytes");
  const shuffleCommit = sha256(seed);
  const manifestJson = JSON.stringify({
    std: "iqnft-0.1",
    slug: spec.slug,
    name: spec.name,
    shuffle_commit: shuffleCommit,
    items,
  });
  return {
    seed,
    shuffleCommit,
    manifestHash: sha256(manifestJson),
    manifestJson,
    manifestItems: items,
    itemCount: items.length,
  };
}
