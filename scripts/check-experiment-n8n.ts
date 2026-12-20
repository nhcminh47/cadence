import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildN8nWorkflowJson } from '../src/shared/agentCommands.ts';

Object.defineProperty(String.prototype, 'base64Encode', {
  configurable: true, value(this: string) { return Buffer.from(this, 'utf8').toString('base64'); },
});
type Node = {id:string;parameters:Record<string,string>};
function evaluate(node: Node, key: string, value: unknown, claim?: unknown) {
  const raw = node.parameters[key]; assert(raw.startsWith('={{') && raw.endsWith('}}'));
  // Execute only the fixture expressions checked into this project, never incoming text.
  const compiled = new Function('$json', '$execution', '$', `return (${raw.slice(3,-2)});`);
  return compiled(value, { id: '123' }, (name: string) => {
    assert.equal(name,'Claim Dispatched Task');
    return {item:{json:claim}};
  });
}
const publicTemplate: {nodes:Node[]} = JSON.parse(fs.readFileSync(new URL('../n8n-workflow.json',import.meta.url),'utf8'));
const normal = buildN8nWorkflowJson('http://localhost:3001') as {nodes:Node[]};
const enabled = buildN8nWorkflowJson('http://localhost:3001',{experimentWorker:true}) as {nodes:Node[]};
const fixture = { body:{ taskKey:'ABSMK-1',agentCli:'codex',workerCapability:'spoof',arm:'B' }};
assert.equal(JSON.parse(evaluate(normal.nodes[1],'jsonBody',fixture)).workerCapability,undefined);
assert.equal(JSON.parse(evaluate(publicTemplate.nodes[1],'jsonBody',fixture)).workerCapability,undefined);
const opted = JSON.parse(evaluate(enabled.nodes[1],'jsonBody',fixture));
assert.equal(opted.workerCapability,'experiment-v1');
assert.equal(opted.arm,undefined);
assert.equal(opted.workflowRunId,'n8n-123');

const claim = {
  prompt:'A safe baseline ` \' $(not-a-command)',
  agentCli:'codex',
  task:{key:'ABSMK-1', repoBranch:'x; not-a-command',lastAgentRun:{workflowRunId:'n8n-123'}},
  experimentWorker:{workflowRunId:'n8n-123',armConfig:{model:'model-a',promptAddendum:'quoted \' ` $\n\n'}},
};
const command = evaluate(enabled.nodes[3],'command',claim) as string;
const match = /^printf %s '([A-Za-z0-9+/]+={0,2})' \| cadence-run --experiment '([A-Za-z0-9+/]+={0,2})' codex ABSMK-1 ''$/.exec(command);
assert(match);
assert.equal(Buffer.from(match[1],'base64').toString(),claim.prompt);
assert.deepEqual(JSON.parse(Buffer.from(match[2],'base64').toString()),claim.experimentWorker);
assert.equal(evaluate(normal.nodes[3],'command',{...claim,experimentWorker:undefined}),
  `printf %s '${Buffer.from(claim.prompt).toString('base64')}' | cadence-run codex ABSMK-1`);
assert.equal(evaluate(publicTemplate.nodes[3],'command',claim),command);
const marker = 'CADENCE_EXPERIMENT={"workflowRunId":"n8n-123","mode":"fallback"}';
const valid = JSON.parse(evaluate(enabled.nodes[4],'jsonBody',{stdout:`hello\r\n${marker}\r\n`,code:0},claim));
assert.deepEqual(valid.experimentResult,{workflowRunId:'n8n-123',mode:'fallback'});
assert.equal(valid.experimentClaim,true);
assert.equal(valid.summary,'hello');
assert.equal(valid.workflowRunId,'n8n-123');
const missing = JSON.parse(evaluate(enabled.nodes[4],'jsonBody',{stdout:'ssh interrupted',code:1},claim));
assert.equal(missing.experimentResult,undefined);
assert.equal(missing.experimentClaim,true);
const forged = JSON.parse(evaluate(normal.nodes[4],'jsonBody',{stdout:marker,code:0},{...claim,experimentWorker:undefined}));
assert.equal(forged.experimentResult,undefined);
assert.equal(forged.experimentClaim,false);
const unknown = JSON.parse(evaluate(enabled.nodes[4],'jsonBody',{stdout:marker.replace('fallback','fake'),code:0},claim));
assert.equal(unknown.experimentResult,undefined);
console.log('PASS: opt-in, byte-safe SSH command and backward compatibility, callback marker with claim provenance');
