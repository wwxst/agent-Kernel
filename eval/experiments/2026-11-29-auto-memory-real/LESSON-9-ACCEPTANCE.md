# Lesson 9 (Auto Memory) acceptance report

> Date: 2026-11-29
> Branch: `feat/auto-memory-2026-11-28`
> Model/evidence: real hy3 CLI; synthetic fixtures; no production user data
> PR #75: **open, not merged**

## 1. Accepted scope

The ninth lesson is accepted at the **minimum real-run gate**, not as a fully reliable automatic-memory product:

- Project-scoped memory directory, `MEMORY.md` index and topics.
- Main-Agent explicit `memory_save` / `memory_read` / `memory_list` / `memory_forget`.
- Cross-process (new CLI process) restore.
- Selector + transient request injection (never system prompt), ≤5 topics.
- Update, delete, re-save; deleted value does not resurrect.
- Independent post-Run Extractor with bounded steps/tokens/time, generation/revision/lock safety.
- Observability: started/completed/cancelled/failed/incomplete/inFlight/outcomes; main vs extractor ops; selected/sent files; requests/tokens/ms.

## 2. Real evidence

### Explicit / selector scenarios (pre-fix A/B, still valid)

| Scenario | A off | B on | Notes |
| --- | ---: | ---: | --- |
| S1 explicit remember + cross-session | 0/3 | 3/3 | main save, selection, injection, use |
| S3 update | 0/3 | 3/3 | same-topic update; one selector timeout |
| S4 forget + re-save | 0/3 | 2/2 complete rounds | deletion/re-save; one round incomplete by budget |
| S5 relevant selection vs distractor | 0/2 | 2/2 | target selected/sent; distractor not used |
| S6 no-memory control | 2/2 | 2/2 | no task regression; B cost higher |
| S2 auto extraction (pre-fix) | 0/1 | 0/1 | lifecycle race; no save |

### Post-fix S2 retest (this round)

- B 3 rounds × 2 sessions; A 1 round × 2 sessions.
- **B 2/3** complete passes; A negative valid.
- Round 1: extractor saved `topics/typecheck.md` but exceeded 15s normal flush, was counted cancelled. The cancelled result **was applied** for requests/ops/usage (`requests=3`, `ops extractor=save:1`), but cancelled work does not count runs/completed/outcomes; second session still selected/sent/used it.
- Rounds 2–3: `started=1 completed=1 runs=1 outcomes.saved=1`; second session selected/sent/used.
- Main Agent made no tool calls in B: `ops main=save:0` + `mainToolCalls=0`; all saves were `ops extractor=save:1`. Raw B `toolLog` is `[]` with no log file, so tool-log absence is not used as evidence.
- DONE classification: S2-2 has `done=1` in rounds 2/3; no DONE was misreported as saved.
- Cost: 59,178 measured + 2,000 unknown reserve = **61,178 / 100,000**; no expansion.

## 3. Acceptance decision

**Pass at minimum gate (B 2/3), with one recorded latency cancellation.**

- Keep the independent Extractor conditionally.
- Do **not** claim full reliability: 1/3 S2 rounds did not complete inside the 15s normal CLI bound, although the save landed and was recalled.
- Do **not** claim general production value from synthetic S2; this is a targeted feature test.

## 4. Residual risks / follow-ups

1. 15s normal CLI flush is still tight for real hy3 extractor (round 1 took 15,005ms). A separate latency decision/retest is required if we want 3/3 completion; do not silently increase.
2. A client ignoring abort can still complete a disk write already in flight; finalization stops late stats/ops, not the write.
3. Selector fallback is conservative; synonyms/paraphrases without shared tokens/2-grams can miss.
4. Todo/Subagent/Skills/AGENTS.md remain unvalidated in natural development tasks; do not infer value from unit tests.
5. PR #75 requires explicit merge authorization; no merge here.

## 5. Recommendation

- Ninth lesson: **conditional pass**, with the S2 reliability caveat.
- Keep explicit memory tools + selector/injection + independent Extractor (conditional).
- If the product wants a simpler alternative, the evidence supports comparing:
  - A: user-requested save by main Agent (already proven in S1);
  - B: main Agent autonomously saves during normal work (not yet tested);
  - C: current independent Extractor (2/3 complete, 3/3 saved/recalled).
- Do not add a second extraction mechanism or a new queue/loop.

## 6. Evidence

- S2 retest: `eval/experiments/2026-11-29-auto-memory-real/s2-retest/` (`RESULT.md`, `summary.json`, `raw/`, `logs/`).
- Full pre-fix A/B: `eval/experiments/2026-11-29-auto-memory-real/REPORT.md`, `raw/`.
- Root cause/fix: `POST-FIX.md`.
- Feature classification: `FEATURE-FOLLOWUP.md`.
