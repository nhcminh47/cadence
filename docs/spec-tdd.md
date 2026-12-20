# Spec-driven tickets and the spec & TDD gate

A ticket's spec is the Markdown in its description. The BA writes it, the Dev run builds against it, and QC checks it criterion by criterion. Cadence reads the spec with `parseSpec` (`src/shared/spec.ts`), so the server gate, the Dev runner's prompt, QC's check and the board's Review tab all go by the same format.

## The ticket format

```markdown
## Goal
One sentence.
## Use case
The flow it serves.
## Target files
src/basket.ts, src/basket.test.ts
## Acceptance criteria
AC-1. The total sums the lines.
AC-2. An empty basket shows 0.
## TDD
Red: a test that the total of two lines is their sum fails.
Green: sum the lines. Refactor: none.
```

- **AC ids are the contract.** QC reports a result for each id, and the Dev run maps each id to the test that proves it. After the ticket leaves the backlog the ids stay stable: never renumber, give a new criterion the next free number, and mark a dropped one `AC-3. (dropped) …` instead of deleting it. A dropped criterion is no longer checked.
- **`tdd-exempt`** (a run-mode label) marks a ticket no test can check, such as docs or config. It needs no `Red:`.

## The gate

The **Spec & TDD gate** is a project setting (Edit project). It is on for new regular projects and off for existing projects and the demo project. With it on:

- **Leaving the backlog** (usually to `ready`): an agent's API or MCP move is refused (409) unless the spec has a goal, at least one AC id, and a TDD `Red:` (or the ticket is `tdd-exempt`). The error says what is missing. The same holds for an agent that creates a ticket past the backlog.
- **A QC pass** (`cadence_add_review`, kind `qc`, verdict `pass`) must carry `acceptance: [{ id, result, test?, evidence? }]` with every AC id that is not dropped passing. Otherwise it is refused (400), naming the criteria not shown passing.
- **A QC pass** must also carry TDD evidence, unless the ticket is `tdd-exempt`: `tdd: { redCommit, command, redResult: "fail", greenResult: "pass", note? }`. Tests that pass at the red commit prove nothing, so such a pass is refused too.

The dashboard user is never gated. With the gate off, `acceptance` and `tdd` are still stored and shown when QC sends them.

## Test first: the red commit

The Dev run writes the failing test first and commits only the test files, with the subject `<KEY> red: <what the test checks>` (for example `CAD-12 red: the total sums the lines`). The code follows in a commit of its own. On rework, each round adds a red commit with a regression test per finding. The Dev runner's prompt asks for this on tickets with a TDD section that are not `tdd-exempt`.

- **The n8n worker** receives the Dev prompt and works on its usual branch. QC finds the newest ticket-specific red commit on that branch; no runner migration is required.
- **Bug Police** checks that the red commit touches only test files and that its tests check the acceptance criteria.
- **QC** runs the ticket's tests at the red commit, where they must fail for the missing behaviour rather than a broken setup, and at HEAD, where they must pass. It sends the result as `tdd`.

## Spec revisions

A ticket starts at spec revision 1. Each time its acceptance criteria change after it left the backlog, the revision goes up by one, and the activity feed says so ("Spec of CAD-12 changed after Ready"). An edit that keeps the criteria, such as a new use case line, is no new revision.

Every review records the revision it was made against (`task_reviews.spec_revision`), and a QC pass covers that revision only:

- **Ready to Merge** needs a QC pass of the ticket's current revision. A ticket already in Ready to Merge whose criteria change goes back to In Review, and QC is woken to check the new criteria (the audit still covers the code; a QC fail sends it to the Dev as usual). Moving it there yourself in the dashboard is not gated.
- **QC** sends the `specRevision` it read with its review. A pass made against a revision that changed while QC ran is refused, and so is a pass without `specRevision` on a ticket past revision 1 (an older QC client would otherwise have its check of the old criteria count for the new ones). At revision 1 there is nothing to confuse, so it may be left out.
- Each QC result per criterion keeps the criterion's text as QC checked it, so the board can tell which criteria changed since.
- Applying the additive Postgres migration counts existing tickets and reviews as revision 1, with no change to existing ticket status. Existing projects have the gate off until enabled; new projects have it on by default.

## Where it shows

- **Review tab** of a ticket: its criteria by id, each with its result and test from the latest QC review that reported them, and the spec revision when it is above 1. When that review is of an earlier revision, the panel says so: a criterion QC checked with the same text keeps its old result, marked with the revision it came from; a changed or new criterion shows *Needs QC*. Each QC review shows its TDD line: red failed, green passed, the red commit and the command.
