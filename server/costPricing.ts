/** USD per million tokens. Matches are case-insensitive; * is the only wildcard. */
type ModelPrice = { input: number; cachedInput?: number; output: number };
export type PriceEntry = { model: string; pattern: RegExp; price: ModelPrice };
type UsageForPrice = { model?: string; inputTokens?: number; cachedInputTokens?: number; outputTokens?: number };

const nonnegative = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

const escapeRegex = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

export function parseCostPriceTable(raw: unknown): PriceEntry[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  return Object.entries(raw).flatMap(([model, value]): PriceEntry[] => {
    if (!model.trim() || !value || typeof value !== 'object' || Array.isArray(value)) return [];
    const { input, cachedInput, output } = value as Record<string, unknown>;
    if (!nonnegative(input) || !nonnegative(output) || (cachedInput !== undefined && !nonnegative(cachedInput))) return [];
    return [{
      model, pattern: new RegExp(`^${model.split('*').map(escapeRegex).join('.*')}$`, 'i'),
      price: { input, output, ...(typeof cachedInput === 'number' ? { cachedInput } : {}) },
    }];
  }).sort((a, b) => b.model.length - a.model.length);
}

/** If there isn't enough evidence to price a run, keep the estimate unknown, not zero. */
export function estimateRunCost(prices: readonly PriceEntry[], usage: UsageForPrice): number | undefined {
  if (!usage.model || !nonnegative(usage.inputTokens) || !nonnegative(usage.outputTokens)) return undefined;
  if (usage.cachedInputTokens !== undefined && !nonnegative(usage.cachedInputTokens)) return undefined;
  const price = prices.find((entry) => entry.pattern.test(usage.model!))?.price;
  if (!price) return undefined;
  const cached = Math.min(usage.cachedInputTokens ?? 0, usage.inputTokens);
  const estimate = ((usage.inputTokens - cached) * price.input
    + cached * (price.cachedInput ?? price.input) + usage.outputTokens * price.output) / 1_000_000;
  return Number.isFinite(estimate) ? Math.round(estimate * 1_000_000) / 1_000_000 : undefined;
}
