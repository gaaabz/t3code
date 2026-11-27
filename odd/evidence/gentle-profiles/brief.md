# Gentle profiles in T3 Code

Source: prompt

## Request

«Quiero tener en t3 las opciones que se tienen en gentle-shell/gentle-ai desde pi-agent. Al menos la de poder seleccionar el perfil de gentle con el comando /gentle:profile que puedo ejecutar en pi agent.»

Additional request: «quiero mostrar en el thread detail el profiles que se está usando de gentle-ai».

User approved continuing to implementation: «Si, continua».

## Attachments

none

## Comments that change the request

- (human) «¿Puedes continuar?» → approved with «Si, continua» (continuation to implementation).

## Lessons that apply

none

## Goal

Expose gentle-pi's profile selection inside T3 Code: the user can pick a gentle profile for a Pi thread (equivalent of pi-agent's `/gentle:profile`) and see which gentle-ai profile the thread is using in the thread details panel. Apply/switch authority stays in gentle-pi via its desktop RPC; T3 never reimplements profile logic.

## Established facts (from prior exploration)

- gentle-pi (C:\Users\Gabo\.pi\agent\npm\node_modules\gentle-pi) exposes a desktop RPC:
  - `apply_profile { profile, mode: "default"|"session", confirmation? }` (lib/desktop-rpc-profiles.ts:12); error codes `profiles_unavailable`, `invalid_request`, `unknown_profile`, `profile_apply_busy`.
  - `get_profile_binding` / `clear_profile_binding` (lib/desktop-rpc-profile-binding.ts:22); event `profile_applied`; service channel `gentle:desktop:profiles-service`.
- T3 launches Pi as `pi --mode rpc` child (packages/provider-pi/src/server/adapter.ts:566-585; launch assembly packages/provider-pi/src/server/mcpInjection.ts:249) and injects its own extension (mcpExtensionSource.ts).
- Thread details panel: apps/web/src/components/chat/ThreadDetailsPanel.tsx; usage blob computed in apps/web/src/components/ChatView.tsx:4232-4237; wire slot candidates: `ModelSelection.options` or a sibling field on the thread entity (packages/contracts/src/modelSelection.ts:9-16, orchestrationV2.ts:502-512).
- The profiles list lives in pi configHome `profiles.json`.

## Scope

In:

- Discover/list gentle profiles available to a Pi thread.
- A way for the user to select a profile for the thread (the `/gentle:profile` equivalent), which calls gentle-pi's `apply_profile` RPC with the chosen mode, and surfaces its errors.
- Read the current profile binding per thread (`get_profile_binding`) and reflect `profile_applied` changes live.
- Show the active gentle profile in the thread details panel.
- Wire contract field so the binding state reaches web/desktop/mobile clients.

Out:

- Reimplementing profile parsing, validation, defaults, or switching authority in T3 (always delegated to gentle-pi RPC).
- Profile editing/creation UI (selecting existing profiles only).
- New gentle-pi features; if the RPC lacks a needed call (e.g. list profiles), that is a discovery risk to resolve first, not a scope add.
- Non-Pi providers (Codex, Claude Code, etc.): gentle-ai is Pi-specific.

## Acceptance criteria (observable behaviors)

1. Opening a Pi thread's details panel shows the gentle-ai profile currently bound to that thread, when one is bound; when gentle-pi exposes no binding or is unavailable, the panel shows an explicit "no profile / unavailable" state instead of hiding silently.
2. From the thread UI the user can open a profile selector listing the profiles gentle-pi reports as available.
3. Choosing a profile and confirming applies it via gentle-pi's `apply_profile` RPC with the selected mode ("default" or "session"); if gentle-pi requests a confirmation, T3 relays that confirmation flow.
4. After a successful apply, the details panel immediately shows the newly applied profile (via the `profile_applied` event or fresh `get_profile_binding`), without needing a page reload or new turn.
5. Errors from gentle-pi surface as actionable UI feedback: `unknown_profile` (stale list → refresh), `profile_apply_busy`, `profiles_unavailable`, `invalid_request`; the selector stays usable after an error.
6. The profile selection and its display work on both local sessions and remote/relay connections (binding metadata travels over the wire, not read from local disk by the client).
7. Desktop clients get the same behavior (shared logic in client-runtime/contracts; no web-only implementation).
8. The act of selecting a profile does not disrupt the running thread state (no checkpoint or turn loss beyond what `apply_profile` itself does).
9. i18n: all new user-facing copy exists in the web and mobile translation files, no hardcoded strings.
10. The apply flow degrades gracefully when the provider thread is not a Pi agent thread: the profile control is not offered (or explains why it is unavailable) rather than erroring.

## Risks / ambiguities

- No confirmed RPC for listing profiles: `apply_profile` and binding calls exist, but a "list available profiles" call must be verified against gentle-pi's actual surface (or read from `profiles.json` on the host — that would require a new server-side read path and a decision about who owns the list).
- Wire placement: `ModelSelection.options` vs a sibling field on the thread entity (orchestrationV2.ts:502-512) — needs a decision; profile binding is per-thread state, which suggests the thread entity, but binding may also change mid-thread via `profile_applied` events, requiring an event → client sync path.
- `mode: "default"` writes a persistent default (affects future threads), `mode: "session"` affects only this thread — the UI must make this distinction explicit or users will silently change their global default.
- Confirmation flow: `apply_profile` may require a confirmation token; relay this exactly rather than auto-confirming.
- `profile_apply_busy` semantics (concurrent apply) need a defined UI retry story.
- Caching/refresh of the profile list (stale lists after user edits `profiles.json` outside T3).
- Mobile parity: thread details panel equivalent on React Native needs a decision (display-only may be enough for v1).

## Affected surfaces

- packages/contracts — new wire slots for profile list/binding on the thread entity or ModelSelection; any RPC command contracts and event routing.
- packages/provider-pi — adapter/mcp injection: talk to gentle-pi's desktop RPC (`gentle:desktop:profiles-service`), forward binding state and `profile_applied` events upward; also confirm pi extension side of `/gentle:profile` availability under T3's injected extension.
- apps/server — thread entity wiring, event handling/serialization of profile changes, service method reachable by MCP tools/scheduled tasks per repo conventions.
- apps/web — ThreadDetailsPanel.tsx display (blob in ChatView.tsx:4232-4237), profile selector UX, error/confirmation surfaces, settings/command-palette entry points if applicable.
- apps/desktop — Electron shell passes through same web UI; IPC/permission parity for spawning/discussing gentle-pi RPC.
- apps/mobile — details-panel profile display (parity decision above); React Native translation files.
- i18n — apps/{web,mobile}/src/i18n/translations (`vp run i18n:generate` / `vp run i18n:check`).
- Docs — gentle-pi RPC surface notes if a maintainer-visible constraint emerges (e.g. authority stays in gentle-pi).
