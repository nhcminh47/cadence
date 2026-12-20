import assert from 'node:assert/strict';
import {computeExperimentResults, experimentDraft, experimentResults, type ExperimentTicketData} from '../server/experimentReport.ts';
import type {Arm} from '../src/shared/experiments.ts';

const enroll = '2026-08-18T10:00:00Z';
const runAt = '2026-08-18T10:03:00Z';
const qcAt = '2026-08-18T10:05:00Z';
const base = (id: string, arm: Arm, arg: Partial<ExperimentTicketData> = {}): ExperimentTicketData => ({
  assignment: {taskId:id, arm, enrolledAt:enroll, specRevision:1},
  status:'done',
  attempts:[{runId:id+'-initial', fallback:false, finishedAt:runAt, outcome:'succeeded',
    inputTokens:arm === 'A' ? 120 : 130, cachedInputTokens:20, outputTokens:0, costUsd:0.5}],
  links:[{runId:id+'-initial', basis:'exact', share:1, finishedAt:runAt, succeededDev:true,
    inputTokens:arm === 'A' ? 120 : 130, cachedInputTokens:20, outputTokens:0, costUsd:0.5}],
  deliveryCoverageComplete:true,
  reviews:[
    {id:id+'-audit', kind:'audit', verdict:'pass', commitSha:'abc', createdAt:qcAt},
    {id:id+'-qc', kind:'qc', verdict:'pass', commitSha:'abc', specRevision:1, createdAt:qcAt},
  ],
  transitions:[],
  ...arg,
});
const many = (n: number) => Array.from({length:n}, (_, i) => [base('a'+i,'A'), base('b'+i,'B')]).flat();
assert.equal(computeExperimentResults('s',many(9)).main.metrics.tokensPerRun.difference,null);
const full = computeExperimentResults('s',many(10));
assert.equal(full.main.metrics.tokensPerRun.difference,10);
assert.deepEqual(full.main.metrics.tokensPerRun.ci95,[10,10]);
assert.deepEqual(computeExperimentResults('s',many(10).reverse()),full);
assert.equal(full.main.metrics.firstPass.A.mean,1);
assert.throws(() => computeExperimentResults('s',[base('same','A'),base('same','A')]),/Duplicate/);

// With an exact 25% co-reviewed share, include every Dev attempt including a fallback
// in delivery spend, but exclude both fallback and unconfirmed modes from model metrics.
const a = base('delivery','A');
a.attempts = [...a.attempts,
  {runId:'fallback', fallback:true, finishedAt:runAt, outcome:'succeeded', inputTokens:250, outputTokens:50, estCostUsd:1},
  {runId:'unconfirmed', finishedAt:runAt, outcome:'failed', inputTokens:80, outputTokens:20, costUsd:0},
];
a.links = [...a.links,
  {runId:'fallback', basis:'exact', share:1, finishedAt:runAt, inputTokens:250, outputTokens:50, estCostUsd:1},
  {runId:'unconfirmed', basis:'exact', share:1, finishedAt:runAt, inputTokens:80, outputTokens:20, costUsd:0},
  {runId:'co-review', basis:'exact', share:0.25, finishedAt:qcAt, inputTokens:400, costUsd:2},
  {runId:'estimate-only', basis:'estimate', share:1, finishedAt:qcAt, inputTokens:99999, costUsd:99},
  {runId:'old', basis:'exact', share:1, finishedAt:'2026-08-18T09:55:00Z', inputTokens:99999, costUsd:99},
];
const got = computeExperimentResults('s',[a]);
assert.equal(got.main.metrics.tokensPerRun.A.n,1);
assert.equal(got.main.metrics.tokensPerRun.A.mean,100);
assert.equal(got.main.metrics.tokensPerDelivery.A.mean,600);
assert.equal(got.main.metrics.usdPerDelivery.A.mean,2);
assert.equal(got.fallbackRuns.A,1);
const sampleWithoutLink = {...a, links:a.links.filter(r=>r.runId !== 'fallback')};
assert.equal(computeExperimentResults('s',[sampleWithoutLink]).main.metrics.tokensPerDelivery.A.n,0);
assert.equal(computeExperimentResults('s',[{...a,deliveryCoverageComplete:false}]).main.metrics.usdPerDelivery.A.n,0);
const noPrice = {...a, links:a.links.map(l=>l.runId === 'co-review' ? {...l,costUsd:undefined} : l)};
assert.equal(computeExperimentResults('s',[noPrice]).main.metrics.usdPerDelivery.A.n,0);
assert.equal(computeExperimentResults('s',[noPrice]).main.metrics.tokensPerDelivery.A.mean,600);

// Only proven same-commit, current-spec pairs pass. Pending does not mean failure.
const reshaped = {...a,specRevision:2};
assert.equal(computeExperimentResults('s',[reshaped]).revised.metrics.firstPass.A.n,0);
const mismatch = {...a, reviews:a.reviews.map(r=>r.kind === 'qc' ? {...r,commitSha:'other'} : r)};
assert.equal(computeExperimentResults('s',[mismatch]).main.metrics.firstPass.A.n,0);
const matched = {...reshaped,reviews:a.reviews.map(r=>r.kind === 'qc' ? {...r,specRevision:2} : r)};
assert.equal(computeExperimentResults('s',[matched]).revised.metrics.firstPass.A.mean,1);
const failed = {...a, reviews:[...a.reviews,{id:'fail',kind:'qc' as const,verdict:'fail' as const,
  specRevision:1,createdAt:'2026-08-18T10:05:01Z',findings:[{reason:'tests'}]}]};
assert.equal(computeExperimentResults('s',[failed]).main.metrics.firstPass.A.mean,0);
assert.equal(computeExperimentResults('s',[failed]).main.metrics.rounds.A.mean,1);
assert.equal(computeExperimentResults('s',[failed]).main.reasons[0].counts.A,1);
const onlyFallback = {...a, attempts:a.attempts.filter(r=>r.fallback === true), links:a.links.filter(r=>r.runId === 'fallback')};
assert.equal(computeExperimentResults('s',[onlyFallback]).main.metrics.tokensPerDelivery.A.mean,300);
assert.equal(computeExperimentResults('s',[onlyFallback]).main.metrics.tokensPerRun.A.n,0);
assert.equal(computeExperimentResults('s',[onlyFallback]).main.metrics.firstPass.A.n,0);
assert.equal(experimentDraft.safeParse({name:'valid',phase:'implement',arms:{A:{agentCli:'codex',model:'o3-mini'},B:{}}}).success,true);
assert.equal(experimentDraft.safeParse({name:'bad',phase:'implement',arms:{A:{model:'--help'},B:{}}}).success,false);
assert.equal(experimentDraft.safeParse({name:'bad',phase:'implement',arms:{A:{promptAddendum:'x\u0000'},B:{}}}).success,false);
let calls = 0;
assert.deepEqual(await experimentResults({async loadExperimentTickets(p,e) {
  calls++; assert.equal(p,'project-1'); assert.equal(e,'s'); return many(10);
}},'project-1','s'),full);
assert.equal(calls,1);
console.log('PASS experiment report: stable clustered bootstrap, fallback/coverage, QC/revision, cohort floor, validation and adapter');
