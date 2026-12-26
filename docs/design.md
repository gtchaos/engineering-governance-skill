# How Coding Fleet works

[Overview](../README.md) · [User guide](guide.md) · [Developer setup](development.md)

Fleet connects the coding agents already on your machine. Each agent manages its own model, tools and conversation. Fleet coordinates their work and checks what they plan to publish.

![Fleet's terminal and CLI share a runtime that coordinates native agents and checks the integrated commit before publication.](images/architecture.svg)

## Who does what?

| Part | Responsibility |
| --- | --- |
| [Terminal UI](../src/tui) | Shows conversations, progress and decisions. Pi handles editing, selection, scrolling and layout. The [dashboard](../src/tui/dashboard.ts) connects views to the [Run monitor](../src/orchestration/run-monitor.ts). |
| [Command line](../bin/fleet.ts) | Lets agents and scripts request the same actions and read results as JSON. |
| [Shared runtime](../src/orchestration) | Assigns worktrees, delivers messages, tracks sessions and enforces delivery rules. |
| [Agent adapters](../src/agents) | Start or resume native agents and translate requests and progress updates. |

Both interfaces use the same rules. For example, answering a question in chat and answering it from a script record the same decision. Only the first valid answer counts.

## One checkout bug, two workers

Suppose clicking **Pay** twice creates two orders. If you ask why, the leader can simply explain. If you ask for a fix, it can split the work.

1. **Plan.** The leader assigns the API and button to different workers. Fleet checks which files each can change. Tasks that write the same files need an explicit order.
2. **Work in parallel.** Each worker gets a separate Git checkout, called a **worktree**. The API worker handles repeated payment requests while the UI worker disables the button.
3. **Integrate.** The leader brings the changes together. A test that needs both fixes waits until both commits are integrated.

Worktrees separate edits. They still share the machine, credentials and Git history. Use trusted repositories and [appropriate permissions](guide.md#permissions).

## What survives when you leave?

Repositories share Run records across worktrees under `fleet-node/` in Git’s common directory. Other folders use `~/.coding-fleet/workspaces/<path-hash>/`, keyed by the real directory path. Fleet also looks there after `git init`. A chat started without a base commit stays a chat. Managed agents can continue after the dashboard closes.

A [terminal host](../src/terminal/host.ts) keeps the CLI and screen alive in memory. Standalone terminals belong to a checkout. Embedded workers belong to one task attempt in one Run. Closing Fleet disconnects the window and leaves the worker reserved. Only one window can reconnect at a time. A reboot ends the process.

The process that starts an agent keeps its time limit and reads its stop request. If that process is killed, a small [guard](../src/agents/guard.ts) takes over both, so `fleet stop` still ends the agent and the limit still applies. The attempt then waits for `fleet recover` like any other that ended without reporting.

A busy worker can read a new instruction later because Fleet saves it in an [inbox](../src/orchestration/protocol.ts). If the worker exits before confirming it, Fleet can deliver it again. The recipient checks what already happened before repeating an action.

To continue a stopped task, Fleet checks the native session ID. If it cannot confirm the session, it pauses for inspection. A handoff copies the changes allowed for that task to a new worktree and keeps the original checkout intact.

## Who controls a session?

Fleet allows multiple observers and [one local writer](../src/orchestration/session.ts) per tool, storage location and native session ID. An idle live leader still owns its session. Closing a pane disconnects the viewer. Exiting the CLI releases control.

Each [CLI adapter](../src/agents/adapters.ts) declares its own interactive capabilities. Pi hosts providers such as DeepSeek and MiniMax. ACP sessions use the server’s advertised recovery method. A native fork creates a separate session and worktree without copying Fleet tasks, checks, review results or publication grants.

External programs can bypass this lock. Before resuming, Fleet checks known CLI resume arguments and consults [Claude’s session list](https://code.claude.com/docs/en/agent-view) when local session records are available. Another machine or a later in-app session switch can escape detection.

## Why check the commit again?

Imagine the reviewer approved commit **A**. A worker then changes the retry logic, creating **B**. The tests and review covered **A**. The last edit still needs checking.

A developer writes the change and its tests in one worktree and runs them there. That finds problems early, and it is the developer's own account of its work. Fleet does not take it as evidence. A dedicated verification task is optional and the leader adds one when the work needs it.

Fleet [checks the integrated commit](../src/governance/audit.ts) against the project's required commands and independent review. The commands run in a checkout Fleet creates for that commit, after any setup the project pins, such as installing dependencies. They run as the project's own programs, without the identity Fleet gives an agent, so a project that itself runs Fleet is not mistaken for a participant. When a verification task already passed the same commands on the same commit, the audit uses that result. Protected changes also require an approval record. A change in a retained worker checkout or a task file on the checked-out integration branch invalidates the audit at the gate. Before [publishing](../src/orchestration/delivery.ts), Fleet verifies that the evidence still matches the commit and that publication is authorized. See [how to open a draft PR](guide.md#open-a-pull-request).

## What does Fleet trust?

Use trusted agents and repositories. Fleet checks `FLEET_ROLE` to prevent accidental approval by an agent. A process with the same OS account can change its environment or local records. The terminal socket also trusts that account. Its directory is private to the user and clients do not authenticate separately.

Keep publishing credentials out of untrusted sessions. Enforce independent approvals and required checks on the remote repository when those controls must hold against local processes.
