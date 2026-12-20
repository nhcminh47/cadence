/** Classify reviewed findings without guessing from their free-text summary. */
export const FINDING_REASON_IDS = [
  'ac-unmet', 'spec-gap', 'regression', 'tdd-invalid', 'test-missing',
  'ci-broken', 'security', 'constitution', 'merge-conflict', 'other',
] as const;
export type FindingReason = typeof FINDING_REASON_IDS[number];
export const FINDING_REASON_LABELS: Record<FindingReason, string> = {
  'ac-unmet': 'AC not met',
  'spec-gap': 'Spec gap',
  regression: 'Regression',
  'tdd-invalid': 'TDD invalid',
  'test-missing': 'Test missing',
  'ci-broken': 'CI broken',
  security: 'Security',
  constitution: 'Conventions',
  'merge-conflict': 'Merge conflict',
  other: 'Other',
};
export function isFindingReason(value: unknown): value is FindingReason {
  return typeof value === 'string' && (FINDING_REASON_IDS as readonly string[]).includes(value);
}

export function reviewFindingReason(value: unknown): { reason: FindingReason | 'unknown'; label: string } {
  return isFindingReason(value) ? { reason: value, label: FINDING_REASON_LABELS[value] }
    : { reason: 'unknown', label: 'Unclassified' };
}
