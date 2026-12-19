# Feature necessity follow-up (first to ninth lessons)

> Date: 2026-11-29
> Scope: code/test/audit evidence only; no paid model calls.
> Companion: `feature-audit.md`, `REPORT.md`, `POST-FIX.md`.

This is a classification of **evidence**, not a blanket keep/delete decision. “Uncovered” is not “useless”.

## 1. No production consumer

| Code path | Evidence | Classification |
| --- | --- | --- |
| `ToolHooks.preToolUse` block path | Production `createAgent` registers only post events; pre-block only tests | No production caller; keep only if a real permission/guard use is planned |
| `PostToolUseFailureContext.thrown` | No production consumer; tool-log does not read it | Dead data field; can remove or give a consumer |
| `ToolHooks.failureCount` | No CLI/TUI/result output | Unobservable; remove or surface if needed |
| `transientContextStats` | Only PR #75 branch/Core injection; main no caller | Branch-only; not a main feature |
| Memory `sentFiles` before PR fix | Branch-only; now observable | Keep for audit |

## 2. Duplicate/parallel implementations

- **CLI `createAgent()` vs `eval/run.mjs`**: two Agent assemblies; eval has only workspace tools and `DEFAULT_SYSTEM_PROMPT`, so CLI features (Todo/Subagent/Skills/AGENTS/Hooks/Memory/TUI) are not covered by v6. This is the main coverage gap; do not add a third assembly.
- **eval scenarios/compaction custom tools**: intentional seams, but not full CLI.
- **AgentStats vs MemoryStats**: separate ledgers by design; cost attribution is split, not duplicated logic.
- **Formatting**: CLI memory line and TUI summary both format stats; shared formatter where practical, but not a functional duplicate.

## 3. Test-only / not triggered in real evidence

- Background shell tasks: tests only; no real eval task.
- TUI multi-turn, `/reset`, Ctrl+C: tests only; memory eval used CLI single-run.
- Model network retries: CLI/eval max=0; TUI-only tests/config.
- Context overflow recovery: tests/compaction专项; no v6 main run.
- TodoWrite, Subagent, Skills, AGENTS.md: implemented/CLI-wired, but v6 eval did not assemble them; memory eval fixture had no skills/AGENTS and made 0 calls.
- Permission: not implemented (Full Access only); not “test-only”.
- Auto Extractor: has a real caller and real runs, but pre-fix 0 saves; post-fix deterministic only, S2 real retest pending.

## 4. Real development tasks to validate unobserved features (design only, not paid)

Do not prompt “call todo_write/subagent/skill”; give a normal task and observe whether the model chooses the feature. Use `AGENT_TOOL_LOG` and trace; compare enabled/disabled.

| Feature | Task shape | What counts as evidence |
| --- | --- | --- |
| TodoWrite | 4-file migration with ordering/dependency and a long horizon; no instruction to use Todo | `todo_write` appears naturally; plan quality/regression vs no-Todo control |
| Subagent | Independent investigation across two directories plus a small implementation; no instruction to delegate | `run_subagent` appears; result correctness/latency vs no-subagent |
| Skill Loading | Fixture has a matching `.agents/skills/<name>/SKILL.md`; task requires that skill’s procedure | `read .../SKILL.md` in tool log; output follows skill; no-skill control |
| AGENTS.md | Fixture AGENTS.md contains a non-obvious command/rule; task naturally depends on it | Behavior follows AGENTS; no-AGENTS control fails |
| Context Compact | Long multi-step task over a small window; no scripted compaction | compaction occurs; task outcome and token/time vs larger window |
| TUI | Real TTY multi-turn/reset/cancel | PTY test + human observation; no model if possible |

All need separate budget approval; no paid calls in this round.

## 5. Keep/simplify recommendation

- Keep: explicit Memory tools, storage/index, selector (with fallback), Run ID/role/tool metadata.
- Fix then retest: auto Extractor (S2 only, ≤100k proposed).
- Do not expand Todo/Subagent/Skills/AGENTS before natural-use evidence.
- Remove or wire: `thrown`, `failureCount`, `preToolUse` dead path.
- Do not merge PR #75 until S2 retest passes or scope is explicitly reduced.
