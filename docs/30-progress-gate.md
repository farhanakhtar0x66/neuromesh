# 30. The progress gate (F143)

What `temporal-claude` decides after Haiku's first turns, and why it no longer asks Laya. Measured on the owner's
history with no model call (F142's replay, 2026-11-28); not yet measured live.

## The question

The temporal cascade (F140) gives the whole request to Haiku 5.5 high under a turn cap, then decides: Haiku goes on,
or its edits are discarded and a stronger model solves the task in a clean room (F141). The first gate asked Laya
(F139) three questions about the probe's state text and Haiku's trajectory.

## What the replay found

Replayed: every past run made by Haiku or Sonnet alone with a hidden-check outcome and its stream log (139 runs: 54
on SWE-bench-Live, 85 on the easier suites), cut after N model calls. SWE-bench-Live runs were probed again on clones
of their repositories at the instances' base commits (`~/.neuromesh/swe-live/repos`, `--repos`).

- **Laya, uncalibrated, says "will not resolve" to almost everything.** At cutoff 4: every run escalated (139 of 139),
  cheap_will_resolve right on 34% (the share of cheap failures). Laya's calibration fits temperatures only, which
  never flips an answer, so calibrating would not change the routing.
- **Facts known before the run do not separate Haiku's passes from its failures** on SWE-bench-Live (37 Haiku runs,
  10 passes): request length, repository size, named and resolved names, coupling, the mechanical score: AUC 0.41
  to 0.57.
- **What Haiku has done does.** Whether it has changed a file through an edit tool by call N: AUC 0.74 at call 6,
  0.79 at call 8. By call 8, the runs with no edit resolved 1 of 18 and held 7 of the 8 failures on issues Opus alone
  resolves; the runs with an edit resolved 9 of 19, and their failures are mostly issues no model resolved. The
  eighth (a2a-python-414) had edited only a test file; every pass had edited the code. So test files (a tests/ or
  spec/ folder, test_*, *_test.*, *.test.*, *.spec.*, conftest.py, tests.py) do not count as progress.

Policies over the 59 tasks with every number known (Opus-equivalent units from F137's token fields, Haiku 1/6 of
Opus measured, Sonnet 1/2 assumed; escalations priced as a saved solo run of the solver, so the lean runner's own
effect is not in these numbers; all estimates):

| Policy | Resolved (solo Opus: 26) | Quota against solo Opus |
| --- | --- | --- |
| Laya's gate, cutoff 4 (F140 as built) | 13 of 14 on its 42 tasks | 90.5% |
| No edit by call 6, Opus | 28 | 90.8% |
| No edit by call 8, Opus, any file | 27 | 81.3% |
| **No edit to a non-test file by call 8, Opus** (shipped) | **28** | **82.9%** |
| No edit by call 10, Opus | 24 | 71.3% |

On SWE-bench-Live alone, call 8: 17 against 15 at 87.0% (any-file edits: 16 at 85.2%; escalating to Sonnet
instead, 14 against 15 at 46.2%).
On 15 to 20 issues a difference of one or two is noise; the saving is the finding, the quality is "the same".

## The rule

After the probe turn (8 model calls in `temporal-claude`):

- it ended on its own: the checks judge it (passing is kept; failing is repaired in the same session; nothing changed
  goes to the expert);
- it was capped and changed a file that is not a test through Edit, Write, MultiEdit or NotebookEdit: Haiku resumes its session for up
  to 40 more turns, and goes to the expert if the checks still fail;
- it was capped and changed nothing but tests: the cheap edits are discarded and Opus 5.5 medium solves it in a clean room
  through the lean runner, with F141's verified facts (`temporal.escalateTo: "senior"` sends it to Sonnet instead).

Laya is not asked; `--enable laya-gate` asks it as advice (`laya.decided` with `advisory: true`), which keeps
collecting its answers next to outcomes. The replay: `node evals/replay-temporal.ts --cutoff 8 --policy progress
--repos ~/.neuromesh/swe-live/repos`.

## Known limits

- Bash commands that write files are not counted as edits (Claude Code edits through its tools; the replay did not
  count them either).
- On the easier suites, 11 of 71 Haiku passes had not edited by call 8 (long explorations of a big repository); the
  gate escalates them: wasted quota, not lost quality.
- Tuned and judged on the same history; the live canary is the first out-of-sample check.
