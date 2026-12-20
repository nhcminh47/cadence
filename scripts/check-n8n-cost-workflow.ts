import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildN8nWorkflowJson } from '../src/shared/agentCommands.ts';

const saved = JSON.parse(fs.readFileSync(new URL('../n8n-workflow.json', import.meta.url), 'utf8'));
const generated = buildN8nWorkflowJson('http://localhost:3001');
for (const workflow of [saved, generated]) {
  const nodes = workflow.nodes as { name: string; parameters: Record<string, unknown> }[];
  const webhook = nodes[0] as typeof nodes[number] & { webhookId?: string };
  assert.match(webhook.webhookId ?? '', /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.equal(webhook.parameters.path, 'cadence-dispatch');
  const claim = nodes.find((n) => n.name === 'Claim Dispatched Task');
  const completion = nodes.find((n) => String(n.parameters.url ?? '').endsWith('/api/v1/webhooks/n8n'));
  const gate = nodes.find((n) => n.name === 'Has Claimed Task?');
  assert.ok(claim && completion && gate);
  assert.match(String(claim.parameters.jsonBody), /costWorkerProtocol: "cadence-cost-v2"/);
  assert.match(String(completion.parameters.jsonBody), /lastAgentRun\?\.costClaimId/);
  assert.match(String(completion.parameters.jsonBody), /lastAgentRun\?\.workflowRunId/);
  assert.match(String(completion.parameters.jsonBody), /costWorkerProtocol: "cadence-cost-v2"/);
  assert.doesNotMatch(String(completion.parameters.jsonBody), /workerTokenId/);
  assert.equal((gate as typeof gate & { typeVersion: number }).typeVersion, 2);
  assert.deepEqual(gate.parameters.conditions, {
    options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 1 },
    conditions: [{
      id: 'cadence-claim-confirmed',
      leftValue: '={{ $json.claimed === true }}',
      rightValue: '',
      operator: { type: 'boolean', operation: 'true', singleValue: true },
    }],
    combinator: 'and',
  });
}
console.log('PASS checked-in and generated cost worker claim/finish protocol wiring');
