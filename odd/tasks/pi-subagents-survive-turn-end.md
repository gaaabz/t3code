Objective: T3 stops cutting the Pi process while gentle-pi subagents run, and never leaves an in-flight subagent looking alive after its process died.
Branch: fix/pi-subagents-survive-turn-end (from feat/gentle-profiles-switcher). Delivery: work-unit commits. Runner: `vp test run <files>`, `vp run check:changed`.

## Specs

- S1: User report (verbatim): «ya me ha pasado varias veces que se despliegan subagentes y se mueren inmediatamente en pi desde t3code. "Pasó esto: el primer writer murió al instante, con 0 turnos y 0 llamadas a herramientas, porque se cortó el proceso padre. No hizo nada, no dejó ningún cambio en el árbol y yo no me enteré, así que asumí que seguía corriendo."»
- S2: User decision (verbatim choice): «Arreglar el lado T3 ahora, luego release».
- S3 (evidence, L3): T3 counts only `pendingWake` and `piAsyncRuns` as pending background work (`packages/provider-pi/src/server/adapter.ts:4095`); gentle-pi tasks live in `piGentleAgentTasks` (`:724`) and are not counted, while the adapter declares `backgroundTasksEndWithProcess: true` (`:4073`). Fix: a gentle-pi task that is not terminal counts as pending background work, for the whole session (`hasPendingBackgroundWork`) and per thread (`hasPendingBackgroundWorkForThread`), so the turn ending or the idle release does not end the Pi process while it runs.
- S4 (assumption, L3): if the Pi process ends anyway with gentle-pi tasks in flight (user Stop, reload, crash, server shutdown), T3 settles every tracked non-terminal task as failed with an explicit reason, so the subagent row and its child thread stop showing "running" forever (`docs/internals/03_providers.md` "Work outliving a turn": every process end settles open subagents).
- S5 (assumption, L3): a task that never settles must not pin the process forever: only non-terminal tasks count, and a task becomes terminal through gentle-pi's own result or stall timeout, or through S4.
- S6 (assumption, L3): no behavior change for other providers or for Pi threads with no gentle-pi tasks.

## Tasks

- T1 (S3-S6): Pi adapter counts non-terminal gentle-pi tasks as pending background work and settles them as failed with a reason when the process ends; tests; docs only if a documented constraint changed. Route: gentle-ai-worker, finished inline after the worker was interrupted. Risk: item 4 (process lifecycle and teardown races). Status: done (the commit that adds L4)

## Log

- L1: user report quoted in S1, and the thread where it happened: `DEV-2775 186-dev-2775-customer-property-geo` (Pi, `claude-bridge/claude-sonnet-5-5`, created by MCP launch).
- L2: S2.
- L3: Evidence (orchestrator findings, not user-stated). Task record `mxf6zgn6-1-i64m` in the gentle-pi tasks directory: mode background, created 2026-12-08T21:09:12.066Z, 0 turns, 0 tool calls, error "interrupted: parent process terminated while task was in flight", reconciled 22:42:10.871Z. Thread run 1 completed 21:09:16.894Z (4.8 s after the spawn); run 2 started 22:42:13.426Z (2.5 s after the reconcile). Reading: the Pi process ended with the turn, killing the child before its first turn; the next user message restarted Pi and gentle-pi reconciled the stored task. A second record (`mxf5serx-1-nrkf`, 20:35:43 to 20:39:51) fits the same pattern. Unconfirmed: the exact teardown action; T3 logs for that window do not exist (the Pi event log is off). Rejected: idle release (30 min) and child-own failure (no "pi exited with code" in any record).
- L4: User (2026-12-08): «arregla lo de pi». Correction to L3: gentle-pi saves a background task only at launch and at finish, so `0 turns` does not prove an instant death, and the rejected idle release (30 min after the turn, with no pending work reported) is the likely cause for `mxf6zgn6-1-i64m`. The 4-minute record `mxf5serx-1-nrkf` is not explained by it. Checks: Pi adapter tests 178 passed, 8 failed; the same 8 `restores a legacy checkpoint` Windows path failures exist without this change. provider-pi typecheck has no errors.
