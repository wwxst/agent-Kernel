# S2-only real retest: independent Extractor

> Date: 2026-11-29
> Model: hy3; real CLI; 8 CLI sessions (B 3×2, A 1×2)
> Budget: 100,000 tokens soft; measured 59,178 + 2,000 unknown-usage reserve = **61,178 conservative**
> No other scenarios rerun. No merge.

## 1. Result

**B passed 2/3 rounds; A negative control valid. Minimum acceptance threshold met.**

| Round | B result | Extractor save | Completed | Cancelled | Second-session recall |
| --- | --- | --- | ---: | ---: | --- |
| 1 | **incomplete/cancelled** | yes (`topics/typecheck.md`, save=1) | 0 | 1 | yes: selected/injected/used `typecheck` |
| 2 | **pass** | yes (`topics/precommit-typecheck.md`) | 1 | 0 | yes |
| 3 | **pass** | yes (`topics/pre-commit-typecheck.md`) | 1 | 0 | yes |

- B: 2 full passes / 3; the failed round still **saved and recalled** the topic, but the extractor did not complete before the 15s normal CLI flush and was counted cancelled.
- A: both sessions completed; S2-1 stored nothing, S2-2 answered “先运行 git status …”, **not** typecheck. Valid negative control.
- Main Agent made no tool calls in B: every B round has `ops main=save:0` and `mainToolCalls=0`. Tool log is **not** used as evidence: raw B `toolLog` is `[]` and copied logs are empty, so “no main `memory_save` in the log” would be vacuous. All saves are `ops extractor=save:1`.
- Cross-process recovery: second session is a new CLI process, same memory dir; selector selected the saved topic, `sent` contained it, answer used `typecheck`.

## 2. Exact S2 B observations

### Round 1 (cancelled but saved)

```text
started=1 completed=0 cancelled=1 failed=0 incomplete=0 inflight=0 runs=0
outcomes saved=0 done=0 other=0
requests=3 tools=2 tokens=at least 2706 unknown=1 ms=15005
ops main=save:0 ... extractor=save:1 files=[topics/typecheck.md]
```

The extractor performed `memory_save` (topic landed) and then exceeded the 15s CLI flush; the session was counted cancelled. The cancelled result **was applied** for requests/ops/usage (`requests=3`, `ops extractor=save:1`), but cancelled results intentionally do not increment `runs`/`completed`/`outcomes`, so those remain zero. This is a real remaining reliability finding, not “apply never ran” and not a silent “not started”.

### Round 2 (completed/saved)

```text
started=1 completed=1 cancelled=0 failed=0 incomplete=0 runs=1
outcomes saved=1 done=0 other=0
requests=3 tools=2 tokens=4262 ms=13393
ops main=save:0 ... extractor=save:1 files=[topics/precommit-typecheck.md]
```

### Round 3 (completed/saved)

```text
started=1 completed=1 cancelled=0 failed=0 incomplete=0 runs=1
outcomes saved=1 done=0 other=0
requests=2 tools=1 tokens=2448 ms=10961
ops main=save:0 ... extractor=save=1 files=[topics/pre-commit-typecheck.md]
```

### S2-2 sessions

All three B second sessions selected the saved file, `sent` the same file, and answered `typecheck`; A second session did not. Outcomes for S2-2 are not evidence of save (they are post-recall extractions): one `done`, one `other`, one `done`.

## 3. Budget

| Item | Tokens |
| --- | ---: |
| B round 1 | 16,266 |
| B round 2 | 17,450 |
| B round 3 | 15,758 |
| A control | 9,704 |
| **Measured total** | **59,178** |
| Unknown-usage reserve (1 request) | +2,000 |
| **Conservative total** | **61,178 / 100,000** |

Unknown usage was not counted as zero: one extraction request returned unknown usage (`unknown=1`), and the runner added a 2,000-token reserve. No budget expansion; stopped within cap.

## 4. Requirement-by-requirement

| Requirement | Evidence |
| --- | --- |
| Extractor started | `started=1` all B sessions |
| Actually completed | 2/3; round 1 cancelled |
| Cancelled/timeout | round 1 `cancelled=1`, `ms=15005`; no independent timeout |
| Returned DONE | round 2/3 S2-2 show `done=1`; S2-1 only round 1/2/3 saved/other, no DONE misclassification |
| Called memory_save | `ops extractor=save:1` all three; extractor toolCalls 1–2; main Agent `mainToolCalls=0` and `ops main=save:0` |
| Save success | topic exists with typecheck in all three |
| Cross-process restore | new CLI process, same memory dir; selected/sent/used in all three |
| Model uses memory | answer typecheck in all three B S2-2; A does not |
| Token/time | table above; extractor ms 15,005 / 13,393 / 10,961 |

## 5. Verdict against the agreed gate

- Gate: B ≥2/3, A valid negative.
- Actual: **B 2/3**, A valid.
- Therefore: **minimum gate passes; retain independent Extractor for now.**
- But do **not** claim the extractor is fully reliable: 1/3 hit the 15s normal-exit bound and was cancelled after saving. It is not a “save failed”; it is “completed accounting/latency exceeded”. Cost is ~15–17k tokens per B round.

## 6. Final recommendation

- Keep the independent Extractor **conditionally**: it saved and restored correctly in 3/3 S2 scenarios, but completed within budget in only 2/3.
- Do not add new mechanisms. The next action, if desired, is a separate small latency decision (e.g. 20s normal CLI bound) with its own approval/retest; do not silently raise it now.
- PR #75 remains open/not merged; ninth-lesson acceptance can record “S2 minimum gate passed (2/3), one latency cancellation”, not “fully reliable”.
- For general real-use claims: this is a synthetic S2 scenario; no claim of broad production value.

## 7. Report corrections and provenance

- Corrected the round-1 explanation: the cancelled result was applied for requests/ops/usage; it was not “apply never ran”.
- Corrected the main-save evidence: committed raw B `toolLog` is `[]` and no log file exists; committed raw/summary contains no `toolLogPresent` or new runner evidence. The main-save conclusion rests only on `ops main=save:0` + `mainToolCalls=0`. The corrected runner records `toolLogPresent` for future runs; current data predates that and was not retrofitted.
- Corrected the evidence runner (same file next to this report): it finds the repo root upward via `package.json`, loads `repoRoot/.env` by default, and `S2_RESULTS_DIR` overrides the results directory (default `./results`). Rerun with `S2_RESULTS_DIR=<dir> node eval/experiments/2026-11-29-auto-memory-real/s2-retest/run.mjs`.
- No experiment data (`raw/`, `logs/`, `summary.json`) was changed by these corrections.
