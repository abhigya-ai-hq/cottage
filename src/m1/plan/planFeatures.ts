/** Plain-language model count: "All N models" only when it covers every catalog model. */
export function planModelsHeadline(count: number, total: number): string {
  if (total > 0 && count >= total) {
    return count === 1 ? "All 1 model" : `All ${count} models`;
  }
  return count === 1 ? "1 model" : `${count} models`;
}

/** Distinct models across the published plans. */
export function countDistinctModels(modelsByPlan: readonly (readonly string[])[]): number {
  const all = new Set<string>();
  for (const models of modelsByPlan) {
    for (const model of models) all.add(model);
  }
  return all.size;
}

/** Sales headline for the server-published relative monthly allowance. */
export function usageHeadline(multiplier: number): string {
  return multiplier <= 1 ? "Starter usage" : `${multiplier}× more usage`;
}

/** One grounded sentence describing the allowance tier. */
export function usageDetail(multiplier: number): string {
  return multiplier <= 1
    ? "A light monthly allowance to try Cottage."
    : `${multiplier}× the monthly usage allowance of Free.`;
}

/** Ordinal strength (1 to 4 bars) for a multiplier within the catalog's tiers. */
export function usageLevel(multiplier: number, allMultipliers: readonly number[]): 1 | 2 | 3 | 4 {
  const tiers = [...new Set(allMultipliers)].sort((left, right) => left - right);
  const rank = tiers.indexOf(multiplier);
  if (rank < 0 || tiers.length === 0) return 1;
  const level = Math.ceil(((rank + 1) / tiers.length) * 4);
  return Math.min(4, Math.max(1, level)) as 1 | 2 | 3 | 4;
}
