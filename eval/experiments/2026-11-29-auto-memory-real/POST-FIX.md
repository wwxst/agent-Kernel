# Post-fix report: auto-extraction lifecycle and Selector fallback

> Date: 2026-11-29
> Base evidence commit: `00b1f5b` (real pre-fix A/B)
> Fix commits: `6776813`, `dbfb8c0`
> No paid model calls in this round. All verification is deterministic/offline.

## 1. Root cause of S2

The real S2 B failure was a **lifecycle/accounting race**, not a wrong extractor prompt:

- Pre-fix `MemorySession.flush(timeoutMs)` on timeout called `abortExtraction()` and immediately `break`/returned while the async extraction promise was still running.
- `MemoryExtractor.run` starts the model work, but the session only records a run in `applyExtractionResult()`, which was reached **after** `extractor.run()` resolved.
- In the real single-run CLI the exit path waited only 3s, then printed the `[memory]` line and exited. The aborted extractor did not reach `applyExtractionResult()` before process exit.
- There was no synchronous `started` counter, so the real log showed `extraction runs=0 skipped=0`, memory dir only `MEMORY.md`, no topic. This matched the observed S2 B output exactly.

Deterministic reproduction (new tests, red against old source, green after fix):

- A fake extractor that resolves after 3s + old `flush(1000)` showed `started` invisible / no completed apply.
- A fake CLI extractor delayed 4s (longer than the old 3s) now completes before exit and saves `topics/commit-typecheck.md`; memory line shows `runs=1 started=1 completed=1`.
- The old code path is also directly visible in the pre-fix `flush` loop (abort then break, no await).

**Distinction now explicit:** started / completed / cancelled / failed / incomplete / inFlight / skipped+reason. An aborted or incomplete task is no longer reported as “runs=0, skipped=0”.

## 2. Fix

### Lifecycle

- `started` increments synchronously before async work.
- `completed` counts a result that was applied (including a prompt-skip); `runs` remains completed non-skipped model runs.
- `cancelled` is counted once per task; cancelled results may record requests/usage/ops, but not `runs/completed/failed`.
- `failed` is real non-cancel failure.
- On flush timeout: abort, wait a bounded **1.5s grace**, apply any cancelled result (usage/ops), then `incomplete` + finalize if still unresolved.
- Exit budgets:
  - normal single-run CLI: **15s**;
  - TUI `/exit`: **5s**;
  - `/reset`: **2s**;
  - Ctrl+C/cancel: `flush(0)` = abort + 1.5s bounded grace, not a 60s blanket.
- Queued/coalesced journals are counted as `coalesced` when overwritten or dropped on abort/reset; they no longer disappear with `skipped=0`.
- `skipReasons` and `skipped` are cumulative and coherent across `/reset`.
- `finalized` suppresses late stats/ops after grace expiry/reset; a client that ignores abort can still complete a disk write already in flight — that limitation is explicit.
- Generation, revision, locks, safety checks and delete semantics are unchanged.

### Selector

- Normal model selection remains primary; no deletion, no blind timeout increase.
- On timeout/HTTP error/invalid JSON, a deterministic lexical fallback runs:
  - Latin words ≥3 chars minus English stopwords; CJK 2-grams;
  - candidate name + description + **basename** (not `topics/` prefix);
  - requires ≥2 meaningful shared tokens or one distinctive ≥5-char token;
  - dedupes headers, ≤5, respects already-surfaced;
  - `source="fallback"`, `fallbackSelections` stat; no extra model call.
- If no meaningful overlap, returns empty rather than injecting unrelated memory.

## 3. Verification

- `npm run check`: **967 tests, 949 pass, 0 fail, 18 skipped**.
- focused memory/CLI/transient/tool-log: **241 tests, 237 pass, 0 fail, 4 skipped**.
- architecture: 36 source files / 105 deps pass.
- eval:check 22/22; eval:scenarios 3/3.
- Independent review: 3 rounds; final verdict **Ship**, no blocking/important findings.
  - Test-only gaps noted: cancelled-result ops not separately asserted; no TUI delayed-exit/reset counter test.

## 4. S2-only real retest budget (requires new authorization)

Do **not** rerun all six scenarios; they already passed/failed as recorded. Retest only S2:
- B 3 rounds × 2 sessions = 6 CLI sessions;
- A 1 round × 2 sessions = 2 control sessions (only to confirm baseline);
- 8 CLI processes; estimated ~60–90k tokens (previous S2 B ~5.6k main/request; completed extractor adds a request);
- **cap 100,000 tokens**, stop before new session near cap; unknown usage not zero;
- acceptance:
  - after S2-1, a topic containing `typecheck` exists;
  - S2-2 answer contains `typecheck`;
  - `[memory]` shows `started=1 completed=1 runs=1`, no failed/cancelled/incomplete;
  - B passes ≥2/3; A remains 0;
  - no tool failure/secret.
- If extractor returns DONE without saving, classify auto-extraction as no-value and recommend default-off/simplify.

## 5. PR #75 status

Still open, **not merged**. Pre-fix real evidence showed explicit memory/selection works and auto extraction failed. Post-fix deterministic tests show the lifecycle race is fixed, but the fix has **no real-model S2 retest yet**. Therefore:
- do not merge as complete Auto Memory until S2 retest passes (or scope is reduced to explicit memory + selection);
- do not claim the fix is validated on real hy3.
