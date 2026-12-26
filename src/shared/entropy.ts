/**
 * Computes Shannon entropy (base 2) over a list of non-negative weights.
 * Weights are normalized automatically if they do not sum to 1.
 *
 * Example:
 * ```ts
 * shannonEntropy([0.5, 0.5]); // 1
 * ```
 */
export function shannonEntropy(weights: readonly number[]): number {
  const positives = weights.filter((w) => Number.isFinite(w) && w > 0);
  if (positives.length <= 1) {
    return 0;
  }
  const sum = positives.reduce((acc, w) => acc + w, 0);
  if (sum <= 0) {
    return 0;
  }
  return positives.reduce((acc, w) => {
    const p = w / sum;
    return acc - p * Math.log2(p);
  }, 0);
}

/**
 * Returns Shannon entropy normalized to [0, 1] by dividing by log2(n).
 *
 * Example:
 * ```ts
 * normalizedEntropy([0.25, 0.25, 0.25, 0.25]); // 1
 * ```
 */
export function normalizedEntropy(weights: readonly number[]): number {
  const positives = weights.filter((w) => Number.isFinite(w) && w > 0);
  if (positives.length <= 1) {
    return 0;
  }
  return shannonEntropy(positives) / Math.log2(positives.length);
}
