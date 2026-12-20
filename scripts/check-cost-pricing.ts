import { estimateRunCost, parseCostPriceTable } from '../server/costPricing.ts';
import assert from 'node:assert/strict';

const prices = parseCostPriceTable({
  '*': { input: 1, output: 2 },
  'team/model-*': { input: 2, cachedInput: .5, output: 4 },
  'team/model-2.0': { input: 3, cachedInput: 1, output: 6 },
  ignored: { input: -1, output: 2 },
});
assert.equal(prices.length, 3);
assert.equal(estimateRunCost(prices, { model: 'TEAM/MODEL-2.0', inputTokens: 1_000_000, cachedInputTokens: 500_000, outputTokens: 100_000 }), 2.6);
assert.equal(estimateRunCost(prices, { model: 'team/model-2x0', inputTokens: 1_000_000, cachedInputTokens: 2_000_000, outputTokens: 100_000 }), .9);
assert.equal(estimateRunCost(prices, { model: 'other', inputTokens: 1, outputTokens: 0 }), .000001);
assert.equal(estimateRunCost(prices, { model: 'other', inputTokens: 1 }), undefined);
assert.equal(estimateRunCost(prices, { model: 'other', inputTokens: 1, cachedInputTokens: -1, outputTokens: 0 }), undefined);
assert.equal(estimateRunCost([], { model: 'other', inputTokens: 1, outputTokens: 0 }), undefined);
console.log('PASS model pricing: most specific pattern, literal dots, cache clamp and unknown handling');
