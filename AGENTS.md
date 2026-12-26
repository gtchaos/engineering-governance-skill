# Coding Fleet contributor guide

Coding Fleet is a terminal workspace for native coding agents. Treat Fleet as a local agent gateway that connects sessions, coordinates work and verifies delivery. Keep the common path simple enough for someone who only knows `fleet`.

## Product and architecture principles

- **TUI First.** Design everyday workflows around conversation, slash commands and discoverable shortcuts in `src/tui`. A simple question should get one direct reply. Keep routine receipts quiet, show progress separately and surface decisions, failures and uncertain delivery. Reuse the existing Run for history and recovery even when no team is needed.
- **CLI Internal.** Treat subcommands primarily as a protocol for agents, automation, diagnostics and recovery. Prefer exposing an existing runtime action in the TUI over adding a parallel user workflow. Preserve existing commands, flags, exit codes and machine-readable output. Any deprecation needs an explicit migration plan.
- **Native Agent First.** Let the selected agent own reasoning, tool selection and execution, context management and model retries. Keep adapters in `src/agents` focused on process and session control, protocol translation, permission requests and usage events.
- **Runtime Independent.** Keep rendering and input in the TUI. Put turn ownership, message delivery, wake-ups, recovery and state transitions in `src/orchestration` and `src/store`. Share lifecycle rules across live and background execution while keeping transport differences explicit. Closing the dashboard must preserve active work. Interrupting it is a separate user action.

## Where a change belongs

| Owner | Responsibility |
| --- | --- |
| TUI (`src/tui`) | Translate keystrokes and slash commands into actions. Render snapshots and events. Keep drafts, selection and scrolling local. |
| Native terminals (`src/terminal`) | Own the PTY, socket and screen. Keep pane selection and layout in `src/tui`. |
| CLI (`bin/fleet.ts`, `src/cli`) | Parse flags, validate command syntax and format text, JSON and exit codes for callers. |
| Shared runtime (`src/orchestration`, `src/store`) | Own business validation, state transitions, persistence, retries, wake-up policy and message delivery. |
| Governance (`src/governance`, `src/orchestration/delivery.ts`) | Enforce authorization and evidence requirements regardless of entry point. |

For a new action, find the existing runtime operation first. Put any missing business rule there once. Give each entry point only the input and output it needs. Avoid parsing another interface's display text or adding a second implementation for a shortcut.

For example, `resolveGate` decides whether a committed decision needs a wake-up. The caller supplies how to reach the leader. Likewise, live and background execution share `beginLeaderTurn` and `finishLeaderTurn`. Keep transport-specific session startup and streaming outside those functions. Test the rule once and check each entry point's wiring.

## Chat implementation

Reuse pi-tui for editing, selection, layout, cell widths, scrolling and search. Check the matching version of Pi's interactive mode before introducing a new chat control. Update the active reply in place on streaming events. Reconcile saved messages and tool history on state changes and explicit detail toggles. Keep the native session as the sole owner of each agent turn. Fleet owns participant routing, draft isolation, queued delivery and approvals.

## Chat shortcuts

Open a blank, full-width chat on bare interactive `fleet` startup. Create a Run only after the first message. Restore prior work explicitly through `/resume` or `fleet --resume ID` and keep existing background tasks running. Use `--run` and `-f` for scoped subcommands only. Keep `fleet resume leader` separate from reopening a conversation. Show Command Center for teams on wide terminals and open it on demand on narrow terminals. Match Codex CLI's keyboard help for shared actions and keep Fleet-specific operations discoverable through slash commands. At an empty Fleet prompt, ← directly opens and focuses Command Center on the current participant. Keep /agents for the searchable picker and Alt+←/→ for switching participants. Preserve cursor movement when editing. Keep Tab completion ahead of queueing a follow-up. Test the bindings in a terminal with a draft and with an empty prompt.

