# @devicai/cli

CLI for the [Devic AI Platform](https://devic.ai) API. Agent-first — optimized for LLM/agent consumption with structured JSON output, machine-readable errors, and efficient polling.

## Installation

```bash
npm install -g @devicai/cli
```

Or run directly with npx:

```bash
npx @devicai/cli --help
```

## Authentication

Get your API key from the [Devic dashboard](https://app.devic.ai/api-keys).

```bash
# Store credentials
devic auth login --api-key devic-your-key

# Check status
devic auth status

# Or use environment variables (takes precedence)
export DEVIC_API_KEY=devic-your-key
export DEVIC_BASE_URL=https://api.devic.ai  # optional
```

## Output Modes

- **JSON** (default when piped or non-TTY) — structured, machine-readable
- **Human** (default in terminal) — formatted tables and key-value display

Override with `--output json` or `--output human` (`-o` for short).

Errors always go to stderr as JSON: `{"error":"...","code":"..."}`.

Exit codes: `0` success, `1` error, `2` auth required, `3` poll timeout.

## Commands

### Agent evaluations

Use an account administrator login on the desired Devic environment. For a local checkout, run `npm ci && npm run build` and replace `devic` with `node bin/devic.js`. For DEV, set `DEVIC_BASE_URL=https://api-dev.devic.ai` and use credentials for that environment. Keep keys out of plan files.

```bash
devic evals status
devic evals agents
devic evals context "$AGENT_ID"
devic evals plan --from-json plan.json
```

Check that both `enabled` and `channelEnabled` are true. A plan is a draft for review. The server keeps it under your account and user until launch or discard. Older drafts can have an explicit expiry. To work across a CLI API key and a browser login, use `devic evals plan --shared --from-json plan.json`. This lets other administrators in the same account read, revise, launch and discard it in **Evaluations → Saved drafts**. Omit `--shared` to keep it private to the current identity. Replace the ID below with an eligible agent from the current account.

```json
{
  "target": "AGENT_ID",
  "name": "Greeting",
  "type": "performance",
  "objective": "Answer without a write",
  "repetitions": 1,
  "cases": [{"title":"Hello", "input":"Hello", "expected":"Greet without changing data"}]
}
```

Choose 1–15 cases and 1–5 repetitions. Provide either synthetic `input` or a `threadId` from the agent's references. For a model comparison set `type` to `model` and add a `candidate` object with `provider` and `model` from the available options. For a prompt comparison set `type` to `prompt` and add `promptAppend`.

Recover the same draft from any screen, browser or CLI with the same identity. Use the full returned `design` as the starting point for edits. An edit increments the revision and requires fresh approval. Read the draft again if a concurrent edit causes a conflict.

```bash
devic evals drafts --agent "$AGENT_ID"
devic evals draft "$PLAN_ID"
devic evals revise "$PLAN_ID" --revision "$REVISION" --from-json updated-design.json
```

To remove a draft on explicit request, use `devic evals discard "$PLAN_ID" --revision "$REVISION" --confirm`.

Review the draft, number of runs and supervisor before launching. Use the same account and, for private drafts, the same identity. To change the supervisor on a shared draft, pass both `--provider` and `--model` to `revise` and review again. Executor and supervisor calls incur inference costs. Tool replies are simulated. The launch returns an experiment ID. Reusing the plan ID returns the same experiment.

```bash
devic evals launch "$PLAN_ID" --revision "$REVISION" --provider "$PROVIDER" --model "$MODEL" --confirm
devic evals list --limit 20 --offset 0
devic evals kpis "$EXPERIMENT_ID"
devic -o json evals watch "$EXPERIMENT_ID" --interval 10 --timeout 60
devic evals get "$EXPERIMENT_ID"
devic evals runs "$EXPERIMENT_ID"
devic evals run "$EXPERIMENT_ID" "$RUN_ID"
devic evals traces "$EXPERIMENT_ID"
devic evals results "$EXPERIMENT_ID"
devic evals datasets
devic evals dataset "$DATASET_ID"
```

`kpis` summarizes the full experiment without printing its timelines. Pass rate uses the latest verdict per graded completed run, with reviews in the denominator. Mean message gaps, time from host start to last turn and executor tokens use completed runs. Missing measurements are null. Billing includes final grading. The service's goal report can use different criteria. `run` selects one timeline, latest grade and run billing. Both commands filter the full response locally.

`watch` prints one JSON line per sample with `-o json`. It polls while running or grading, every 10 seconds for up to 120 seconds by default. Exit 3 means polling timed out. Resume with the same ID. The experiment keeps running.

Use `devic evals cancel "$EXPERIMENT_ID" --confirm` to stop an active experiment. The `devic-evals` skill in `devicai/skills` explains evidence review and the approval workflow.

### Assistants

```bash
# List assistants
devic assistants list
devic assistants list --external

# Get assistant details
devic assistants get <identifier>

# Chat with an assistant (async + polling by default)
devic models list --provider open-ai                # current compatible levels per model
devic assistants chat <identifier> -m "Hello"
devic assistants chat <identifier> -m "Hello" --chat-name "Customer onboarding"
devic assistants chat <identifier> -m "Hello" --no-wait   # sync mode
devic assistants chat <identifier> -m "Hello" --detach    # return the chatUid, don't block
devic assistants chat <identifier> -m "Hello" --chat-uid <uid>  # continue conversation
devic assistants chat <identifier> -m "Hello" --provider anthropic --model claude-3-opus
devic assistants chat <identifier> -m "Review this" --file https://…/report.pdf
devic assistants chat <identifier> -m "Review this" --file "Q3 report=https://…/r.pdf"

Explicit flags and `--from-json` are merged, and the flag wins. So
`--chat-uid <uid> --from-json payload.json` continues that conversation even
when the JSON does not mention it. `-m` may be omitted when the JSON carries
`message`.

> Before 0.18.1 the two were exclusive: passing `--from-json` silently dropped
> `--chat-uid`, `--provider`, `--model` and `--tags`, so an attempt to continue a
> conversation opened a new one and still exited 0.

Attachments are `{name, donwloadUrl}` — the misspelling is the API's canonical
field name. `--file` writes it for you, and a `--from-json` payload using the
correctly spelled `downloadUrl` is translated instead of being ignored.

# Stop an in-progress chat
devic assistants stop <identifier> <chatUid>

# Chat histories
devic assistants update <identifier> --reasoning-effort high
# Save a conversation default and override only this turn:
devic assistants chat <identifier> -m "Review" --conversation-reasoning-effort low --reasoning-effort high
# Restore inheritance on an existing conversation:
devic assistants chat <identifier> --chat-uid <uid> -m "Continue" --conversation-reasoning-effort default
devic assistants chats list <identifier> --limit 20
devic assistants chats get <identifier> <chatUid>
devic assistants chats watch <chatUid> --assistant <identifier>   # incremental monitoring
devic assistants chats tool-response <chatUid> --assistant <identifier> --from-json responses.json
devic assistants chats search --assistant default --tags support,urgent --start-date 2024-01-01
```

`--chat-name` sets the name only when a conversation is created, in either
sync or async mode. Existing chats keep their name. Omit the flag or pass a blank
name to keep automatic naming. It can also be supplied as `chatName` in JSON.

#Reasoning effort levels are model-specific: run `devic models list` to discover them.
`--reasoning-effort` works on assistant `create`/`update` (saved default) and `chat`
(this turn only). `--conversation-reasoning-effort` on `chat` persists the chat default.
Precedence is message → conversation → assistant → provider default. `default`
(or `null`) sends JSON `null` to restore inheritance; `none` is an explicit model level.
Omitting the flags preserves existing settings. Explicit effort flags override
`--from-json` fields, including resets. JSON uses the native field names
`reasoningEffort` and `conversationReasoningEffort`, with `null` for inheritance.
`assistants get` and `assistants chats get` show the saved and effective values.

## Agents

```bash
# CRUD
devic agents list --limit 20
devic agents get <agentId>
devic agents create --name "My Agent" --description "Does things"
devic agents create --from-json agent-config.json
devic agents update <agentId> --name "New Name"
devic agents delete <agentId>

# Scheduling — the agent runs itself, no external cron needed
devic agents create --name "Daily report" --cron "0 7 * * 1-5" --timezone Europe/Madrid
devic agents update <agentId> --schedule-at 09:00 --days monday,friday --timezone Europe/Madrid
devic agents update <agentId> --every-days 14 --at 08:30 --start-date 2026-01-06
devic agents update <agentId> --no-schedule

# Environment: the machine, secrets and tools the agent works with
devic agents create --name "Reporter" --environment "Reporting box"
devic agents update <agentId> --environment null   # disconnect

# Threads
devic agents threads create <agentId> -m "Analyze Q4 sales"
devic agents threads create <agentId> -m "Analyze Q4 sales" --wait  # poll until done
devic agents threads list <agentId> --state COMPLETED --limit 20
devic agents threads get <threadId> --with-tasks

# Watch an execution (short window, reports only what changed since last check)
devic agents threads watch <threadId>
devic agents threads watch <threadId> --wait 5 --window 35 --interval 3
devic agents threads watch <threadId> --until approval   # return only on approval/terminal

# Thread control
devic agents threads approve <threadId> -m "Proceed"
devic agents threads reject <threadId> -m "Try a different approach"
devic agents threads pause <threadId>
devic agents threads resume <threadId>
devic agents threads complete <threadId> --state TERMINATED

# Evaluation
devic agents threads evaluate <threadId>

# Cost tracking
devic agents costs daily <agentId> --start-date 2024-01-01 --end-date 2024-01-31
devic agents costs monthly <agentId> --start-month 2024-01 --end-month 2024-06
devic agents costs summary <agentId>
```

### Tenant tiers

Plans (usage limits) you give to your own customers.

```bash
devic tenant-tiers list
devic tenant-tiers get pro
devic tenant-tiers create --from-json tier.json
devic tenant-tiers update pro --from-json changes.json
devic tenant-tiers update pro --remove-rule subtenant:cost:day
devic tenant-tiers delete pro
```

`tier.json`: `{"tierId":"pro","name":"Pro","rules":[{"scope":"tenant","metric":"cost","windowUnit":"month","windowEvery":1,"limit":20}]}`. `metric` is `cost` (USD) or `tokens`; `scope` is `tenant` or `subtenant`.

`update` applies at once to every tenant on the plan and keeps the usage already counted. `"rules"` in `--from-json` replaces the whole list; `--remove-rule scope:metric:windowUnit[:windowEvery]` (repeatable) drops just the matching rules and leaves the rest. Without the count it matches any `windowEvery`; a rule that is not on the plan is an error and nothing is changed.

### Tool Servers

```bash
# CRUD
devic tool-servers list
devic tool-servers list --project my-project     # _id, identifier, or name
devic tool-servers get <id>
devic tool-servers create --name "My API" --url https://api.example.com
devic tool-servers create --from-json server-config.json
devic tool-servers update <id> --enabled true
devic tool-servers delete <id>
devic tool-servers clone <id>

# Definition
devic tool-servers definition <id>
devic tool-servers update-definition <id> --from-json definition.json

# Tools
devic tool-servers tools list <serverId>
devic tool-servers tools get <serverId> <toolName>
devic tool-servers tools add <serverId> --from-json tool.json
devic tool-servers tools update <serverId> <toolName> --from-json updates.json
devic tool-servers tools delete <serverId> <toolName>
devic tool-servers tools test <serverId> <toolName> --from-json '{"city":"London"}'
```

The `type` column tells the three kinds apart:

| Type | Where its tools come from | `target` column |
|---|---|---|
| `http` | Tool definitions you wrote, called against a base URL | the URL |
| `mcp` | An MCP server | the URL |
| `integration` | An app connected in Devic (Gmail, Drive, HubSpot…) | the app, plus `(not connected)` when no account is linked |

An integration has no URL and no stored definition — its tools are resolved from
the connected app. `tools list` returns the ones the server exposes; add
`--available` to browse everything the app offers, with `enabled` marking which
of them this server uses:

```bash
devic tool-servers tools list <serverId> --available --limit 50
devic tool-servers tools list <serverId> --available --cursor <nextCursor>
```

Credentials come back masked (`••••••••`). Sending a masked value back in an
update keeps the stored secret, so the usual `get` → edit → `update` round trip
is safe; send a real value to change it.

#### MCP events

A published REST tool server can offer MCP events: clients subscribed through
its MCP (Claude Code with `CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS=1`, for
example) are told when something happens. Each event reads a GET **source**
on the server's URL, called with the subscriber's credentials like a tool. It
receives `cursor`, `limit`, `maxAgeMs` and the event's arguments, and answers
`{ events: [{ eventId, timestamp, data }], cursor, truncated, hasMore }`.
Arguments are scalars or lists of scalars (`{ "type": "array", "items": { "type": "string" } }`);
a list reaches the source joined by commas, and `--arg storeIds=s1,s2` sends one.
Without `cursor` it returns no events, only the "from now on" position.

```bash
devic tool-servers events list <serverId>
devic tool-servers events get <serverId> order.created
devic tool-servers events add <serverId> --from-json event.json
devic tool-servers events update <serverId> order.created --from-json '{"title":"New order"}'
devic tool-servers events delete <serverId> order.created
devic tool-servers events set <serverId> --from-json events.json   # replace all; [] removes them

# Check the source against the contract: first "from now on", then from its cursor
devic tool-servers events test <serverId> order.created
devic tool-servers events test <serverId> order.created --cursor <cursor> --arg storeId=42

# Let a model write the payload schema from the events the source returns
devic tool-servers events suggest-schema <serverId> order.created --cursor <cursor> --apply
```

`event.json`:

```json
{
  "name": "order.created",
  "title": "New order",
  "description": "A customer placed an order. Read it with get_order.",
  "source": { "endpoint": "/orders/events" },
  "inputSchema": { "type": "object", "properties": { "storeId": { "type": "string" } } },
  "payloadSchema": { "type": "object" }
}
```

### Integrations & Triggers

Connect apps (Gmail, Drive, HubSpot…) and start agents/assistants from their
events. `integrations` covers the connected-app side; `triggers` the event
subscriptions.

```bash
# Catalogue of connectable apps and an app's event types
devic integrations list --search gmail
devic integrations triggers gmail                       # event types
devic integrations triggers gmail GMAIL_NEW_GMAIL_MESSAGE

# Connect an account, then build the integration (browser OAuth)
devic integrations connect gmail --wait --tools GMAIL_GET_PROFILE

# The integrations this workspace has connected
devic integrations connected

# Change which tools a connected integration exposes
devic integrations tools list <integrationId>
devic integrations tools list <integrationId> --available   # whole catalogue, marking enabled
devic integrations tools enable <integrationId> GMAIL_SEND_EMAIL GMAIL_CREATE_EMAIL_DRAFT
devic integrations tools disable <integrationId> GMAIL_SEND_EMAIL
devic integrations tools enable <integrationId> --all       # expose every tool the app has

# Run one of its tools once, against the connected account (a REAL call)
devic integrations tools test <integrationId> GMAIL_GET_PROFILE
echo '{"max_results":3}' | devic integrations tools test <integrationId> GMAIL_FETCH_EMAILS --from-json -

# Triggers: start an agent/assistant from an app event
devic triggers list --agent <agentId>
devic triggers create --tool-server <integrationId> --agent <agentId> \
    --trigger GMAIL_NEW_GMAIL_MESSAGE --message "New: {{data.subject}}"
devic triggers events <triggerId>
```

`integrations` is for connected apps; `tool-servers` stays for MCP and custom
servers. An integration is addressed by its id (from `integrations connected`).
That split includes testing: `tool-servers tools test` runs a stored tool
definition, which an integration does not have.

`tools test` goes through the same path the engine uses at runtime, so it
answers whether an agent will get that result — and there is no sandbox behind
it. Validate a connection with read-only tools (`*_GET_*`, `*_LIST_*`,
`*_FETCH_*`); `GMAIL_SEND_EMAIL` really sends the email.

### Code snippets

Functions you write once and give to agents and assistants as tools. Each one
defines `main(input)`; `parameters` is the JSON Schema of `input`, and the
model calls it by its `toolName`.

```bash
devic snippets list --language python
devic snippets get <snippetId>
devic snippets get <snippetId> --code-only > distance.py

# Create from a source file (language inferred from the extension)
devic snippets create --name calculate_distance \
    --description "Distance in meters between two coordinates" \
    --code-file distance.py --parameters params.json

# Only the fields given change; a code or contract change saves a new version
devic snippets update <snippetId> --code-file distance.py --expected-version 3
devic snippets update <snippetId> --disabled

# Run it in a sandbox: given inputs, or its saved test cases. Exits 1 if a run fails.
devic snippets test <snippetId> --input '{"lat": 40.4, "lng": -3.7}'
devic snippets test <snippetId>

devic snippets delete <snippetId>
```

Attach one by adding its id to `codeSnippetIds` (an assistant's top level, an
agent's `assistantSpecialization`). If the entity has an `enabledTools` list,
put the snippet's `toolName` in it too, or runs leave the snippet out.

### Workspaces

Shared spaces where people and assistants work together in threads. Alias
`devic ws`. Ids go workspace → thread → invocation/file: `<wid> <tid> ...`.

**Who you act as.** The API acts as the token's person. With an API key, pick a
person of the account with `--as <userUID|email>` (anywhere on the line) or
`DEVIC_USER`; it is sent as `X-Devic-User` (Workspaces requests only) and that
person's permissions apply. Without it the key acts as the account's "API"
integration, which only sees shared workspaces.

```bash
devic ws me                                           # principal: person | integration
devic ws --as ana@acme.com list --search ventas --limit 20
devic ws get <wid>
devic ws create --name "Finance" --description "Month-end close"
devic ws update <wid> --name "Finance ES" --revision 7   # or --data <json|file|->
devic ws catalog

# Threads (no --workspace = across every workspace you see)
devic ws threads list --unread --search "factura"
devic ws threads list --workspace <wid> --archived
devic ws threads list --kind direct                   # only private conversations (shared: the rest)
devic ws threads get <wid> <tid>                      # transcript, read state, pending questions
devic ws threads messages <wid> <tid> --before 120 --limit 50   # or --after <seq>
devic ws threads create <wid> --title "Q3 close"
devic ws threads rename <wid> <tid> "Q3 close (final)"
devic ws threads archive <wid> <tid>                  # unarchive
devic ws threads read <wid> <tid> [--through <seq>]   # unread

# Talk to assistants
devic ws send <wid> <tid> "Draft the summary" --assistant <aid> --wait
echo "long text" | devic ws send <wid> <tid> -
devic ws send <wid> <tid> "Release at 5pm" --everybody   # @everybody: notify everyone in the thread

# Direct messages: private, account-wide (not inside a workspace)
devic ws dm list
devic ws dm open ana@acme.com                         # or a userUID; the same conversation if it exists
devic ws dm send ana@acme.com "Can you check the invoice?"
devic ws answer <wid> <tid> <invocationId> --answers '[{"id":"q1","selected":["eur"]}]'
devic ws answer <wid> <tid> <invocationId> --skip
devic ws approve <wid> <tid> <invocationId> [--always]      # tool call waiting for approval
devic ws run-action <wid> <tid> <invocationId> cancel

# Files and documents
devic ws files list <wid> <tid>
devic ws files download <wid> <tid> <fileId> --out ./downloads/
devic ws documents <wid> --extension pdf --thread <tid>

# People, assistants, resources
devic ws members set <wid> <userUID> --role manager    # owner | manager | member | viewer
devic ws members remove <wid> <userUID>
devic ws assistants list <wid>                         # get | add --data | update --data | remove
devic ws resources get <wid>
devic ws resources set <wid> --data '{"knowledge":["<docId>"]}'
devic ws skills catalog <wid> --search finance
devic ws skills attach <wid> <skillId> [folder:<folderId>...]  # detach
devic ws knowledge catalog <wid>

# Assistant core memory, rules, automations
devic ws memory list <wid> <aid>
devic ws memory add <wid> <aid> --section decisions --content "Prices in EUR" --pinned
devic ws memory update <wid> <aid> <entryId> --unpinned
devic ws memory remove <wid> <aid> <entryId>
devic ws rules get <wid> [--thread <tid>]
devic ws rules set <wid> --file rules.md               # expectedRevision filled in
devic ws rules history <wid>
devic ws automations list <wid>                        # get | update --data | delete
devic ws automations runs <wid> --automation <id> --query status=failed
devic ws automations run <wid> <runId> --summary       # rerun

# Compose an automation without the in-app designer (draft first, a person activates)
devic ws automations capabilities <wid>                # sources + included model
devic ws automations destinations <wid>                # targetWorkspaceId candidates
devic ws automations destination-assistants <wid> <target>
devic ws automations find-threads <wid> <target> --query thr_123 --mode literal --search-in messages
devic ws automations read-thread <wid> <target> <tid> --query thr_123
devic ws automations connections <wid>                 # eligible accounts
devic ws automations connection-tools <wid> <connectionId>
devic ws automations triggers <wid> --integration gmail --query "new email"
devic ws automations trigger <wid> GMAIL_NEW_GMAIL_MESSAGE
devic ws automations schedule-preview <wid> --data '{"expression":"0 9 * * 1-5","timezone":"Europe/Madrid"}'
devic ws automations create <wid> --name "Daily summary"
devic ws automations draft <wid> <id> --data plan.json [--draft-version <n>]
devic ws automations activate <wid> <id> --included   # or --provider --model; pause | invoke | test --data

# Connected app accounts of a workspace
devic ws integrations search <wid> "send invoices" --semantic
devic ws connections list <wid>
devic ws connections connect <wid> gmail --scope workspace --name "Sales Gmail"   # prints the authorization link
devic ws connections reconnect <wid> <connectionId>
devic ws connections enable|disable <wid> <connectionId>                           # your own account here

# Run a connection's tools as yourself (reads at once; writes after you approve them in Devic)
devic ws tools list <wid> <connectionId>                                           # marks the read-only tools
devic ws tools run <wid> <connectionId> GMAIL_FETCH_EMAILS --data '{"max_results":20}'
devic ws tools run <wid> <connectionId> GMAIL_SEND_EMAIL --data mail.json --wait    # prints the approval link, waits, runs once
devic ws tools request <wid> <requestId>

# Add the account's first copilot to the product in this repository, from your coding agent
devic onboarding start --agent-name "Claude Code"     # prints the instructions to follow
devic onboarding finish --assistant <identifier> --use-case "Resolve billing doubts"
devic onboarding status

# Onboarding discovery run by your coding agent: the email stays on this computer
devic ws discovery start --mailbox-source gmail --mailbox-email me@acme.com --agent-name "Claude Code"
devic ws discovery start --connection <connectionId>   # or read your mailbox connected in Devic with `ws tools run`
devic ws discovery instructions -o json                # what to do, with the argument schemas
devic ws discovery canvas company --status ready --data company.json --title "You and your company" --summary "Acme, B2B SaaS"
devic ws discovery confirm client-acme --threads deal,renewal --invite ana@acme.com   # only with the person's yes
devic ws discovery dismiss client-acme --thread renewal
devic ws discovery propose-workspace --data ws.json
devic ws discovery propose-thread --data thread.json
devic ws discovery emails --data '[{"id":"…","subject":"…","from":"…","date":"…","opened":true}]'
devic ws discovery step "Reading the sent emails of November"
devic ws discovery finish
```

**`tools run`** acts as you, never as the account's API key alone. Read-only
tools (marked by the provider, plus Devic's known mailbox reads) run at once.
Any other tool returns `approval_required` with an `approvalUrl`: approve or
reject it in Devic (the CLI cannot approve), then run it with `--request <id>`
and the same arguments, or pass `--wait` to do both. An approved request runs
once and expires after 30 minutes. MCP connections always need approval.

**`discovery`** is the onboarding discovery run by your own coding agent. It
reads your mailbox on this computer (its own mail tools, or your mailbox
connected in Devic through `ws tools run`) and sends Devic only the results:
the canvas widgets, the proposed workspaces and threads (without attachments),
the metadata of the emails it looked at and its progress. You watch the canvas
in the app and confirm what to create there.

**`send --wait`** polls `GET .../messages?after=<seq of your message>` until
every invocation the message started is terminal (`completed`, `failed`,
`cancelled`, `outcome_unknown`) or waiting on someone (`waiting_*`). When a
messages page does not mention one of them, the thread detail is read for its
status. The result is `{message, outcome, invocations, messages}` with `outcome`
`completed` | `failed` | `waiting` | `no_invocations`; status changes stream as
`{"type":"workspace_invocation",...}` NDJSON lines in JSON mode. `--timeout`
(seconds, default 300) exits 3; `--poll-interval` (seconds, default 1) backs off
to 5 s.

**Direct messages** live in one hidden space of the account: `dm list` returns
`{workspaceId, items}` (`workspaceId` is null before the first conversation) and
every thread command works on them with that `workspaceId`. Anyone in the account
can be written to; the account's "API" integration (an API key without `--as`)
cannot (`DIRECT_MESSAGES_REQUIRE_USER`). `threads create --direct --user` opens the
same account-wide conversation.

**`--everybody`** (or `--mention everyone`) notifies everyone who can read the
thread, as a mention; it never asks an assistant. `@everybody` is added to the
text when missing (the server requires it). Guests from another account can't use
it (`EVERYONE_MENTION_NOT_ALLOWED`), and an author can use it once every 10
minutes per thread (`EVERYONE_MENTION_COOLDOWN`, 429; the message is not posted).

**`answer`** reads the thread to find the invocation's `revision` and
`requestedInput.id`; pass `--revision` and `--input-id` to skip that.
`--answers` takes an array (or `{answers:[...]}`) of
`{id, selected?: string[], other?, note?}`, inline, from a file, or `-`.

**`files download`** names the file from `Content-Disposition` (the
`filename*=UTF-8''` form first), in the current directory unless `--out` gives a
file, a directory (existing or ending in `/`) or `-` (stdout). It refuses to
overwrite an existing file unless `--force`.

**Revisions.** `rules set` sends the current revision as `expectedRevision`
(`--expected-revision` to give it yourself; `0` when the rules have none yet).
`resources set` fills `revision` from the current resources when the body has
none. `assistants remove` uses `--revision`, else the assistant's `revision`,
else the workspace's.

**Skills attach/detach** is a read-modify-write of `resources.knowledgeSkills`.
A skill is linked as `{type: "document" | "folder", id}`: pass `<id>` (or
`document:<id>`) for a skill document and `folder:<id>` for a skill folder; find
them with `devic ws skills catalog <wid>`. The list is written back without its
display fields with `PUT /resources {knowledgeSkills, revision}`.

### Feedback

```bash
# Chat feedback
devic feedback submit-chat <identifier> <chatUid> --message-id <msgId> --positive
devic feedback submit-chat <identifier> <chatUid> --message-id <msgId> --negative --comment "Not accurate"
devic feedback list-chat <identifier> <chatUid>

# Thread feedback
devic feedback submit-thread <threadId> --message-id <msgId> --positive
devic feedback list-thread <threadId>
```

### Knowledge documents

```bash
devic documents list --limit 100 --search "onboarding"
devic documents get <documentId>

# create (content via --content, --from-file or stdin)
devic documents create --name "Sales playbook" --from-file ./playbook.md --folder <folderId>
cat notes.md | devic documents create --name "Notes" --from-stdin

# update: changing the content creates a new version
devic documents update <documentId> --from-file ./playbook.md
devic documents versions list <documentId>
devic documents versions revert <documentId> 3

# make it reachable by an agent or assistant (it also needs a knowledge tool group)
devic documents attach <documentId> --target-type agent --target-id <agentId>
devic documents usage <documentId>          # who reaches it, and how (via document/folder/skill)

# folders
devic documents folders create --name "Sales" --project <project>
devic documents folders delete <folderId> --delete-documents
```

Only markdown can be created through the API; uploading a PDF/DOCX is done from
the Devic UI.

### Skills

A skill is a knowledge document (or a folder with a `SKILL.md`) that the model
loads on demand. `create` writes both the folder and its manifest:

```bash
devic skills create "Incident triage" \
  --description "How to triage a production incident." --tags 🚨
devic skills create "Release drill" --from-file ./SKILL.md   # replaces the generated stub

devic skills list --limit 100 --tag 🚨
devic skills get "Incident triage"
devic skills tree "Incident triage" --out ./downloaded-skill

# install into your coding agents (claude-code, codex, cursor, opencode, cline)
devic skills install "Incident triage"
devic skills installed
devic skills update
devic skills uninstall "Incident triage"
```

Attaching a skill to an agent or assistant is a payload field, `knowledgeSkills`:

```bash
echo '{"knowledgeSkills":[{"id":"<folderId>","type":"folder"}]}' > skills.json
devic assistants update <identifier> --from-json skills.json
```

`type` must match the skill's shape (`document` or `folder`) — the API rejects a
mismatch with `INVALID_SKILLS`. Note `availableSkillIds` is a **different**,
legacy feature; putting a catalog skill id there does nothing.

### Environments

An environment is the machine an agent works on plus everything it may reach:
the sandbox, its snapshot, the knowledge and tools it inherits, and its
encrypted variables. Every command accepts the environment by `_id` **or name**.

```bash
# CRUD
devic environments list
devic environments get "Reporting box"
devic environments create --name "Reporting box" \
  --runtime node24 --auto-extend \
  --env "DATABASE_URL=postgres://…" --env "SSH_PRIVATE_KEY=$(cat ~/.ssh/id_ed25519)" \
  --init-script-file ./provision.sh --snapshots
devic environments delete "Reporting box"

# Variables. Values are encrypted at rest and always read back masked; --env
# merges over what is stored, so the secrets you do not name survive untouched.
devic environments update "Reporting box" --env "REGION=eu-west-1"
devic environments update "Reporting box" --unset-env REGION

# Wiring
devic environments connections "Reporting box"
devic environments connect "Reporting box" agent <agentId>
devic environments disconnect "Reporting box" agent <agentId>

# Snapshots — the saved machine state sessions start from
devic environments snapshot init "Reporting box"          # bake (or re-bake) the base
devic environments snapshot tenants "Reporting box"       # per-tenant snapshots
devic environments snapshot init-tenant "Reporting box" acme
devic environments snapshot delete-tenant "Reporting box" acme

# History and tooling
devic environments sessions list "Reporting box"
devic environments sessions get "Reporting box" <sessionId>
devic environments clis "Reporting box"
```

### Sandboxes

A real Linux machine, started on an environment. The lifecycle is explicit
because none of it is free: starting provisions and bills a machine, and
stopping is what saves the snapshot. Commands after `start` find the live
session on their own, so there is no id to carry around.

```bash
devic sandbox start "Reporting box" --timeout 15
devic sandbox status "Reporting box"

# A line of shell — quote it, because pipes and && belong inside
devic sandbox exec "Reporting box" 'cd /workspace && ./report.sh | tail -20'

# Files
devic sandbox ls "Reporting box" /workspace
devic sandbox cat "Reporting box" /workspace/report.log
devic sandbox write "Reporting box" /workspace/report.sh --file ./report.sh

devic sandbox stop "Reporting box"              # saves only if the snapshot is evolving
devic sandbox stop "Reporting box" --save       # bake a fixed snapshot
devic sandbox stop "Reporting box" --no-save    # throw the session away
```

Whether `stop` saves depends on the environment, matching the dashboard
terminal: an **evolving** snapshot saves by default, a **fixed** one does not
unless you pass `--save`. Saying nothing never overwrites a snapshot someone
froze on purpose.

### Provisioning a machine

Install dependencies once, bake them, and let every later run start from there
without being able to break it:

```bash
devic environments create --name "Build box" --runtime node24 --snapshots  # fixed by default

devic sandbox start "Build box" --timeout 20    # fresh machine, runs the init script
devic sandbox exec  "Build box" 'cd /workspace && npm install'
devic sandbox write "Build box" /workspace/report.py --file ./report.py
devic sandbox stop  "Build box" --save          # bake it

devic environments update "Build box" --evolving-snapshot   # let sessions evolve it
devic environments update "Build box" --fixed-snapshot      # freeze it again
```

`devic environments snapshot init "Build box"` does the same baking unattended
from the init script and the configured CLIs.

The environment's variables are injected into the machine, so a script reads
them as ordinary environment variables. That is the place for a database
password or an SSH key — not a thread message, which is stored and readable
back indefinitely.

### Projects

```bash
devic projects list
devic projects create --name "Support" --identifier support
devic projects threads <project>
devic projects costs daily <project> --start-date 2026-07-01
```

## JSON Input

For complex payloads, use `--from-json` with a file path or `-` for stdin:

```bash
# From file
devic agents create --from-json agent-config.json

# From stdin
echo '{"name":"My Agent","description":"Does things"}' | devic agents create --from-json -

# Pipe from another command
cat config.json | devic tool-servers create --from-json -
```

Payloads are checked client-side against a list of known **top-level** fields and
rejected with `INVALID_PAYLOAD` if something is unrecognised — including fields
newer than the CLI itself. Pass `--skip-validation` for those. Anything nested
(e.g. inside an agent's `assistantSpecialization`) is never checked, so it never
needs the flag.

## Polling & Streaming

When using `--wait`, the CLI polls async operations with exponential backoff and outputs NDJSON status lines to stdout:

```bash
devic assistants chat default -m "Analyze this data" --wait
# {"type":"chat_status","chatUid":"...","status":"processing","timestamp":1234567890}
# {"type":"chat_status","chatUid":"...","status":"completed","timestamp":1234567891}
# { ...final result... }

devic agents threads create <agentId> -m "Run analysis" --wait
# {"type":"thread_status","threadId":"...","state":"processing","tasks":[...],"timestamp":1234567890}
# {"type":"thread_status","threadId":"...","state":"completed","tasks":[...],"timestamp":1234567891}
# { ...final result... }
```

Polling parameters:
- **Chats**: 1s initial, 1.5x backoff, 10s max interval, 5min timeout
- **Threads**: 2s initial, 1.5x backoff, 15s max interval, 10min timeout

## Watching an execution

`--wait` blocks until the run finishes, which does not fit an agent driving the CLI from a
sandbox (commands there are killed at ~45s). `agents threads watch` is the incremental
alternative: it watches for a short window, reports **only what changed since the previous
call**, and says whether watching further is worth it.

```bash
devic agents threads watch <threadId> --wait 5 --window 35 --interval 3
devic assistants chats watch <chatUid> --assistant <identifier> --wait 5 --window 35
```

| Flag | Default | Meaning |
|---|---|---|
| `--wait <s>` | `0` | sleep before looking, so consecutive checks are spaced without an external `sleep` |
| `--window <s>` | `35` | how long to keep watching |
| `--interval <s>` | `3` | how often to re-check |
| `--since <cursor>` | — | only report activity after a cursor returned by an earlier watch |
| `--until <event>` | `change` | `change`, `approval` or `terminal` |
| `--with-tasks` | off | include the external tasks API (one extra HTTP call per check) |

`--wait` + `--window` must be **≤ 40s**.

State between calls lives in `~/.cache/devic/watch/<threadId>.json`: it holds the previous
fingerprint (state + message count + task signature), so a thread that sits in `processing`
while still producing messages is not mistaken for a stuck one — and vice versa. Records are
deleted when the thread finishes and pruned after 24h.

Exit codes drive the decision:

| Code | `reason` | What it means |
|---|---|---|
| 0 | `terminal` | finished (`completed` / `failed` / `terminated` / `approval_rejected`) |
| 10 | `approval_required` | a human has to approve or reject; nothing moves until then |
| 11 | `waiting_for_response`, `paused`, `limit_exceeded` | blocked on something external |
| 12 | `progress`, `window_elapsed` | still running — call again with the returned cursor |
| 13 | `stalled` | nothing changed across several consecutive checks |
| 1 | — | error (thread not found, bad budget, auth) |

For chats the same rules apply over the realtime view, with two differences worth knowing:
the assistant can block on a **client-side tool response** (exit 10 — only whoever declared the
tool can answer, over `POST /chats/:chatUid/tool-response`), and the realtime key **expires one
hour after the last update**. Once it does, the API rebuilds the response from the persisted
history and labels it `completed` whatever actually happened; `watch` flags that case rather
than reporting a synthetic success.

The `advice` field (`continue`, `slow_down`, `human_action_required`, `stop_polling`) and
`suggestedNext` carry the recommended cadence, and `diagnostics` explains *why* a thread is
not moving — disabled agent, agent at its concurrency limit, queue cron delay, pending
approval, scheduled resume time, no hot watchdog for wedged threads.

## Configuration

Credentials are stored in `~/.config/devic/config.json`. Environment variables take precedence:

| Variable | Description |
|----------|-------------|
| `DEVIC_API_KEY` | API key (overrides stored config) |
| `DEVIC_BASE_URL` | API base URL (default: `https://api.devic.ai`) |
| `DEVIC_USER` | Workspaces: person of the account to act as (userUID or email). `devic ws --as` wins over it |

## Requirements

- Node.js 20+
