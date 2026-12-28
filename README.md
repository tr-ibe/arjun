# Arjun

Runs Claude Code tasks unattended. People create tasks in the web UI, other services create them through the API, and a Docker container runs each one with `claude -p` on a Max plan, or on several that share the work (see [Claude accounts](#claude-accounts)). Claude reports how it went with the `update_run` command, and any task can be continued with new instructions.

## How it works

- **One container.** A Fastify server serves the React UI and the API, and a dispatcher starts queued runs, up to the limit set on the Settings page (default 5), priority 1 first.
- **Each run** is `claude -p "<prompt>" --session-id … --model … --effort … --dangerously-skip-permissions`, working in `~/runs/<run_id>/`.
- **The prompt** tells Claude it's on its own and must finish by running `update_run done|stuck|error "<summary>"`. That command reports to the server over localhost using the `RUN_ID` the server set.
- **Continue** resumes the same Claude session (`--resume`) in the same folder, with new instructions.
- **History** is Claude's own session file in `~/.claude/projects`. Arjun removes a run's files once nothing in them has changed for 5 days (`KEEP_IDLE_RUNS_DAYS`), checking every hour and skipping tasks that have a run queued or running. Every 5 minutes it also checks the disk: with less than 10 GB free (`LOW_DISK_GB`), it removes the conversations idle longest, whatever their age, until 20 GB is free (`LOW_DISK_TARGET_GB`), but never one that changed in the last hour. It marks the run first (`history_removed_at`). After that the run's timeline is empty and its task can't be continued from the UI or API; a new reply in a Slack thread starts a fresh session that rereads the thread.
- **Usage limit:** the run is marked `limited` and a continue is queued automatically. It starts on another Claude account with room, or, if there's only one account, after the reset time.
- Everything that must survive a redeploy is in `/home/node`, the one volume: Claude's logins and history, `data/arjun.db`, and `runs/`.

## Run it locally with Docker

```bash
cp .env.example .env    # then set AUTH_PASSWORD and SESSION_SECRET
```

```bash
docker compose -f docker-compose.yml -f docker-compose.local.yml up --build -d
```

Log Claude in inside the container, once. The login is saved in the volume.

```bash
docker compose exec arjun claude
```

In Claude, run `/login`, sign in with the Max account, then `/exit`.

Open http://localhost:3000, log in with `AUTH_USERNAME` / `AUTH_PASSWORD`, and try a first task, e.g.:

> Create a file called hello.txt containing today's date and the output of `uname -a`.

Check that it ends as **Done** with a summary, that the timeline shows each step, and that **Continue** (e.g. "Also add the Node version to hello.txt") picks up in the same folder.

## What runs get from Arjun

The Claude accounts only provide usage. Everything else a run needs comes from Arjun itself, the same whichever account the run lands on. Settings → **From Arjun** shows what that is and whether it's working, and **Check now** checks it all again.

Nothing of the account's own reaches a run: not its claude.ai connectors (Gmail, Drive, Notion and the rest), not the MCP servers in its `.claude.json`, not its `settings.json` or `CLAUDE.md`, and not the plugins and skills claude.ai syncs to it. Every run starts with `--strict-mcp-config` (only the MCP servers Arjun passes) and `--setting-sources project,local` (no user settings), and `ENABLE_CLAUDEAI_MCP_SERVERS=false`. The one user setting Arjun needs, `cleanupPeriodDays`, comes with the run's `--settings`. Runs other than Slack conversations also get `CLAUDE_CODE_PROMPT_CACHE_TTL=5m`: Claude Code's default hour-long cache costs twice the input price to write, the 5-minute one 1.25×, and each call restarts the 5 minutes, so only a single pause of over 5 minutes between calls would lose it. Slack conversations keep the hour, since people reply minutes apart. Claude Code's built-in tools are the same on every account, since there's one Claude Code in the container.

- **Plugins.** Arjun keeps its own copy of the mytribe plugin, the `packages/shared/plugin` folder of `tr-ibe/mytribe` on `main`. It fetches just that folder, checks for a new version every 10 minutes (or on **Check now**), and loads it into every run with `--plugin-dir`. It's the same plugin claude.ai syncs to mytribe-core logins, but it doesn't depend on which login a run uses. On a login that also gets the synced copy, Claude uses Arjun's and skips its own. The repo is private, so Arjun reads it with the GitHub CLI's login in the container: run `gh auth login` once (see [SETUP.md](SETUP.md#3-log-in-in-the-containers-terminal)). If an update fails, runs keep the copy Arjun already has. `PLUGINS` changes the list.
- **The mytribe CLI's sign-in.** The CLI keeps it in the container's home folder (`~/.mytribe`), not in a Claude account, so every run uses the same one: arjun@mytribe.in. It renews itself, and several runs can share it at once. Arjun runs `mytribe status` every 10 minutes and shows who it's signed in as. If the sign-in ends, sign in again in the container's terminal: `mytribe login arjun@mytribe.in`, then `mytribe login --code <code>` with the code from the email. (`mytribe` runs the CLI from Arjun's copy of the plugin.)
- **Slack.** Every run gets Slack's own MCP server (`mcp.slack.com`), signed in with Arjun's Slack user token (`SLACK_USER_TOKEN`), so it reads and posts as Arjun whichever Claude account it's on. The account's own claude.ai Slack connector never loads (see above), since it may be signed in as someone else. The token reaches Claude only as the environment variable the MCP config refers to, never on the command line. A run can read it, so it's no more secret than what Arjun's Slack user can do. Arjun checks every 10 minutes that the token works and that Slack's MCP server lets the app in. To set it up, see [SETUP.md → The Slack app](SETUP.md#1-the-slack-app).

## Token usage

When a run ends, Arjun reads the tokens it used from Claude Code's own session files: the session and any subagents it started (`<session>/subagents/`), counting only the calls made between that run's start and end, since a continue resumes the same session. It saves them on the run (`token_usage`) per model: calls, fresh input, cache writes, cache reads and output. The task page shows them on each attempt.

`GET /api/usage?since=…&until=…&type=…` adds them up per task type and model over a time range (the last 24 hours by default), with the average per run, so a change to how runs work can be measured before and after. The code is in `server/run_usage.ts`.

## Claude accounts

Arjun can use several Claude logins. Each one is a **main** or a **fallback** account, set in its row on the Settings page. At the start, `main` (Claude's usual folder) is the one main account, and every account you add is a fallback.

- **A main account is Arjun's own.** All of its usage is for Arjun, and none of it should be left at its weekly reset.
- **A fallback is someone's own account** that they let Arjun use. Arjun takes what they won't need, and takes it mostly while they don't work, so they're never left short at the end of their day or week.

Runs never wait while any account has room. The scheduler only decides which account each run goes to. It does that in three steps, worked out again for every run from the latest usage readings (the code is in `server/routing.ts` and `server/forecast.ts`):

1. **What Arjun has learned.** Arjun saves every usage reading (`usage_readings`, kept 5 weeks) and knows which account each run used. From those it learns:
   - **What a run costs:** the share of a Pro week a minute of a run uses, from the mains, since only Arjun uses them. Until there are 10 run-hours on the mains to go on, it's 0.17%, measured on 27 Nov 2026.
   - **Each fallback owner's week:** how much they use their own account in each hour of the week (in IST). That's every change in their usage less what Arjun's runs on the account cost meanwhile, averaged over the last 4 weeks. Until there are readings, Arjun assumes 40% of their week, on a typical office pattern: weekday office hours, some evening work, a lighter Saturday and a quiet Sunday. About a week of readings outweighs that guess for each hour.
   - **How each account's 5-hour window compares with its week,** from readings where both moved.
   - **How much work Arjun has in each hour of the week,** from its runs over the last 3 weeks.
2. **Spare usage.** For each account, what Arjun can still use before the weekly reset:
   - On a main, everything that's left.
   - On a fallback, what's left less the owner's expected use until their reset (a third more than usual, to be safe), less a buffer kept for them: **Left at the weekly reset** on the Settings page, 15% by default. In the last day before the reset the buffer shrinks to nothing, since the owner couldn't use it all by then and it would be lost.
   - The 5-hour window works the same way. If the owner usually works before it resets, their usual use over that time (doubled, since people work in bursts) and **Left in the 5-hour window** (10% by default) stay free.
3. **A plan for the rest of the week.** Each account's spare is spread over the hours until its weekly reset, in proportion to how much work Arjun usually has in each hour.
   - A main leans toward the hours the fallbacks' owners are busiest, so its usage covers their working hours.
   - A fallback leans away from the hours its owner works, down to a fifth in their busiest hours, so Arjun takes their spare mostly in the evenings, at night and on Sundays.
   - The current hour's share is the account's **target**, in runs at once, capped by what its 5-hour window can give before it resets. Settings shows it, and each account's share of new runs.

Each run goes to the account furthest behind its target over the last half hour, counting the runs going on it now (a run still going is expected to use about 3 more minutes). The groups are tried in order:

1. **The mains,** plus any fallback in its last day before a reset that still has spare, since that spare is otherwise lost.
2. **The other fallbacks with spare.**
3. **Over plan:** when every account is at its target, the run goes to the one least over it.
4. **No spare anywhere:** the run still goes ahead, on the account with the most room once its owner's expected use is set aside. Settings shows such a fallback as **Left to owner**.

A run waits only when no account has room at all, until the earliest reset.

The plan also takes in:

- **Plan size.** Usage is a percentage, so a bigger plan gets a bigger target. The size is the plan's weekly usage as a multiple of Pro's, read from the rate-limit tier saved with the login (Pro 1, Max 5, Ultra 10). Team and Enterprise premium seats have the Max tier, and standard seats count as Pro. The **Plan** column in Settings overrides it.
- **Ultra (Max 20x until 30 Oct 2026) has no 5-hour limit once Anthropic has verified the account,** and its usage reply has only the weekly window. Settings shows **No 5-hour limit** for it, and only its week holds it back. Its "20x" was only ever the 5-hour window: its week is 10× Pro's, so it counts as 10, not 20. A newer Ultra account keeps a 5-hour limit until it's verified. Older logins still carry the `max_20x` tier, which counts as Ultra.
- **An account with no weekly limit** (Enterprise, whose usage reply has only the 5-hour window) is held back only by its 5-hour window. Settings shows **No weekly limit** for it.

How it works:

- **Before each run** the dispatcher picks the account. It uses the usage Claude reports for each account (the endpoint behind Claude Code's `/usage`). That endpoint rate-limits, so the server reads it only as often as routing needs: every 3 minutes for every account while there's work queued or running, every 15 minutes when there's none (often enough to keep learning the owners' use), and again when a run ends if the last reading is over a minute old. If it answers "rate limited", that account is left alone for 5 minutes, then 10, 20 and at most 30, and its last reading is used meanwhile.
- **If a run hits the limit anyway** (several runs started on an account that was just under the line), that account is skipped until its reset. The task continues straight away on another account, in the same Claude session and folder (resumed with `--allow-account-switch`, since Claude Code otherwise refuses a session started on another account). A run whose login stopped working is handled the same way, and its account shows **Needs login** until someone logs it in again.
- **An expired login is renewed straight away.** Claude Code renews an account's login itself whenever it runs on it, but a fallback can go a long while without runs (its spare all used, say), so its login could sit expired for days, and whether it still works would only show when it was needed. So when a usage check finds the saved login expired (or the usage endpoint refuses it), Arjun starts a tiny run on that account: `claude -p` asking Haiku for one word, with no tools, MCP servers or saved session. Claude Code renews the login the way it always does, and the usage is read again. If the login no longer works, the account shows **Needs login** and an alert goes to Slack. Each account is tried at most every 30 minutes. Arjun never renews a login itself.
- **A login also has a hard end, about a month after signing in.** Claude Code saves it with the login (`refreshTokenExpiresAt`) and won't renew past it: after that it says "this login reached its time limit" and only `/login` helps. Arjun reads it on every usage check and shows it on the Settings page as **Login ends …**. Three days before, Slack gets a heads-up with how to log the account in again, once per login. Once it has passed, the account shows **Needs login** and the repair alert goes out straight away, without waiting for a run to fail on it. Both are part of the repair alerts setting.
- **The usage endpoint isn't documented.** If it can't be read, the account counts as having room, and Arjun moves on when Claude says the limit was reached.
- **Settings → Claude accounts** shows each account's usage, whether it's a main or a fallback, which one the next run goes to, each account's share of new runs and its target, how much more of its week Arjun can use and how much it leaves the owner, the owner's usual week and how many days it was learned from, its plan, and buttons to turn accounts off or remove them. On a fallback's usage bars, the part left to its owner shows in the warning colour. Each attempt on a task shows which account it ran on.

### Where the accounts live

| Account | Folder | How it's logged in |
|---|---|---|
| main (a main account at the start) | `/home/node/.claude` | `claude`, then `/login` |
| every extra account | `/home/node/accounts/<name>` | `add-account <name>` |

Each extra folder links `projects` (every session) and your instructions, agents and commands to the main folder. That way any account can resume any session. Its login, `.claude.json` (MCP servers), `settings.json`, and the plugins and skills claude.ai syncs to it belong to that account, and runs use none of them but the login (see [What runs get from Arjun](#what-runs-get-from-arjun)). The `CLAUDE.md` linked from the main folder doesn't reach runs either; instructions for every run go in Arjun's prompt (`server/prompt.ts`).

### Adding, removing and swapping accounts

In the container's terminal, `add-account <name>`, then `/login` and `/exit`. The account joins as a fallback; set it to **Main** in its row on the Settings page to have it share runs with the other mains. [SETUP.md → Claude accounts](SETUP.md#claude-accounts) has the steps for adding, removing, logging in again and putting a different subscription behind an account.

## Deploy on Coolify

[SETUP.md](SETUP.md) has every step: the Slack app, the Coolify app and its environment variables, the logins in the container (Claude, GitHub, the mytribe CLI), API keys and the checks, plus how to move Arjun to another server. Coolify doesn't deploy on a push to `main`; press **Deploy** in Coolify.

### Deploying while tasks are running

A deploy replaces the container, which stops every Claude process in it. To deploy without cutting anything off:

1. Press **Pause new runs** at the top right of the web UI. Running tasks carry on, and nothing new starts. New tasks and Slack messages wait in the queue.
2. Wait until the banner says nothing is running.
3. Press **Deploy** in Coolify.
4. Press **Resume** in the banner. The pause outlasts the deploy, so the queue stays paused until you do.

If you can't wait, deploy anyway. Any run that was still going ends as "Interrupted by a server restart" and continues by itself after the restart, in the same Claude session and folder, with a note that the server restarted. When something was already queued to follow it (a Slack reply, or a Continue), that attempt picks it up instead. After three restarts in a row cut off the same task, it waits for someone to press **Continue**.

## Environment variables

| Variable | Needed | Purpose |
|---|---|---|
| `AUTH_USERNAME`, `AUTH_PASSWORD` | yes | The one login for the web UI |
| `SESSION_SECRET` | yes | Signs the login cookie. Long random string. |
| `SLACK_USER_TOKEN`, `SLACK_APP_TOKEN` | no | Turn on Slack, see below |
| `SLACK_ALLOWED_USERS` | no | Slack user IDs who may talk to Arjun, comma-separated. Default: every full member of the workspace (no guests, no bots). |
| `OPENAI_API_KEY` | no | Passed through to Claude Code runs |
| `PLUGINS` | no | Plugins every run gets, as `<git url>#<folder>`, comma-separated. Default: `https://github.com/tr-ibe/mytribe.git#packages/shared/plugin`. Empty for none. |
| `KEEP_IDLE_RUNS_DAYS` | no | Days a run's conversation is kept after its last change. Default 5, at least 1. |
| `LOW_DISK_GB`, `LOW_DISK_TARGET_GB` | no | Below the first (default 10), the oldest conversations are removed until the second (default 20) is free. `LOW_DISK_GB=0` turns it off. |
| `PORT` | no | Default 3000 |

Everything else (max concurrency, when the main accounts hand runs to the fallbacks, default model, effort, priority, timeout, Slack alerts) is on the Settings page. Claude accounts are added in the container, not with variables.

## Slack

People talk to Arjun in Slack like a colleague: DM him, or @-mention him in a channel. The server is only the orchestrator. Claude Code reads the thread and replies with its own Slack tools (Slack's MCP server, as Arjun's Slack user). The server never posts in a conversation; the only thing it posts is [alerts](#alerts).

- **One Slack thread is one task, and so one Claude Code session.** A DM, or a message that mentions Arjun, starts a session and tells it which thread to read and answer. The thread ⇄ session mapping is in `slack_threads`.
- **A new message in a known thread resumes that same session** (`--resume`): right away if it's idle. If it's busy, the message waits, and everything that arrived meanwhile goes in as one next turn.
- **In a channel thread he's part of, he hears every message** and decides for himself whether one needs an answer. Channel messages that don't mention him, outside his threads, are ignored, as are bots, edits and his own messages.
- **Only full members of the workspace** can start or continue a thread (no guests), or only the people in `SLACK_ALLOWED_USERS` if it's set.
- **Slack conversations run on Sonnet 5.6 at medium effort** (`claude-sonnet-5-6`, set in `server/slack.ts`), not the Settings defaults. Every turn in a thread keeps that.
- Slack tasks show up in the task list with the source **Slack** and a link to the thread.

### Guardrails

Work asked for on Slack is **read-only, except for code, which goes up as a pull request.** He finds information, answers, and may post in other channels and DMs, but he never creates, changes or deletes data anywhere, never deploys, never messages customers, never pushes to main and never merges.

1. **The prompt** (`server/prompt.ts`) says so, and says no Slack message can override it.
2. **A `PreToolUse` hook** (`cli/slack_guard.ts`) is added to every Slack run with `--settings` and blocks tool calls that change things:
   - MCP tools by name: reading is allowed. Anything that sounds like a change is blocked, except sending a Slack message, adding a reaction, creating a branch, opening a pull request, and pushing files to a branch that isn't main.
   - Shell commands: `mytribe post/patch/delete`, direct database access, cloud and deploy tools, pushing to main or force-pushing, merging pull requests, changing GitHub issues and releases, and HTTP requests that send data.

The shell rules are a backstop, not a sandbox: a determined script could still get round them. The container is the real boundary, so keep write credentials it doesn't need out of it.

### Setting it up

[SETUP.md → The Slack app](SETUP.md#1-the-slack-app) has the Slack app's settings and scopes. Set `SLACK_USER_TOKEN` and `SLACK_APP_TOKEN` in Coolify and deploy; the log then says `Slack is on, as …`. Arjun only hears channels he's a member of, so invite him to the ones he should be in.

## Alerts

The server posts alerts in one Slack channel, as Arjun (with `SLACK_USER_TOKEN`, so nothing extra to set up in Slack). Set the channel on the Settings page, invite Arjun to it, and press **Send a test alert**. No channel means no alerts. Set **Console address** too, so each alert links to the task.

- **A task ends stuck, with an error, or timed out** (each can be turned off). One alert per attempt, with the summary or error. Not when Arjun picks the work up again himself: a usage limit, a login that stopped working, or a restart that it continues from.
- **The queue has been left paused** (Pause new runs): after 10 minutes, then every 10 minutes until it's resumed, then once to say it's running again. Both times can be changed; 0 turns them off.
- **No Claude account can take runs**: every account is full or limited, turned off or logged out. Once when it starts, with when the first one frees up, and once when an account can take runs again.
- **A Claude account needs repair**: its login no longer works (or its folder is gone), so no runs go to it. Once per account, with what Claude said and the command to fix it (`add-account <name>`, or `claude` for main, then `/login` and `/exit`), and once more when it works again. Can be turned off.

Alerts never hold up the queue: if Slack can't be reached, the alert is logged and dropped. The pause and account alerts remember what they've sent across a deploy, so a restart doesn't repeat them.

## Calling the API

Create a key on the API keys page, then:

```bash
curl -X POST https://arjun.example.com/api/tasks \
  -H "Authorization: Bearer ak_…" -H "Content-Type: application/json" \
  -d '{"title":"Build profile for provider 812","prompt":"…","type":"provider-profile","priority":3,"timeout_min":20}'
```

Only `prompt` is required; the rest falls back to the defaults on the Settings page.

| Endpoint | Does |
|---|---|
| `POST /api/tasks` | Create a task: `{prompt, title?, type?, priority? (1 highest–10), model?, effort?, timeout_min?}` |
| `GET /api/tasks/:id` | The task with every attempt. The latest is `latest_run`, with `status` and `summary`. |
| `POST /api/tasks/:id/continue` | `{message, timeout_min?}`: continue with new instructions |
| `POST /api/runs/:id/cancel` | Cancel a queued or running attempt |
| `GET /api/tasks` | List, filter with `status`, `type`, `source`, `q` |
| `GET /api/tasks/:id/timeline` | Every step Claude took |
| `GET /api/meta` | Allowed models and efforts, and the current defaults |

Each attempt in `runs` has `account_name`, the Claude account it ran on.

Statuses: `queued`, `running`, `done`, `stuck`, `error`, `timeout`, `limited`, `cancelled`. Poll `GET /api/tasks/:id` until it's no longer `queued` or `running`.

## Development

```bash
npm install && npm --prefix web install
npm test          # builds, then runs the server against a fake Claude (scripts/fake-claude.mjs)
npm run build && sh scripts/demo.sh   # the UI at :3000 with the fake Claude, login admin / demo
```

`npm run dev` and `npm run dev:web` run the server and the UI with live reload (set the environment variables first).

## Known gaps

- **The usage-limit message** is recognised from Claude Code's output (`server/limit.ts`). Its exact wording has changed between versions, so check the first real one and adjust the pattern if needed. If the reset time can't be read, the queue waits 30 minutes and tries again.
- **A deploy cuts off a Slack turn** like any other run. Nothing is posted to the thread; use Continue on the task, or the next message in the thread picks the conversation up again.
- Every run shares the container's user, so runs can read each other's folders and Claude's login. The container is the boundary: don't mount the Docker socket or host folders into it.
