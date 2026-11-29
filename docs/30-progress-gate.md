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

On Haiku's runs alone (115; `--cheap haiku`, the cheap model of both presets), call 8:

| Solver for a task Haiku has not started changing | Resolved against solo Opus | Quota against solo Opus |
| --- | --- | --- |
| Opus (`temporal-claude`) | 21 against 20 (42 tasks) | 79.2% |
| Sonnet (`temporal-sonnet`), Sonnet weighed 0.5 / 0.6 / 0.8 of Opus | 20 against 20 (38 tasks) | 43.3% / 47.9% / 57.1% |

Sonnet's quota weight is assumed, not measured, hence the range. Haiku's is measured as 5 to 7 times cheaper than
Opus on the plan's window (STATUS 23): with Opus as solver the routed policy uses 76.4% (Haiku 1/7), 79.2% (1/6), 83.1%
(1/5) and 88.9% (1/4) of solo Opus's quota, 21 against 20 resolved throughout. So with Opus as solver the saving is
real but modest: the escalated half pays a whole Opus run, and any further saving there has to come from the lean
runner (F136, not yet measured live) or from Sonnet as solver. Against Sonnet: in the 11-19 trials it resolved 0 of
the 3 issues that depend on cases the request only implies (Opus 3 of 3). The live comparison decides between them.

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

- Haiku edits through Claude Code's edit tools; Sonnet and Opus mostly through Bash (`python3 - <<EOF`, `sed -i`):
  Opus's pint run made 25 Bash calls and no Edit. The engine therefore also counts a file that existed at the base and
  is now modified, however it changed; a new file made by a command does not count (build and test artifacts). The
  replay sees only tool calls, so its Sonnet samples read as "no edit" more often than they were; the figures above
  hold for Haiku, the cheap model of `temporal-claude`.
- On the easier suites, 11 of 71 Haiku passes had not edited by call 8 (long explorations of a big repository); the
  gate escalates them: wasted quota, not lost quality.
- Tuned and judged on the same history; the live canary is the first out-of-sample check.

## Outside evidence (read 2026-11-28)

- Shi and Assunção, "Hard Issue, Weak Model, or Bad Run?" (arXiv 2611.08285): on SWE-bench Verified, trajectory-text
  failure predictors (AUROC 0.62 at 20 steps) add nothing once issue difficulty and model identity are known; in a
  repeated-run pilot, difficulty explained 53% of the variance in outcomes and run-to-run noise 42%. Read here: F143's
  "no edit by call 8" is most likely a difficulty signal, which is what decides whether Opus is needed; and single runs
  on 15 to 20 issues differ by noise, so the 4-issue canary is a smoke test, not a verdict.
- Cim, Topcu and Kandemir, "Termination Lag" (arXiv 2611.14960): in solved runs, Claude Haiku 5.5 spent a median 54% of
  its steps after its patch was already correct (mostly verifying); the patch broke afterwards in 1 to 8% of runs. A
  stopping rule needs a proxy for "the fix is in place"; on SWE-bench-Live the checks available while working pass on
  the seed already, so there is none yet. An open lever on the cheap path.
- A timeout cascade (arXiv 2611.24324) escalates a small model's run on failure or timeout; F143 escalates earlier, on
  no progress by a fixed call, which the history above supports for Haiku 5.5.

## Live checks, in order (when Claude Code is signed in)

Each step is cheap before the next costs more; stop at any surprise.

1. **Hook and accounting (Haiku, a few calls).** The paused run in the scratch repository, or any tiny repository with a
   noisy test: `NEUROMESH_ENABLE=lean-runner neuromesh run --preset solo-haiku "..."`. Pass: the Bash tool results in
   the stream log carry lean-run's shortened output, and the run record has F137's four token fields.
2. **Prefix reuse (Haiku, 4 calls).** The same one-line request twice within a minute, with and without
   `--exclude-dynamic-system-prompt-sections`: compare the first call's `cache_read_input_tokens`. In the saved runs the
   first call re-created about 9k of its 14k tokens and that was 11 to 19% of a run's quota units; if the flag turns
   most of it into reads across sessions, it becomes a feature for every Claude write turn.
   *Done 2026-11-29, without the flag's runs:* two lean Haiku runs on one tiny repository, 7 minutes apart. The second
   run's first call read 8,321 tokens from the cache and wrote 1,817 (the first: 0 read, 10,139 written). The fixed
   prefix is already shared across sessions; the per-run part (cwd, git status) is under 2k and would be written in
   the user message instead. The 9k re-creations in the saved runs were the cache expiring between runs far apart,
   which the flag cannot change. Dropped. The same pair found and fixed an F136 filter bug (indented code read as a
   progress bar, so a line vanished from `cat`'s output).
3. **The 4-issue canary on `temporal-claude`** (`~/.neuromesh/swe-live/subsets/canary4`): django-dbbackup-601 (the
   replay keeps it on Haiku), intelmq-2632, pint-2194 and molecule-4534 (the replay sends them to Opus). Pass: F143
   decides as the replay did, and resolved and quota are in line with solo Opus's runs on the same issues.
4. **The same 4 on `temporal-sonnet`**, for the solver comparison.
5. **all27 on the better of the two**, then `node evals/bench.ts --rollup` against swl-opus-1/2.

## Live results (2026-11-29, canary3: 601, intelmq-2632, pint-2194)

molecule-4534 left out: its gold grading took 422 to 593 s, at the eval's 10-minute limit. Quota in Opus-equivalent
units (F137's fields; Haiku 1/6 measured, Sonnet 1/2 assumed; estimates).

| | 601 | intelmq-2632 | pint-2194 | Resolved | Units |
| --- | --- | --- | --- | --- | --- |
| solo Opus (swl-opus-1/2) | pass, 64,822 | fail, 99,083 | pass, 271,108 | 2 of 3 | 435,013 |
| `temporal-claude` | pass, 9,719 (Haiku finished, 6 calls) | pass, 19,977 (Haiku edited by call 8, checks clean) | pass, 232,118 (no edit: Opus clean room) | 3 of 3 | 261,814 (60%) |
| `temporal-sonnet` | pass, 8,164 | pass, 28,478 | **fail**, 428,802 + unknown | 2 of 3 | 465,444 + unknown |

On pint under `temporal-sonnet`: Sonnet's clean room ran 46 minutes to its timeout and failed the checks; the fallback
to Opus stalled once (no output for 10 minutes; usage unknown, recorded as unknown), was retried, passed the checks
and failed the hidden tests. 89 minutes in all. Laya was not asked in either run (F143 gate; `laya: skipped`).

Read: Sonnet as solver missed pint again (it is one of `lost3`, the issues Sonnet failed and Opus solved under K6),
so `temporal-sonnet` cannot meet the bar (resolve at least as often as solo Opus) as it stands. `temporal-claude` is
the configuration for all27.

