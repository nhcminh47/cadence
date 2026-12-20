import type { AcceptanceResult, Task, TaskReview } from './types.ts';

/**
 * The spec of a ticket, read from the Markdown its BA writes (docs/bots/prompts/ba.md):
 *
 *   ## Goal
 *   One sentence.
 *   ## Acceptance criteria
 *   AC-1. A testable criterion.
 *   AC-2. Another one.
 *   ## TDD
 *   Red: the failing test to write first. Green: the minimal change. Refactor: what to tidy.
 *
 * The server's spec gate (backlog -> ready), the QC acceptance check, the Dev runner's prompt and the
 * board all read it through parseSpec, so the format lives here only.
 */
export interface AcceptanceCriterion {
  /** "AC-1": stable once the ticket is Ready; QC reports against it. */
  id: string;
  text: string;
  /** "AC-3. (dropped) …": kept so the ids stay stable, but no longer checked. */
  dropped?: boolean;
}

export interface TicketSpec {
  goal: string;
  acceptance: AcceptanceCriterion[];
  tdd: { red: string; green: string; refactor: string };
  /** What the spec gate asks for and the spec lacks, in words a BA can act on. Empty when complete. */
  missing: string[];
}

const HEADING = /^#{2,3}\s+(.+?)\s*#*\s*$/;
/** "AC-1. text", "- AC-1: text", "**AC-1** text", "1. AC-1) text". */
const AC_LINE = /^\s*(?:[-*+]\s+|\d+[.)]\s+)?\**(AC-\d{1,3})\**\s*[.:)\-–]?\s*(.*)$/i;
/** "Red: …", "**Green**: …"; the keyword starts a word, so "stored:" is no Red. */
const TDD_PART = /(?<![a-z])\**(red|green|refactor)\**\s*:\s*\**\s*([\s\S]*?)(?=(?<![a-z])\**(?:red|green|refactor)\**\s*:|$)/gi;

function sections(markdown: string): Map<string, string> {
  const out = new Map<string, string>();
  let current: string | null = null;
  let lines: string[] = [];
  const flush = () => {
    if (current !== null && !out.has(current)) out.set(current, lines.join('\n').trim());
  };
  for (const line of markdown.split(/\r?\n/)) {
    const m = HEADING.exec(line);
    if (m) {
      flush();
      current = m[1].toLowerCase().replace(/[^a-z ]/g, '').trim();
      lines = [];
    } else if (current !== null) {
      lines.push(line);
    }
  }
  flush();
  return out;
}

const section = (all: Map<string, string>, ...names: string[]) => {
  for (const name of names) {
    const body = all.get(name);
    if (body !== undefined) return body;
  }
  return '';
};

export function parseAcceptance(body: string): AcceptanceCriterion[] {
  const criteria: AcceptanceCriterion[] = [];
  for (const line of body.split(/\r?\n/)) {
    const m = AC_LINE.exec(line);
    if (m) {
      criteria.push({ id: m[1].toUpperCase(), text: m[2].trim() });
    } else if (criteria.length > 0 && line.trim()) {
      // A wrapped line belongs to the criterion above it.
      const last = criteria[criteria.length - 1];
      last.text = `${last.text} ${line.trim()}`.trim();
    }
  }
  for (const c of criteria) if (/^\(dropped\)/i.test(c.text)) c.dropped = true;
  return criteria;
}

export function parseSpec(description: string): TicketSpec {
  const all = sections(description ?? '');
  const goal = section(all, 'goal');
  const acceptance = parseAcceptance(section(all, 'acceptance criteria', 'acceptance'));
  const tddBody = section(all, 'tdd').replace(/\s+/g, ' ');
  const tdd = { red: '', green: '', refactor: '' };
  for (const m of tddBody.matchAll(TDD_PART)) {
    const key = m[1].toLowerCase() as keyof typeof tdd;
    if (!tdd[key]) tdd[key] = m[2].replace(/^[\s*.;,-]+|[\s*;,-]+$/g, '').trim();
  }

  const missing: string[] = [];
  if (!goal) missing.push('a ## Goal section');
  if (acceptance.filter((c) => !c.dropped).length === 0) missing.push('acceptance criteria with ids under ## Acceptance criteria (AC-1. …)');
  const ids = acceptance.map((c) => c.id);
  const dupes = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
  if (dupes.length > 0) missing.push(`unique AC ids (repeated: ${dupes.join(', ')})`);
  const blank = acceptance.filter((c) => !c.text).map((c) => c.id);
  if (blank.length > 0) missing.push(`text for ${blank.join(', ')}`);
  if (!tdd.red) missing.push('a ## TDD section with Red: (the failing test to write first)');
  return { goal, acceptance, tdd, missing };
}

/** What the spec gate asks of a ticket before Ready; a tdd-exempt ticket needs no Red test. */
export function specGaps(description: string, labels: readonly string[]): string[] {
  const spec = parseSpec(description);
  return labels.includes('tdd-exempt') ? spec.missing.filter((m) => !m.includes('## TDD')) : spec.missing;
}

/** A criterion's text as compared across revisions: case and spacing do not count. */
const normalText = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase();

/** The AC ids and texts, compared to tell whether a spec changed after Ready. */
export const acceptanceSignature = (description: string) =>
  parseSpec(description)
    .acceptance.map((c) => `${c.id} ${normalText(c.text)}`)
    .join('\n');

/** Whether a review was recorded against the ticket's current spec revision: a QC pass covers only that one. */
export const coversSpec = (review: { specRevision?: number }, task: { specRevision?: number }) =>
  (review.specRevision ?? 1) === (task.specRevision ?? 1);

/** A passing audit and QC can be paired only at a known commit and the current QC revision. */
export function qcPassCoversCommit(qc: TaskReview | undefined, commitSha: string, task: Task): boolean {
  return !!commitSha && qc?.verdict === 'pass' && qc.commitSha === commitSha && coversSpec(qc, task);
}

/**
 * How a criterion stands against a QC review of an earlier revision: `unchanged` when QC saw the same
 * text (its result still describes it), `changed` when the text differs, is new, or was not kept.
 */
export function criterionSince(criterion: AcceptanceCriterion, result: AcceptanceResult | undefined): 'unchanged' | 'changed' {
  return result?.text !== undefined && normalText(result.text) === normalText(criterion.text) ? 'unchanged' : 'changed';
}

/** The criteria a QC pass has not shown passing: absent from its report, or reported failing. */
export function unmetCriteria(description: string, results: readonly AcceptanceResult[]): string[] {
  const passed = new Set(results.filter((r) => r.result === 'pass').map((r) => r.id.toUpperCase()));
  return parseSpec(description)
    .acceptance.filter((c) => !c.dropped)
    .map((c) => c.id)
    .filter((id) => !passed.has(id));
}
