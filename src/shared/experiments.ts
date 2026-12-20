import type { AgentCliKind } from './types.ts';

export const ARMS = ['A', 'B'] as const;
export type Arm = (typeof ARMS)[number];
export type DevPhase = 'implement' | 'rework';

export interface ArmConfig {
  agentCli?: AgentCliKind;
  model?: string;
  promptAddendum?: string;
}

export interface ExperimentDraft {
  name: string;
  phase: DevPhase;
  arms: Record<Arm, ArmConfig>;
}

export interface Experiment extends ExperimentDraft {
  id: string;
  projectId: string;
  status: 'draft' | 'active' | 'stopped';
  createdAt: string;
  startedAt: string | null;
  stoppedAt: string | null;
}

export interface ExperimentStamp {
  experimentId?: string;
  arm?: Arm;
  fallback?: boolean;
}

export interface SampleStats {
  n: number;
  tickets: number;
  mean: number | null;
  median: number | null;
}

export interface Comparison {
  A: SampleStats;
  B: SampleStats;
  difference: number | null;
  ci95: [number, number] | null;
}

export const MEASURES = {
  tokensPerRun: 'Tokens / run',
  usdPerRun: 'USD / run',
  tokensPerDelivery: 'Tokens / delivered ticket',
  usdPerDelivery: 'USD / delivered ticket',
  firstPass: 'First-pass rate',
  rounds: 'Rework rounds / ticket',
  leadHours: 'Ready → Ready to Merge (h)',
  failed: 'Run failure rate',
};

export interface Cohort {
  tickets: Record<Arm, number>;
  warning: 'too few samples' | null;
  metrics: Record<keyof typeof MEASURES, Comparison>;
  reasons: { source: 'run' | 'finding'; reason: string; counts: Record<Arm, number>; share: Comparison }[];
}

export interface ExperimentResults {
  main: Cohort;
  revised: Cohort;
  fallbackRuns: Record<Arm, number>;
}
