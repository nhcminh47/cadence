import type { BotRole, EpicState, RunPhase, TaskStatus } from './types.ts';
import type { Forecast } from './forecast.ts';

export interface EpicSpend {
  runs: number;
  /** Uncached input plus output, according to each exact share. */
  tokens: number;
  usd: number;
  unpricedRuns: number;
}

export interface EpicReport {
  epic: { id: string; key: string; title: string; epicState?: EpicState };
  points: { total: number; delivered: number; inProgress: number; remaining: number; unestimated: number; stories: number; deliveredStories: number };
  spent: EpicSpend & {
    byPhase: (EpicSpend & { phase: RunPhase | 'unknown' })[];
    fixTokenShare: number | null;
    estimated: EpicSpend;
  };
  reworkedStories: { count: number; reviewed: number; share: number | null };
  failures: { reason: string; label: string; count: number }[];
  costPerPoint: { source: 'epic' | 'project' | null; stories: number; tokens: number | null; usd: number | null };
  limits: { epicTokens: number | null; epicUsd: number | null } | null;
  forecast: (Forecast & { share: number; historyDays: number; deliveryDays: number; unestimatedStories: number }) | null;
  forecastReason?: string;
  historyObservedFrom: string | null;
  flow: { status: TaskStatus; medianMs: number; stays: number }[];
  stories?: {
    id: string; key: string; title: string; status: TaskStatus; storyPoints: number;
    tokens: number; usd: number; unpricedRuns: number; reworkRounds: number | null;
    /** Recorded delivery within the observation window, never reconstructed from current status. */
    completedAt: string | null;
  }[];
  /** Cumulative observed deliveries. Historical scope and estimates are not inferred. */
  deliveries?: { day: string; delivered: number }[];
}

export interface ProjectOverhead extends EpicSpend {
  byRole: (EpicSpend & { role: BotRole | 'dev' })[];
}
