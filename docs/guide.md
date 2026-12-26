# Using Coding Fleet

[Overview](../README.md) · [Chat commands](#chat-commands) · [Agents](#work-with-agents) · [Shortcuts](#shortcuts) · [Notifications](#notifications) · [Recovery](#leave-and-return) · [Pull requests](#open-a-pull-request) · [CLI reference](#cli-reference)

## Start a conversation

[Install Fleet](../README.md#install) and open any trusted folder. You can check your setup and open native agents without Git. Sign in to a coding agent to chat.

```sh
fleet doctor
fleet --permissions ask
```

Try a question first.

> Why can clicking Pay twice create two orders? Explain only.

Your main agent is the **leader**. In folder mode, return to the same directory and use `/resume` or `fleet --resume ID` to continue a chat.

For a team task, open a repository with Git 2.38+ and at least one commit. If you just made the first commit, start a fresh Run with `/new`. Earlier chats remain available as conversations.

> Fix duplicate orders. Split the API and UI work, test concurrent retries and get an independent review. Keep the changes local.

A **Run** holds a conversation and its tasks. Bare `fleet` opens a blank chat. The first message creates a Run. Each new Run starts fresh agent sessions, even if you reuse a name like `@backend`.

### Permissions

**Bare `fleet` defaults to automatic permissions.** Agents can edit files, run commands and spend quota. Managed Codex has full access and headless Claude bypasses permission prompts. Use `--permissions ask` to decide yourself. A request from the leader then appears in Fleet as a pending decision with **Allow once** and **Reject**, in chat and in `fleet gates`. The leader's turn waits for your answer and its time limit stops meanwhile. This works for live Codex, Claude Code and ACP sessions. Fleet answers the leader's own plain Fleet commands itself. Codex wraps its commands in a shell, so it asks about each one. A background turn that cannot ask refuses instead. See [trust boundaries](design.md#what-does-fleet-trust).

The offline suite exercises adapters with stand-in CLIs. `fleet doctor` shows each installed agent's version and how far a real CLI was checked. **Session checked** means a real session recalled an earlier turn. **Protocol checked** means the real CLI answered Fleet's opening exchange and no model was called. **Stand-in tests only** means no real CLI was used, which currently includes Kimi, Qwen and Cursor. Try a small task first whenever doctor suggests it.

## Chat commands

Type `/` in Fleet to browse commands. Use **↑↓** to choose and **Enter** to confirm. In a shell, use the [CLI reference](#cli-reference).

| Conversation | What it does |
| --- | --- |
| `/new` or `/new Fix checkout retries` | Open a blank chat or start a new goal immediately. |
| `/rename Checkout retries` | Rename this thread. Use `/rename` alone to edit the title. The Run ID stays the same. |
| `/resume` | Search this repository’s saved Runs by title, goal or ID. |
| `/agents` | Switch conversations or choose an installed agent. |
| `/login claude`, `/logout claude` | Start native sign-in or sign-out. Omit the agent to pick one. |
| `/model` | Choose Auto or set the leader, model and supported reasoning effort for a new chat. |
| `/usage` | See each participant’s reported token use in this Run. |
| `/doctor` | Check sign-in, embedded terminal support, workspace access and Git readiness. |
| `/help` | Show commands and keyboard shortcuts. |
| `/quit` | Leave Fleet. Managed work can continue. Aliases include `/exit` and `/q`. |

| Team and terminals | What it does |
| --- | --- |
| `/sidebar` | Pin or unpin the Command Center. |
| `/team` | Select a task. Press **l** for logs, **d** for changes or **i** for the inbox. |
| `/decide` | Reopen a pending question. Use ↑↓ or a number to select an option, then Enter to submit. Esc defers it. |
| `/notify` | Show the active channel, settings source and [events](#notifications). |
| `/attach` | Reconnect to the selected agent, observe a busy turn or resume an idle session. |
| `/fork backend` | Branch a supported session in a separate worktree. Omit the name for the current agent. |
| `/ps` | View a background terminal or local shell command. |
| `/stop` | Choose a terminal or local command to stop. For a managed worker, use `/team` then **s**. |

Sign-in support depends on the installed CLI. Fleet can start native authentication for Codex, Claude, agy and Pi. For Pi, choose the provider too. Use the native CLI directly for other agents or older versions. An unknown status means Fleet could not verify sign-in.

If a task pauses for login, check the account in the native CLI before resuming. Fleet checks the saved attempt and session. If they don’t match, [inspect recovery options](../skills/fleet/references/fleet.md#recover-and-resume).

## Work with agents

Whoever's conversation is open gets what you type. At an empty prompt press **←** to browse the team in Command Center. **↑↓** previews each conversation, **Enter** opens the highlighted one with the cursor in its prompt, and **Esc** returns to the one you left. Each conversation keeps its own draft and reading position, and an unread mark stays until you open the conversation.

The prompt names the recipient, such as `Message @backend…`. The line under it says what a message does: it starts a ready task, waits for a working agent's next checkpoint, or waits for a stopped agent to resume. Your message is marked **waiting** until the agent reads it. An agent that ends its turn without reading it does not pass, and resuming it delivers the message. A finished or reviewing task is read only.

You can also type `@` to see teammates and installed tools. Use **↑↓** to choose and **Enter** to open.

| At the Fleet prompt | Action |
| --- | --- |
| `@backend Test retries after a timeout` | Send a message to an existing worker. A busy worker reads it at its next checkpoint. |
| `@backend` or `@leader` | Switch conversations. |
| `@claude` | Open Claude Code in a native terminal. Press **Ctrl+X** then **F** to return to Fleet. |
| `@claude Investigate checkout` | Give Claude a managed task. This can start a new Run. |

An existing teammate takes priority over a tool with the same name.

### Return to a native terminal

A standalone CLI like `@claude` keeps running when you quit Fleet. Reopen Fleet in the same checkout on the same machine, then type `@claude` again or select it with **←** or `/ps`. Only one Fleet window can control it at a time.

Use `fleet attach backend --run NAME` in a terminal, or select the worker and press **a** in Fleet’s team list. Fleet reconnects to its existing terminal, shows progress for a running task, or resumes a confirmed idle session. In chat, use `/attach` for the current agent.

Press **Ctrl+X J** in a worker chat to enter a supported native CLI session or switch back. The worker stays reserved for its original Run until the CLI exits. Use `fleet --resume ID` and `/ps` to return. Avoid opening the same session in a second CLI. Use `/new` for a fresh conversation.

To explore an alternative with the saved conversation, use `/fork` or `/fork backend` (from a shell, `fleet fork backend --run NAME`). Codex, Claude and Pi open an independent terminal at the source checkout’s committed HEAD. Uncommitted edits stay behind. Press **Ctrl+X F** to return and use `/ps` in the same Run to reconnect.

Exit the CLI or use `/stop` to close a terminal. Fleet checks the worker’s files on release and flags changes for inspection. Find retained fork checkouts with `git worktree list`.

## Shortcuts

| Shortcut or command | Action |
| --- | --- |
| **←** at an empty prompt, or **Ctrl+X** then **A** | Focus the agent list. **Enter** opens a conversation. **Esc** returns to your draft. |
| **Ctrl+G** in the list | Group tasks by status or agent. |
| **F2** when shown | See who needs an answer or who's working. Use `/decide` to reopen a question. |
| **Tab** while busy | Queue a follow-up once autocomplete closes. |
| **Ctrl+O** | Expand or collapse tool details. |
| **Ctrl+R** | Search previous prompts and shell commands. |
| **Ctrl+V** | Paste a screenshot. **Backspace** after `[Image #1]` removes it. |
| `!git status` | Run a local command. Its output stays out of the model's context. |
| **Esc** when prompted | Interrupt the leader. Workers keep running. |
| **Ctrl+T** | Open the transcript. Use **F3** to search. |
| **?** at an empty prompt | See more shortcuts. |

Image paste uses the clipboard on the machine running Fleet. Sent images stay in the Run directory. Live Codex and Claude leaders receive images directly, as do other agents that support image input over ACP. Other routes receive local file paths.

## Notifications

Fleet defaults to desktop alerts for all five events. **Automatic alerts are quiet while any Fleet dashboard has that Run open.** A test sends immediately, even with the dashboard open.

Use `/notify` inside Fleet or `fleet notify` in a shell. They share one channel and event list across repositories. For example, to hear about decisions, blockers and PR outcomes in Slack, set `SLACK_WEBHOOK_URL` in your shell and run these commands.

```sh
fleet notify slack "$SLACK_WEBHOOK_URL"
fleet notify events decision,blocked,delivery
fleet notify
```

Setting a channel replaces the previous destination and sends a test. Check the service’s reply and confirm the message arrived. The new setting stays saved even if the test fails. Run `fleet notify test` to try again or `fleet notify off` to stop alerts.

### Channels

Choose one destination. In the shell examples, set the variable to the full URL from your bot settings. Inside Fleet, paste the URL directly, without quotes or shell variables. For example, replace `TOKEN` in this Feishu command.

```text
/notify feishu https://open.feishu.cn/open-apis/bot/v2/hook/TOKEN
/notify events decision,done
```

| Destination | Shell example |
| --- | --- |
| Desktop on macOS or Linux (requires `notify-send` on Linux) | `fleet notify desktop` |
| Feishu / Lark (飞书) bot webhook | `fleet notify feishu "$FEISHU_WEBHOOK_URL"` |
| DingTalk (钉钉) robot webhook | `fleet notify dingtalk "$DINGTALK_WEBHOOK_URL"` |
| WeCom (企业微信) group robot webhook | `fleet notify wecom "$WECOM_WEBHOOK_URL"` |
| Slack incoming webhook | `fleet notify slack "$SLACK_WEBHOOK_URL"` |
| Telegram Bot API | `fleet notify telegram "https://api.telegram.org/bot${BOT_TOKEN}/sendMessage?chat_id=${CHAT_ID}"` |
| Custom integration | `fleet notify command '/absolute/path/to/notify.sh'` |
| Disable alerts | `fleet notify off` |

The four webhook channels POST the service’s text JSON format. If your bot requires a keyword, use `Fleet`. Telegram uses `sendMessage` and requires `chat_id`. For a signed request or a different payload, use a trusted script. Fleet runs it with `sh -c` and supplies `FLEET_NOTIFY_TITLE`, `FLEET_NOTIFY_BODY`, `FLEET_NOTIFY_RUN` and `FLEET_NOTIFY_REPO`.

**Treat webhook URLs as secrets.** Fleet saves the destination in `~/.coding-fleet/settings.json`. Alerts can contain questions, replies and worker reports. Choose a destination allowed to see that content.

### Events

| Event | When Fleet alerts you |
| --- | --- |
| `decision` | Someone requests a human decision. |
| `blocked` | The leader becomes blocked, excluding a manual stop. |
| `done` | A worker reports success or failure. |
| `waiting` | A reply arrives for you and the Run is quiet. |
| `delivery` | PR follow-up merges, closes, fails or exhausts repairs. |

`events` replaces the list. Each state change sends at most one alert, using the first matching enabled event above. Use this command in Fleet to restore all events.

```text
/notify events decision,blocked,done,waiting,delivery
```

For a temporary override, launch `FLEET_NOTIFY=off fleet` or `FLEET_NOTIFY="slack:$SLACK_WEBHOOK_URL" fleet`. The environment overrides the saved channel, including for tests, and keeps the event filter. Check `fleet notify` for the active source. Use `unset FLEET_NOTIFY` before launching to return to saved settings.

## Leave and return

Name the thread with `/rename Parser cleanup` before leaving. Use `/quit` to leave managed work running. A new `fleet` opens a blank chat. Type `/resume` to pick a saved Run, or use `fleet list` and `fleet --resume ID` from the shell.

**Reopening a Run doesn't restart a stopped agent.** If a worker looks stuck, inspect it first. Replace `backend` with its task name. Add `--run NAME` to select a specific Run.

```sh
fleet status backend
fleet logs backend
fleet diff backend
```

If the process died but still appears active, run `fleet recover backend` to reconcile local records. This uses no model tokens. After inspecting the changes, use `fleet resume backend` to continue a confirmed session. This can use quota. See [recovery and handoff](../skills/fleet/references/fleet.md#recover-and-resume) if the session is unavailable.

## Open a pull request

Each developer tests its own change in its own worktree. Delivery does not rely on that report. Ask the leader to integrate the changes, run the required checks and request independent review. In the repository, run `fleet gate` to see whether the current commit passed. If it fails, resolve the reported issue before publishing.

With an authenticated GitHub CLI and a dedicated branch on the target repository's `origin`, run `fleet pr create --draft` to push the verified commit and open a draft PR. Use `fleet pr checks` to inspect CI. You decide when to merge.

For unattended follow-up, start a managed Run with `fleet run "Fix login" --publish merge`. Fleet checks its ready PR every minute for up to 24 hours. Failed CI or new findings trigger up to three repair rounds.

Squash merge requires a passing local gate, successful CI, approval from someone other than the author on the latest commit, no outstanding review requests or unresolved threads, and a clean GitHub merge status. Fleet mentions the assignees (or author) on merge or exhaustion.

Use `fleet pr pause` to stop follow-up, `fleet pr follow --retry` to resume after a pause or error, and `fleet status` to see progress.

## CLI reference

Use these commands in a shell for automation, inspection and recovery. Run `fleet --help` for the index, `fleet pr create --help` for action-specific flags and `fleet --version` for the installed version. Examples use `backend` as a task name. Replace uppercase placeholders with actual values.

**Which Run?** Use `fleet list` to find the saved name. Add `--run NAME` to Run operations when more than one exists, for example `fleet status backend --run run-1234abcd --json`. Use `--repo PATH` to target another checkout.

[Setup and Runs](#setup-and-runs) · [Workers](#workers-and-sessions) · [Messages](#messages-and-decisions) · [GitHub](#checks-and-github) · [Native hosts](#native-host-commands)

### Setup and Runs

| Shell command | Use |
| --- | --- |
| `fleet` or `fleet --agent claude --permissions ask` | Open a blank chat with automatic or explicit agent selection. |
| `fleet --resume 1234abcd` | Reopen a saved chat by Run name, full ID or eight hex digits. |
| `fleet tui` | Open the roster, using the latest available Run when several exist. |
| `fleet doctor` | Show the same diagnostics as `/doctor`, including GitHub access. Add `--agent agy --transport acp` to probe ACP. |
| `fleet discover` | List agents. Use `fleet discover --models --agent pi` for a model catalog. |
| `fleet notify` | Inspect [channels and event filters](#notifications). |
| `fleet update` | Install the latest stable release. |
| `fleet skills remove`, `fleet skills link` | Remove the Fleet skill from installed agents or link it again. The choice holds across updates. |
| `fleet run "Fix checkout retries"` | Start a managed goal. Reuse the same `--key` on retries to avoid duplicate starts. |
| `fleet list` | List this repository’s Runs. |
| `fleet status` | Show team progress. Add a task name for details or `--watch` for a live view. |
| `fleet history` | Inspect private Run state and audit evidence. Keep the output local. |

### Workers and sessions

| Shell command | Use |
| --- | --- |
| `fleet attach backend` | Reconnect, observe or resume. Omit the task for the leader. |
| `fleet fork backend` | Open a separate native conversation at committed HEAD. |
| `fleet dispatch backend` | Launch a planned worker. Add `--wait` to wait for its result. |
| `fleet logs backend --tail 20` | Read recent output. Use `--follow` to stream it. |
| `fleet diff backend` | Inspect the patch and untracked filenames. |
| `fleet stop backend` | Stop the managed attempt. |
| `fleet recover backend` | Reconcile a dead process locally. Also accepts `leader` or `review`. |
| `fleet resume backend` | Continue a worker or use `fleet resume leader`. This can consume quota. |
| `fleet handoff backend --agent pi --summary "API done. Test retries."` | Transfer work to an authorized replacement when eligible. Inspect changes first. |
| `fleet cleanup backend` | Remove a clean, integrated task checkout. Adding `--retained` can discard uncommitted or ignored files in earlier checkouts. |

### Messages and decisions

| Shell command | Use |
| --- | --- |
| `fleet send backend --message "Test timeouts"` | Send guidance. Add `--require-ack --key retry-1` for a tracked instruction. |
| `fleet send leader --note "Tests running"` | Active worker only. Report progress without waking the leader. |
| `fleet inbox --limit 10` | Read recent history. Use `--pending` to inspect outstanding items or `--take` to claim eligible messages oldest first. |
| `fleet ack ID` | Acknowledge a processed event. Questions need a reply. |
| `fleet ask "Retry once?"` | Worker only. Wait for the leader or add `--human` to ask the user. |
| `fleet reply ID --message "Retry once"` | Answer a worker’s question. |
| `fleet gates` | List human decisions. |
| `fleet gates create backend --message "Keep compatibility?"` | Request a decision. Repeat `--option LABEL` to offer choices. |
| `fleet gates resolve ID --message "Yes"` | Record a human answer. This does not authorize publication. |
| `fleet wake` | Ask the managed leader to process pending events. |

### Checks and GitHub

| Shell command | Use |
| --- | --- |
| `fleet verify --base main --worktree` | Inspect paths and policy, including local changes. Replace `--worktree` with `--head HEAD` for committed changes only. |
| `fleet audit` | Run required checks and independent review. Use `--design` for a plan review before work starts. |
| `fleet approve --commit SHA --reason "Approval record"` | Record actual human sign-off for a protected commit after a passing audit. |
| `fleet gate` | Check whether the current commit has the required evidence. |
| `fleet repair --plan fixes.json --commit SHA --reason "Timeout failure"` | Add repair tasks within the original scope and approved routes. |
| `fleet pr` | Inspect the associated PR and its head. |
| `fleet pr allow --draft` | Authorize the managed leader to publish once for this audit, target and draft mode. |
| `fleet pr create --draft` | Push the verified commit and open or update a draft PR. Omit `--draft` to create a ready PR. |
| `fleet pr open` | Open the PR in your browser. |
| `fleet pr checks` | Show the latest GitHub checks. |
| `fleet pr fix` | Request a local repair for failed checks or requested changes outside automatic follow-up. |
| `fleet pr pause` | Pause automated PR repair and merge. |
| `fleet pr follow --retry` | Restart an authorized follow-up after a pause or error. |

### Native host commands

These are for a host coordinating its own native workers. See the [host workflow](../skills/fleet/references/fleet.md) for the plan format and evidence requirements.

| Shell command | Use |
| --- | --- |
| `fleet init plan.json` | Pin a trusted plan, task scopes and checks. |
| `fleet claim backend` | Reserve the native task’s worktree and obtain its instructions. |
| `fleet brief backend` | Refresh instructions. Use `fleet brief review` for a native reviewer. |
| `fleet bind backend --session REF --brief ID` | Record the session after the worker confirms the brief ID. |
| `fleet finish backend --session REF` | Accept the scoped commit. For a managed external worker use `fleet finish backend`. |
