/**
 * How large a Media Adoption request may be, and how to split a bigger one.
 *
 * Deliberately its own module with no imports: both the route and the Coach OS
 * workshop must read the same number or they drift, and the workshop is browser
 * code — importing this from `mediaAdoption.ts` would pull the provider
 * transport and the D1 statements into the bundle to reach a constant.
 */

/**
 * How many Media Assets one adoption request may carry.
 *
 * Adopting an asset is a provider `inspect`, a provider `PATCH` and several D1
 * writes, run sequentially — network wall-clock, not CPU, so no Workers CPU
 * allowance moves it. **Measured against production 2026-07-31: 4 assets in
 * 8.8s (2.19s each), 10 assets in 28.2s (2.82s each), zero failures and no
 * throttling afterwards.** Against Cloudflare's ~100s origin-response budget
 * that puts the hard ceiling near 35, so 25 is roughly 70s at the measured
 * worst case and leaves room for a slower provider day.
 *
 * The route advertised 100 for a long time and could never finish it. Whatever
 * this number becomes, it must stay a number someone has watched complete.
 */
export const MEDIA_ADOPTION_BATCH_LIMIT = 25;

/**
 * Split a selection into requests the platform can actually finish.
 *
 * Order is preserved and the split is deterministic, so the same selection
 * always produces the same chunks — which is what lets each chunk keep its own
 * command key across a retry. A caller that re-derives the selection between
 * attempts breaks that, and with it the guarantee that an indeterminate chunk
 * is retried under the key it was started with.
 */
export function mediaAdoptionBatchChunks<T>(items: readonly T[], size: number = MEDIA_ADOPTION_BATCH_LIMIT): T[][] {
  // A nonsensical size falls back to the limit rather than to one unbounded
  // chunk: the point of this function is requests that complete, and the route
  // would refuse an oversized one anyway.
  const stride = Number.isFinite(size) && size >= 1 ? Math.floor(size) : MEDIA_ADOPTION_BATCH_LIMIT;
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += stride) chunks.push(items.slice(index, index + stride));
  return chunks;
}
