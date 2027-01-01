# dsh-AgentOS

**Agent OS on DeepSeek Harness (DSH)**: one Manager Session is the person's interface; it plans a goal into work
units, assigns each to a sub-agent in its own workspace directory, learns compact memory from finished tasks, and
lets the person review, refine, answer questions and take over any sub-agent.

This repository started from the open-source
[`deepseek-ai/dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype) research prototype
and was changed into an Agent OS: the GitHub/Feishu "proactive agent" flow is replaced by a person ⇄ Manager flow.

## What it is

- **Manager** (a DSH Session, role `manager`) receives the person's goal and plans work units. Its plan says, for
  each unit: a title, instructions, and which sub-agent runs it — either an existing one to **reuse** (its summary
  matches) or a new one with a name, a **workspace directory**, a summary and reuse tags.
- **Sub-agents** are DSH worker Sessions, one per agent (`worker-<agent id>`), each running in its own workspace
  directory. A reused agent keeps its Session and context, so a later similar unit continues its earlier work.
- **The Manager page** (its own sidebar entry above the workspace list) shows task cards, each with its sub-agents
  as `folder + agent name`, their states and results; it has a large goal hero, a **任务验收 (Review task)** window
  with detailed results, **完成任务 (Complete task)** and a **继续迭代 (Continue refining)** box that sends a further
  requirement back to the Manager.
- **Questions**: a sub-agent asking a person (`ask_user_question`) appears as a prominent banner at the top of the
  Manager page; the person answers there and the sub-agent goes on.
- **Memory** (its own sidebar entry beside Manager): after a task is completed (or refined), the Manager writes a few
  compact memories — where a kind of work lives, the person's habits, lessons. Before planning, the relevant memories
  are retrieved and given to the Manager, so it knows the computer's folders and the person's ways.
- **Tools for the Manager**: `manager_agents`, `manager_task`, `manager_agents_read` (what it knows),
  `manager_ls` / `manager_find` (look at the computer's folders before choosing a workspace).
- **Failure monitoring**: a sub-agent turn that fails (an `agent/error` or a turn ended not as completed) is noticed;
  the Manager is given the error and the sub-agent's recent context (last message, recent tool calls and results) and
  decides whether to resume the same agent with new instructions, reassign the work, or give up.
- **Reuse**: an agent's summary is updated from each finished unit, so the next task finds it again; tags and
  `reused` marks are shown on cards.

## Install (WSL / Linux)

```sh
# DSH (DeepSeek Harness) must be installed, e.g. with @deepseek-ai/dsh
git clone https://github.com/JinTailin/dsh-AgentOS dsh-AgentOS
cd dsh-AgentOS
pnpm install
pnpm build
# a profile for the plugin, e.g. `agentos`:
dsh agentos --from-default-profile web --dump-config > /dev/null
# stateDir is required in ~/.dsh/profiles/agentos/cordis.patch.yml, see docs/006-deployment.md
dsh plugin --profile agentos add "link:$PWD"
dsh agentos --no-open   # open the token URL it prints
```

A minimal profile patch (`~/.dsh/profiles/agentos/cordis.patch.yml`):

```yaml
- id: webserver
  config:
    host: 127.0.0.1
    port: 3082
- id: dsh-superagent
  config:
    stateDir: /home/<user>/.dsh/state/agentos
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: <provider>
    model: <model>
```

`stateDir` must be an absolute path. The Manager page is the sidebar entry **Manager**; **记忆 (Memory)** sits next
to it. Page title is shown as *Agent OS*.

## Development

```sh
pnpm typecheck && pnpm test && pnpm build   # or: pnpm check
```

The code lives under `src/`: `src/core` (Task, Agent, WorkUnit, Memory, Manager), `src/app` (runtime, Manager
Session planning, recovery, HTTP API, views), `src/client` (the Manager, Memory pages and sidebar entries),
`prompts/manager.md` (the Manager Session's prompt).

## Credits and license

Based on the `dsh-superagent` research prototype by the DeepSeek Harness team (MIT).

MIT — see [LICENSE](LICENSE).
