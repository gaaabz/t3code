# Gentle profiles in T3 Code

Expose pi-agent's `/gentle:profile(s)` inside T3 Code for Pi threads — profile selection routed through gentle-pi's desktop RPC, never reimplemented in T3 — and display the bound profile in the thread details panel, over the wire for web/desktop/mobile.

## Specs

- **S1**: User request (verbatim): «Quiero tener en t3 las opciones que se tienen en gentle-shell/gentle-ai desde pi-agent. Al menos la de poder seleccionar el perfil de gentle con el comando /gentle:profile que puedo ejecutar en pi agent. Explora las posibilidades y luego armamos el plan»
- **S2**: User request (verbatim): «quiero mostrar en el thread detail el profiles que se está usando de gentle-ai»
- **S3**: User constraint (verbatim): «Esta tarea se hará unicamente con odd, no ses gbz-factory» — pure ODD workflow; no gbz-factory gates, launchers, or builder chain drive this work.
- **S4**: Binding/profile state travels over the wire; clients never read `profiles.json` from local disk (remote/relay must work).
- **S5**: T3 never reimplements profile parsing/validation/switching authority. Only gentle-pi's desktop RPC is authoritative: `apply_profile { profile, mode: "default"|"session", confirmation? }`, `get_profile_binding`, `clear_profile_binding`, event `profile_applied`, service channel `gentle:desktop:profiles-service` (gentle-pi `lib/desktop-rpc-profiles.ts:12-40`, `lib/desktop-rpc-profile-binding.ts:22`).
- **S6**: Modes "session" (this session/thread) vs "default" (make default for new sessions) are explicit in the UI; a confirmation requested by gentle-pi is relayed exactly, never auto-confirmed.
- **S7**: RPC errors surface as actionable feedback: `unknown_profile` → offer profile-list refresh, `profile_apply_busy`, `profiles_unavailable`, `invalid_request`; the selector stays usable after an error.
- **S8**: Non-Pi provider threads don't offer the profile control (or explain why it's unavailable); all new user-facing copy lives in web and mobile translation files.
- **S9**: Display shows the bound profile, or an explicit "no profile / unavailable" state; after a successful apply the display updates immediately (event or fresh `get_profile_binding`), without reload or a new turn.
- **S10**: Desktop gets the same behavior via shared `packages/client-runtime`/contracts logic; mobile v1 is display-only parity via translations.

## Tasks

- T1 [S4,S5] Wire contracts in `packages/contracts`: profile list + per-thread binding as a sibling field on the thread entity in `orchestrationV2.ts` (not `ModelSelection.options`). Route: worker. Commit: —
- T2 [S5] provider-pi bridge: reach gentle-pi's `gentle:desktop:profiles-service` channel inside the `pi --mode rpc` child, forward binding state and `profile_applied` upward, carry apply/get/clear downward. Route: worker. Commit: —
- T3 [S4,S5,S6,S7] apps/server service surface: profile operations as Effect service methods, `profile_applied` serialized into client sync events. Route: worker. Commit: —
- T4 [S1,S2,S6,S7,S8,S9] Web UI: binding display + selector in `ThreadDetailsPanel.tsx` (explicit unavailable states, mode choice, error handling, i18n, non-Pi degradation). Route: worker. Commit: —
- T5 [S10] Desktop parity + mobile translations (display-only). Route: worker. Commit: —
- T6 Verification: `vp run check:changed`, integrated pass in a real client (`test-t3-app`) including remote/relay sanity. Commit: —

## Log

- **L1**: Initial request (verbatim, see S1). Exploration found gentle-pi's desktop RPC profile surface as the correct integration point; T3 launches Pi as `pi --mode rpc` (`packages/provider-pi/src/server/adapter.ts:566-585`) and injects an extension (`mcpInjection.ts`).
- **L2**: Additional request (verbatim, see S2).
- **L3**: User approved the plan to continue implementation: «Si, continua».
- **L4**: gbz-factory run started and then closed on explicit user instruction (S3): claims released, supervisor closed, profile `.gbz/` and `docs/lessons/` remain untracked in main checkout; `odd/evidence/gentle-profiles/contract.yaml` kept as evidence only. Its task slicing was absorbed into T1–T6 here.
- **L5**: Delivery choice recorded per standing instruction: `feature-branch-chain`; worktree `C:\projects\t3code-gentle-profiles` on branch `feat/gentle-profiles` (base `e8fa25a83b`, main dirty only with untracked session artifacts).
- **L6**: Ambiguity resolutions adopted: wire slot = sibling field on thread entity; profile list = host-side read of `profiles.json` by the server only if gentle-pi exposes no list RPC (T2 discovery decides); mobile v1 display-only; `profile_apply_busy` = actionable error with manual retry, no auto-queue; list refreshed when the selector opens.
- **L7**: Open discovery question for T2: how an in-process caller (T3's provider-pi adapter) reaches gentle-pi's desktop RPC transport from the spawned `pi --mode rpc` child — desktop RPC may exist only in gentle-shell desktop contexts; T3 may need its own extension bridge instead. No evidence yet either way.
