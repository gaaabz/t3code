Objective: T3 shows Pi + gentle-pi interactions in the UI the way it shows Claude Code's.
Branch: main (user works on main only). Delivery: work-unit commits; push and release are the user's call. Runner: `vp test run packages/provider-pi/src/server/adapter.test.ts -t "<name>"`, `vp run typecheck` in packages/provider-pi, `vp lint <files>`.

## Specs

- S1: User request (verbatim): «Quiero que revises bien la integración de pi y gentle-ai para que t3code tenga todo el soporte necesario para que en la UI se muestren las interacciones como debe ser, tal cual se muestran para claude code pero para pi y gentle-ai»
- S2: User decision (verbatim): «Implementa todos los puntos». The points are the audit findings below (orchestrator-authored, L2), numbered as presented to the user.
- S3 (point 1): gentle-pi custom-role messages with `display: true` other than `gentle-agents.result` are shown in the thread instead of dropped: job and monitor notices (exit code, output tail, monitor events), orchestrator messages, review preflight, exploration budget, stale notice. Hidden (`display: false`) messages stay hidden.
- S4 (point 2): a gentle-pi `notify` that arrives with no active turn is shown, not dropped.
- S5 (point 3): string-array widgets other than `gentle-agents` and `gentle-desktop-rpc` (for example the YOLO banner) are surfaced, not ignored.
- S6 (point 4): background jobs (`bash_background`, `monitor`, `job_stop`, `job_list`) show as background work with a lifecycle, not generic tool rows, and a running job counts as pending work for the session.
- S7 (point 5): a running Pi subagent can be stopped from the UI (`stopSubagent`), as Claude Code's can.
- S8 (point 6): the other subagent tools (`subagent_cancel`, `subagent_reply`, `subagent_send_message`, `subagent_status`, `subagent_result`) and the review and ODD tools get a readable presentation, and those acting on a task update its subagent row.
- S9 (point 7): Pi web search and fetch tools show as `web_search` items; file-changing tools beyond `edit` and `write` show as `file_change` with a diff when the result carries one.
- S10 (point 8): proposed plan with approval, usage limits, and prompt suggestions are implemented only where Pi or gentle-pi exposes the data over RPC; what is not exposed is reported as not feasible, with evidence, and nothing is faked.
- S11 (assumption): no behavior change for other providers; existing Pi behavior not named above keeps working (each touched existing behavior gets one test proving it still holds).

## Tasks

- T0 (S1): foreground `subagent_run` shows as a live subagent. Route: inline. Status: done, commit 50f7af35a1.
- T1 (S3-S5, S11): visible gentle-pi messages, out-of-turn notify, string widgets. Route: delegated (context backstop). Status: done (commit after 50f7af35a1: "feat(pi): show gentle-pi notices, idle notifications and text widgets"). Not shown: a custom message with no turn and no wake.
- T2 (S6-S7, S11): background jobs lifecycle and stopSubagent. Route: delegated (context backstop). Risk: item 4. Status: done (commit "feat(pi): track gentle-pi background jobs and stop subagents from the UI"). stopTask for jobs not implemented: no UI path uses it.
- T3 (S8-S10, S11): tool presentation, web/file items, point 8 feasibility. Route: delegated (context backstop). Status: done (commit "feat(pi): readable gentle-pi tool rows, web search items and usage-limit errors"). S10: plan approval and prompt suggestions not feasible (no Pi RPC event, no gentle-pi plan mode); usage windows moved to T4.
- T4 (S10): publish gentle-pi rate_limit windows (gentle-desktop-rpc widget frames) as usage limits. Route: delegated (same writer continued). Status: done (commit "feat(pi): report gentle-pi rate-limit windows as usage limits").

## Log

- L1: S1 and S2 verbatim, 2026-12-08.
- L2: Audit evidence (two read-only explorers, parent spot check of points 1-3): custom messages dropped at `packages/provider-pi/src/server/adapter.ts` `message_start`/`message_end` (only `emitGentleAgentResult` matches); `notify` returns when `turn === null`; non-dialog extension UI updates fall to `Ignoring pi extension UI update.`. gentle-pi 5.2.1 lives at `C:\Users\Gabo\.pi\agent\npm\node_modules\gentle-pi` (read-only reference; never edit).
- L3: Units share `adapter.ts`, so writers run one after another, never in parallel. Forecast is well past 400 changed lines; delivery strategy is asked only when the user wants to publish.
- L4: T1-T4 written by sequential delegated writers and spot-checked by the parent. Adapter tests: 209 passed, 8 failed (the known Windows `restores a legacy checkpoint` failures). Stop control enabled for driver `pi` in `apps/web/src/components/chat/ThreadRelationshipsControl.tsx` and `apps/server/src/orchestration-v2/Orchestrator.ts` (parent, inline). Not done: real-client pass; `vp run check:changed`; push and release.
- L5: Independent verifier (risk item 4): no severe defect. Two stop defects fixed in 85b51d52a4 (Stop was a silent no-op for non-gentle Pi subagents; stop ran outside the event permit). Open follow-ups, not fixed: a background job that never exits holds the session until Stop or process exit; the out-of-turn notify status is never cleared; `usage_limit` matching on bare "429"/"quota" is loose; a job missing from `job_list` is marked failed.
