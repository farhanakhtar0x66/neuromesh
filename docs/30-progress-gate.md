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

## Live all23 on `temporal-claude`, first 10 issues (2026-11-29; paused at the 11th: Claude Code's sign-in was revoked)

`swl-temporal-all23-1`, Laya asked as advice (`--enable laya-gate`). Units as above (estimates).

| Issue | Hidden | Who finished | Units | Solo Opus | Haiku alone |
| --- | --- | --- | --- | --- | --- |
| django-dbbackup-601 | pass | Haiku (edited by call 8) | 17,201 | pass, 64,822 | pass |
| django-dbbackup-604 | fail | Haiku | 14,883 | fail, 63,071 | fail |
| QuantEcon-797 | fail | Haiku (finished in 6) | 18,265 | fail, 69,517 | fail |
| authlib-802 | fail | Haiku | 14,492 | fail, 88,774 | fail |
| backintime-2238 | pass | Haiku | 18,028 | not run | pass |
| Tuxemon-3068 | fail | lean Opus | 95,467 | fail, 71,052 | fail |
| a2a-python-414 | **fail** (1 of 2 target tests) | lean Opus | 96,120 | **pass**, 133,786 | fail |
| a2a-python-443 | **fail** (25 of 25 target tests; broke an existing one) | lean Opus | 117,394 | **pass**, 121,052 | pass |
| awslabs-mcp-1154 | fail | lean Opus | 134,601 | fail, 128,638 | fail |
| pycasbin-392 | pass | lean Opus | 132,878 | not run | pass |

On the 9 issues solo Opus ran: 1 resolved against 3, at 61.0% of its quota. Every loss is in the clean room: where
Haiku kept the work it did as well as solo Opus on every issue. On 3 of its 5 issues the lean Opus ran no test at all
(only the check, which on the two a2a issues is `compileall`, because their covering test files fail on the seed), and
failed all 3; it ran tests on the 2 it resolved. Solo Opus on a2a-443 ran the tests through the Docker wrapper and
updated the existing tests its new signature changed; on a2a-414 it ran none and still resolved it, so not running
tests does not explain everything. Two misses on 9 issues are within run-to-run noise (above), but they fall on the
one part the replay did not measure.

What the replay did not measure: F143's rule was chosen on Haiku runs made with the solo prompt (repository map
included) and priced its escalations as solo Opus runs. The temporal cascade gives both Haiku's probe and the
clean-room Opus F136's lean prompt (no map, the anti-waste skill, the output filter). pycasbin-392 fits that: Haiku
alone resolves it with the map; here Haiku had not edited by call 8 and the task went to Opus at about 6 times the
cost. F144 (`temporal-claude-full`) puts the solo prompt back for both, with F141's facts for the solver.

Laya's advice on the 10: escalate on every one (`escalate_opus` 7, `escalate_sonnet` 3; `auto` on 4), including the
Haiku passes; the first call timed out (5 s) on a sidecar idle for 7 hours, the rest answered in about 0.6 s.

## `temporal-claude-full` (F144) on the three issues in question (2026-11-29, `swl-tfull-3`)

| Issue | `temporal-claude` (lean) | `temporal-claude-full` | Solo Opus |
| --- | --- | --- | --- |
| a2a-python-414 | lean Opus, fail, 96,120 | Opus, **pass**, 145,394 | pass, 133,786 |
| a2a-python-443 | lean Opus, fail, 117,394 | Haiku (edited by call 8), fail, 20,844 | pass, 121,052 |
| pycasbin-392 | lean Opus, pass, 132,878 | Opus, pass, 156,061 | not run; Haiku alone passes |