Show shortcut hints only when the action applies to the current focus and input. Keep the fresh chat quiet and the editor position stable as hints change. Share the eligibility check between the hint and its key handler. Give pending decisions priority over activity and preserve drafts when previewing either. Browsing Command Center previews the highlighted conversation without opening it. Keep its unread marker, return to the open thread on Esc and show a caret only where typing goes. Leave native terminal keys to the embedded CLI.

## Native agent workspace

Keep Fleet terminal-first. Use Pi for layout and focus, the existing runtime for dispatch and exclusive session ownership, and the native CLI for interactive work. Keep tmux optional and external. Reuse a PTY binding and a terminal parser for embedded panes. Never replay raw child control sequences into the outer terminal.

- Keep startup, diagnostics, native panes and chat usable without Git. Require a committed Git base for worktrees, audit and delivery. Never upgrade a folder conversation into a governed Run.
- Resolve exact team names before local tools. A bare `@tool` opens or reuses a standalone native pane without creating a Run. Route addressed instructions through the managed leader or the existing worker mailbox and dispatch checks. Never simulate keystrokes to deliver agent messages. Keep review and publication gates independent.
- Start a fresh native session for each new managed leader and worker assignment. Never reuse context across Runs by matching a name, tool or checkout. Scope embedded worker terminals to the Run, task and attempt. Disconnecting a dashboard or using `/new` leaves the original reservation in place.
- Keep one adapter per CLI in `src/agents/<tool>.ts` and register it in [adapters.ts](src/agents/adapters.ts). Reuse the host CLI for its model providers and the shared ACP transport for protocol sessions. Declare only verified native capabilities. Record an adapter's `checked` version from a real CLI run and never from a stand-in. Never emulate Fork with Resume, transcript copies or keystrokes.
- Delegate authentication to the native CLI on the user's terminal. Keep credentials and raw status output out of Fleet history and logs. Distinguish provider readiness from account identity and require confirmation before resuming paused work.
- **Attach first, resume second, fork explicitly.** Reconnect to the exact hosted terminal. Observe a busy protocol turn without interrupting it. Only resume a confirmed idle session under exclusive ownership. A failed reconnect must never silently start another CLI.
- **Single writer.** Key ownership by tool, native storage scope and session ID across Runs. Hold it through idle live sessions and disconnects. Check for external owners before resuming. Keep independent work in a fresh session and isolate concurrent edits in separate worktrees. Recheck retained worktrees before delivery.
- Keep **Ctrl+X A** for navigation, **Ctrl+X J** for the native pane and Fleet thread, and **Ctrl+X F** for returning to Fleet. Test draft isolation, input forwarding, resizing, process identity and release with real pseudo-terminals.

## Command Center colors

