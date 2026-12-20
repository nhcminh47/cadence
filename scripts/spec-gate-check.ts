// Run with: bun scripts/spec-gate-check.ts
import assert from 'node:assert/strict';
import { acceptanceSignature, coversSpec, criterionSince, parseSpec, qcPassCoversCommit, specGaps, unmetCriteria } from '../src/shared/spec.ts';
import type { Task, TaskReview } from '../src/shared/types.ts';
import { buildAgentPrompt } from '../src/shared/agentCommands.ts';

const spec = '## Goal\nShow a total\n## Acceptance criteria\nAC-1. Show total in VND\nAC-2. (dropped) Legacy format\n## TDD\nRed: check currency. Green: format it.';
assert.deepEqual(specGaps(spec, []), []);
assert.equal(parseSpec(spec).acceptance[1].dropped, true);
assert.deepEqual(unmetCriteria(spec, []), ['AC-1']);
assert.deepEqual(unmetCriteria(spec, [{ id: 'ac-1', result: 'pass' }]), []);
assert.deepEqual(specGaps(spec.split('## TDD')[0], ['tdd-exempt']), []);
assert.match(specGaps(spec.replace('AC-2.', 'AC-1.'), []).join(' '), /unique AC ids/);
assert.equal(acceptanceSignature(spec), acceptanceSignature(spec.replace('Show a total', 'A better goal')));
assert.equal(acceptanceSignature(spec), acceptanceSignature(spec.replace('Show total in VND', 'SHOW   TOTAL IN VND')));
const changed = spec.replace('VND', 'USD');
assert.notEqual(acceptanceSignature(spec), acceptanceSignature(changed));
assert.equal(criterionSince(parseSpec(changed).acceptance[0], { id: 'AC-1', result: 'pass', text: 'Show total in VND' }), 'changed');
const task = { key: 'UP-1', title: 'Total', labels: [], description: spec, repoBranch: 'agent/UP-1', specRevision: 2 } as unknown as Task;
const review = { verdict: 'pass', commitSha: 'abc1234', specRevision: 1 } as TaskReview;
assert.equal(coversSpec(review, task), false);
assert.equal(qcPassCoversCommit(review, 'abc1234', task), false);
assert.equal(qcPassCoversCommit({ ...review, specRevision: 2 }, 'def5678', task), false);
assert.equal(qcPassCoversCommit({ ...review, specRevision: 2 }, 'abc1234', task), true);
assert.match(buildAgentPrompt(task), /UP-1 red:/);
assert.doesNotMatch(buildAgentPrompt({ ...task, labels: ['tdd-exempt'] }), /UP-1 red:/);
console.log('Spec gate, QC revision and TDD runner prompt checks passed');