With the solo prompt Opus resolved 414. On 443 Haiku broke the same existing test the lean Opus broke
(`test_build_populate_true_with_reference_task_ids`: the fix passes the new context to the task store everywhere,
where the reference fix leaves the request-context builder alone); only running that existing test file catches it.
With the map, Haiku still had not edited pycasbin by call 8. Opus with the solo prompt cost more than the lean one
(about 121k and 134k units after Haiku's probe, against 72k and 111k).

**The checks decide what an edit is worth.** 10 of the 23 issues have only `compileall` as their check while working
(their covering test files fail on the seed), and 3 of the 4 issues solo Opus resolves and Haiku alone does not are
among them. On those, F143's "edited: Haiku finishes" has nothing to judge Haiku's work by. Replayed offline at call 8
on 40 Haiku runs over 21 issues with a solo-Opus run: F143 as built 16.3 resolved against solo Opus's 15.7 at 75.3% of
its quota; never keeping Haiku when the checks are `compileall` only, 17.3 at 86.0%; keeping it there only when it
finished on its own, 16.3 at 79.8%. The gain is one run of one issue (443, the one that failed live), so it is not
adopted: a candidate, to be judged on issues it was not tuned on. In a real project the checks are its own test suite;
`compileall` alone is this eval's fallback.

## Three offline checks (2026-11-30, no Claude call; Laya is the local sidecar)

1. **Laya-gated `compileall` rule.** Keep Haiku on a `compileall`-only issue only when Laya says cheap_will_resolve
   true (auto) and has_implied_invariants false (auto). Uncalibrated Laya confirmed it on none of the 40 Haiku runs:
   it answers has_implied_invariants true (auto) on all of them. So the rule equals the plain ban: 17.3 resolved at
   86.0%, against F143 as built at 16.3 and 75.3%.
2. **Why the lean Opus missed a2a-414 and -443 (solo Opus resolved both).** (b) The output filter shortened nothing
   in either run. (c) No fresh-session reset: one session each (11 and 18 turns); the reset applies only to follow-up
   turns from the 22nd. (a) No instruction stopped it testing, but on 443 its one attempt to run code in the container
   failed (`ModuleNotFoundError: httpx` from a bare `python -c`); it concluded the environment lacked dependencies,
   checked with `compileall` (the task's check), saw it pass and stopped. Solo Opus met the same environment and found
   how to run pytest through the wrapper. On 414 the lean Opus ran nothing, and neither did solo Opus, which still
   resolved it; with the solo prompt (F144) Opus resolved it too. Nothing in the traces ties 414 to the filter or the
   reset.
3. **pycasbin-392.** Both live probes (lean and solo prompt) hit the call-8 cap with no edit, after reading 6 to 7
   files across the four enforcer variants. Laya was advice only and routed nothing. Haiku alone (swl-haiku-1, which
   resolved it) made its first edit at tool call 10: just past the cap.

## all23 on `temporal-claude-full` (2026-11-30 to 12-01, `swl-tfull-all23-1`, cap 8, Laya as advice)

Before it, an offline sweep of the cap on the 40 Haiku runs: 8 calls 16.3 resolved at 75.3% of solo Opus's quota; 10
calls 12.7 at 61.9%; 12 and 14 calls 11.0 at 53.5%. A later cap keeps more slow Haiku failures on Haiku; 8 stays.

Result: 10 of 23 resolved, no engine failure, 2 h 46 min. On the 18 issues solo Opus ran (swl-opus-1/2): **5 against
6**, at 75.3% of its quota (estimate). On the other 5, 5 resolved (Haiku alone: 5). Routes: Haiku kept 15, Opus took 8.
Against solo Opus: one gain (electrum-10172, Haiku), two losses: a2a-443 (Haiku kept it on its edit and broke an
existing test only `compileall` guards) and pint-2194 (Opus in the clean room passed 1 of 2 target tests; it resolved
pint in canary3 and swl-opus-1, so run noise). The subscription's weekly window went from 27% to 29% over the run; the
5-hour window reset during it (11% before, 18% after). QuantEcon-797 is recorded as a grading error (the grader was
stopped by a signal after printing SCORE 7/14, most likely the 10-minute limit in its last step); unresolved either way.

## Double dips and Laya's calibration (2026-12-01, offline, no Claude call)

**Haiku after call 8.** In `swl-tfull-all23-1` only one kept issue went past its 8-call probe: intelmq-2632, 6 more
calls and 10,422 units (0.49% of solo Opus's units on the 18 shared issues). Every other kept issue ended with the
probe and was judged by the checks. A cap of 14 to 16 calls or 2 failed check cycles after the first edit would change
no run, help no pass and hurt none. Tuxemon-3068's cost was not Haiku continuing: its probe hung after 3 model calls
until the 40-minute turn limit (49 minutes), was read as "finished without changing a file", and went to Opus. The
real double dip is the probe on the issues Opus then takes: 184,523 units on 9 of the 18 shared issues, 8.7% of solo
Opus's units.

**Laya, calibrated (out of fold).** Laya 0.5.6 calibrates by temperature scaling and histogram binning (`fit_binning`
wants 200 rows per bucket; the SWE-bench-Live history has 58 Haiku samples), both monotone maps of its probability, so
the best they can do is a threshold on it. Learned on all issues but one and scored on the one left out:

| Question | Progress gate | Calibrated Laya |
| --- | --- | --- |
| Rank Haiku's own outcome (58 samples), AUC | 0.72 (edited or finished by call 8) | 0.71 (cheap_will_resolve) |
| Keep or escalate, 48 samples with a solo-Opus run | 18.3 resolved vs 17.7 at 68.1% | 16.7 at 104.4% (alone); 16.3 at 91.6% (with the gate) |
| Sonnet or Opus for an escalation, 16 issues with both solo runs | always Opus: 6.7 resolved | 6.0 at 72.3% of always-Opus units (always Sonnet: 5.0 at 42.0%) |

Laya's raw scores rank about as well as the gate's single fact, but the threshold does not carry from one set of
issues to the next. The Sonnet split rests on 2 issues that need Opus (a2a-414, black-4720): too few to learn from, and
out of fold it loses 0.7 of an issue. Laya stays out of routing; its advice stays logged.

## Verdict for v0.4 (2026-12-01)

| | Decision | Evidence |
| --- | --- | --- |
| F143's call-8 progress gate | **Kept** | Offline 16.3 resolved against solo Opus's 15.7 at 75.3%; a later cap (10 to 14 calls) resolves 11.0 to 12.7. Live all23: 5 against 6 on the 18 shared issues at 75.3%. |
| F144 solo prompt (`temporal-claude-full`) | **Kept**, the temporal preset to use | The lean prompt lost a2a-414 and -443 where solo Opus resolved them; with the solo prompt Opus resolved 414. |
| F145 probe time limits | **Added** | Tuxemon-3068's probe hung 49 minutes and was read as finished; now 5 minutes wall clock, 2 without output, then `probe.timeout` and the clean room. |
| A cap on Haiku after it is kept | **Cut** | Only one kept issue in all23 went past its probe (6 calls, 0.49% of solo Opus's units); a cap of 14 to 16 calls changes no run. |
| Laya routing (F139) | **Cut** to opt-in research | Out of fold: 16.7 resolved at 104.4% alone, 16.3 at 91.6% with the gate, against the gate's 18.3 at 68.1%; the Sonnet split loses 0.7 of an issue. |
| A `compileall`-only ban on keeping Haiku | Not adopted, a candidate | +1 resolved offline (one issue, a2a-443) at about 11 points more quota. |

`cascade-claude` stays the default preset until `temporal-claude-full` has been used on real daily work and judged in
the usage log. Remaining open: the probe's 8 calls on issues Opus then takes (8.7% of solo Opus's units in all23).

