import assert from 'node:assert/strict';
import { FINDING_REASON_IDS, isFindingReason, reviewFindingReason } from '../src/shared/failureReasons.ts';

for (const reason of FINDING_REASON_IDS) {
  assert.equal(isFindingReason(reason), true);
  assert.equal(reviewFindingReason(reason).reason, reason);
}
for (const unknown of [undefined, null, '', 'auth', 'my guess', { reason: 'security' }]) {
  assert.equal(isFindingReason(unknown), false);
  assert.deepEqual(reviewFindingReason(unknown), { reason: 'unknown', label: 'Unclassified' });
}
console.log('PASS structured finding labels; missing and invalid reasons remain Unclassified');