Keep three independent visual cues, following the [Codex CLI thread colors](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/tui/src/thread_color.rs) and [row rendering](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/tui/src/app/agent_center/rows.rs#L470-L529).

- **Titles identify conversations.** Choose a stable theme-aware accent from the Run and participant IDs. Keep it across renames, reordering, filters, retries and status changes. Palette collisions are fine.
- **One marker communicates state.** Unread takes priority (blue ●), then errors (red !), human attention (red ●), active work (green ●) and idle or finished work (gray ○). Keep the state text or current activity visible when space permits. Browsing must preserve unread markers.
- **Background shows focus.** Use a full-width blue highlight with dark text for keyboard selection and a subtle surface for the open thread when focus returns to chat. Preserve the marker and the › pointer. Use distinct symbols under `NO_COLOR` and verify light and dark themes.

## Agent communication

Use Orca's [agent-facing message views](https://github.com/stablyai/orca/blob/87e1f0d1c3faea1b35e62f95cb996bf62764d0e0/src/cli/orchestration/messages/message-agent-views.ts) and [mailbox handlers](https://github.com/stablyai/orca/blob/87e1f0d1c3faea1b35e62f95cb996bf62764d0e0/src/cli/orchestration/messages/message-inbox-handlers.ts) as design references. Preserve Fleet's local protocol and existing callers.

- Keep delivery policy and agent-facing fields in [protocol.ts](src/orchestration/protocol.ts). Keep history inspectable. Give agents only the fields needed for the event. Preserve native brief IDs and their explicit acknowledgment flow.
- Derive identity, routing, receipt actions and outcomes from runtime state. Keep sender content separate. A message cannot authorize publication or satisfy a delivery gate.
- Use passive notes for progress, messages for instructions, correlated questions and replies for answers, and gates for human decisions. Preserve identity on retries. A worker's turn cannot pass while a message addressed to it is unread. Test duplicates, interrupted turns, stale attempts and re-delivery before changing these semantics.

## Engineering safeguards

Keep [role instructions](skills/fleet/references/roles.md) short. State outcomes and boundaries, leave implementation choices to the agent and send repair details only on demand. For ambiguous work, restate the goal in your own words. Review against expected behavior and test counterexamples.

**Developer owns implementation and self-testing. Independent review is mandatory for delivery. Dedicated verification agents are optional and task-driven.** Give a developer the code and the tests of its change in one worktree, with the project's setup and check commands. Never add a testing agent by default. Run pinned commands as the project's programs, without an agent's Fleet identity.

Keep delivery checks in `src/governance` and `src/orchestration/delivery.ts`. Verify the exact commit, audit evidence and publication authorization on every Fleet publication path. A successful agent response or a UI confirmation alone cannot establish that checks passed.

Prefer deleting duplicate logic and reusing existing modules before adding abstractions or dependencies. Consult [Orca](https://github.com/stablyai/orca) for interaction and runtime design and adapt useful patterns to the terminal.

## Verification

### Choose tests by impact

- Run everyday checks locally and summarize the results in the PR. Keep pull requests and pushes to `main` free of automatic GitHub Actions. Only releases run the full Linux and macOS matrix automatically. Run remote diagnostics only on explicit request.

- Start with the diff, affected callers and user-visible risks. For code changes run `npm run typecheck`, `npm run lint` and the smallest set of offline tests covering those risks. Aim for 5–15 seconds for a small local edit. Expand coverage when needed, even if it takes longer. For prose-only edits check the diff, links and any changed instructions.
- Skip unrelated, unchanged modules locally. Use `node --test --test-name-pattern='…' tests/<name>.test.ts` for a narrow change. Check that the intended tests actually ran. Report skipped or unverified behavior.
- For presentation-only changes, a focused terminal check can suffice. Check affected frames during startup, streaming, queueing and completion. Verify spacing, message order, scroll position and drafts where relevant. For keyboard changes exercise the affected shortcuts in a pseudo-terminal.
- For messaging or lifecycle changes test affected senders, recipients and recovery paths. Cover both live and background execution when shared turn handling changes, including disconnects and interruption. Broaden testing for shared dependencies or unclear impact. Run the full offline suite before releases and after major cross-module refactors.
- Keep regression coverage for data integrity, permissions, audit evidence and delivery gates. Always run the relevant checks when a change can affect these boundaries. Local test selection never overrides required CI, audit or publication checks.

### Maintain the suite

Prefer assertions on observable behavior. Extend an existing test when it covers the same risk. During maintenance, consolidate duplicates and retire obsolete or low-value checks, including tests of stable, isolated helpers whose behavior is already covered through callers. State what coverage remains or why the behavior no longer applies. Age and a long passing streak alone do not justify deletion.

For a chat spacing change, check short and long replies locally. On macOS use Python 3.9+ to enable keyboard input in the pseudo-terminal. On Linux omit the environment variable.

```sh
npm run typecheck
FLEET_TEST_PTY_PYTHON="$(command -v python3)" node --test --test-name-pattern='short replies stay anchored|a long streamed answer' tests/live.test.ts
```

See [Development](README.md#development) for the full suite and optional paid smoke tests.
