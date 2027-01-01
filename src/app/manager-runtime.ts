/** Manager runtime: turns a person's goal into a plan, assigns it to sub-agents, and runs each work unit in its agent's Session. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { mkdirSync } from 'node:fs'
import { key, type Agent as DomainAgent, type ManagerForExecutor, type ManagerForPeople, type ManagerForRead, type Memory, type Task,
  type WorkUnit, type WorkUnitPlan } from '../core/index.ts'
import { resolveRoleModel } from './role-models.ts'
import type { Prompts } from './prompts.ts'
import type { Sessions } from './sessions.ts'
import type { Store } from './store.ts'
import { KV } from '../kv.ts'
import { extractMemories, extractPlan } from './manager-plan.ts'

/** The Manager Session's id; one per installation, so a Manager carries its conversation across tasks. */
export const managerSessionId = (masterId: string): string => `manager-${masterId}`

/** Dependencies the Manager runtime reads; it never touches the Store directly. */
export interface ManagerHost {
  readonly context: Context
  readonly store: Pick<Store, 'settings' | 'get' | 'set'>
  readonly sessions: Pick<Sessions, 'ensure' | 'prompt' | 'holds'>
  readonly prompts: Pick<Prompts, 'compose'>
  readonly masterId: string
  readonly machine: { readonly stateDir: string }
  readonly manager: ManagerForPeople & ManagerForExecutor & ManagerForRead
  closing(): boolean
}

interface Running { controller: AbortController; promise: Promise<void> }

/**
 * The Manager's work loop. A submitted task is planned by the Manager Session (a DSH Session whose tools read the agents and
 * workspace, then answer with a plan); each work unit is sent to its agent's Session, which runs in that agent's directory.
 * A reused agent keeps its Session, so the second unit continues from the agent's first conversation.
 */
export class ManagerRuntime {
  private readonly running = new Map<string, Running>()
  constructor(private readonly host: ManagerHost) {}

  /** The Manager Session's id for this installation. */
  get sessionId(): string { return managerSessionId(this.host.masterId) }

  /** Ensures the Manager Session exists (in the state directory) and returns it. */
  async ensure(): Promise<Agent> {
    return this.host.sessions.ensure(this.sessionId, this.host.machine.stateDir, 'Manager', 'manager')
  }

  /**
   * Runs a person's request: submit the task, ask the Manager Session for a plan, dispatch it. Returns after the plan is
   * dispatched; each work unit then runs in its own agent's Session.
   */
  async start(goal: string, workspace?: string): Promise<{ task: Task; units: WorkUnit[] }> {
    const task = this.host.manager.submitTask(goal, workspace)
    const plan = await this.plan(task)
    const dispatched = this.host.manager.dispatchTask(task.id, plan)
    for (const unit of dispatched.units) this.launch(unit)
    return { task: dispatched.task, units: dispatched.units }
  }

  /** Asks the Manager Session for a plan for `task`: the agents it knows and the workspace, answered as a JSON array. */
  private async plan(task: Task): Promise<WorkUnitPlan[]> {
    const agent = await this.ensure()
    const agents = this.host.manager.listAgents().map(item => this.agentCard(item))
    const memories = this.memoryCards(task.goal)
    const requestId = key('manager-plan', task.id)
    const prompt = JSON.stringify({ kind: 'task', task_id: task.id, goal: task.goal, ...task.workspace ? { workspace: task.workspace } : {},
      agents, memories, note: 'Plan this task into work units. Reuse an agent whose summary matches; otherwise give a name, directory and summary. '
        + 'Use the memories about folders and the person\'s ways. '
        + 'Answer with JSON: {"units":[{"title","instructions","reuse_agent_id"?,"agent_name"?,"directory"?,"summary"?,"tags"?}]}' })
    await this.host.sessions.prompt(agent.id, requestId, prompt, 'queue')
    await agent.whenIdle()
    const text = lastAssistantText(agent)
    return extractPlan(text)
  }

  /**
   * A person reviewed a task and asked for more: sends the requirement with each agent's work unit (its task and its
   * output) to the Manager Session, which answers a new plan. The Manager may refine an agent's work (reuse) or assign
   * other agents. The new work units are dispatched and launched like the first round's.
   */
  async refine(taskId: string, requirement: string): Promise<{ task: Task; units: WorkUnit[] }> {
    const task = this.host.manager.requestRefinement(taskId, requirement)
    // A refinement is also a signal: the person was not satisfied. The Manager learns from it as well.
    this.learn(task.id)
    const plan = await this.planRefinement(task, requirement)
    const dispatched = this.host.manager.dispatchTask(task.id, plan)
    for (const unit of dispatched.units) this.launch(unit)
    return { task: dispatched.task, units: dispatched.units }
  }

  /** Asks the Manager Session to plan the next round for `task` from a person's further requirement. */
  private async planRefinement(task: Task, requirement: string): Promise<WorkUnitPlan[]> {
    const agent = await this.ensure()
    const memories = this.memoryCards(`${task.goal} ${requirement}`)
    const units = this.host.manager.listWorkUnits(task.id).map(unit => {
      const item = this.host.manager.getAgent(unit.agentId)
      return { unit_id: unit.id, title: unit.title, instructions: unit.instructions, state: unit.state,
        result: unit.result ?? '', agent_id: item.id, agent_name: item.name, directory: item.directory, summary: item.summary }
    })
    const requestId = key('manager-refine', task.id, String(task.refinements?.length ?? 0))
    const prompt = JSON.stringify({ kind: 'refinement', task_id: task.id, goal: task.goal,
      requirement: task.refinements?.at(-1)?.text ?? requirement, units,
      agents: this.host.manager.listAgents().map(item => this.agentCard(item)),
      memories,
      note: 'A person reviewed the task and gave a further requirement. Decide whether to refine the same sub-agent\'s work '
        + '(reuse its agent_id, an agent already has its session, directory and summary) or assign another agent. '
        + 'Answer with the full plan of new units: {"units":[{"title","instructions","reuse_agent_id"?,"agent_name"?,"directory"?,"summary"?,"tags"?}]}' })
    await this.host.sessions.prompt(agent.id, requestId, prompt, 'queue')
    await agent.whenIdle()
    return extractPlan(lastAssistantText(agent))
  }

  /** Normalized card of an agent, as the Manager Session reads it when deciding whether to reuse one. */
  private agentCard(item: DomainAgent) {
    return { agent_id: item.id, name: item.name, directory: item.directory, summary: item.summary,
      tags: item.tags.map(tag => tag.id), session: item.sessionId }
  }

  /** The memories relevant to a goal, as cards the Manager Session reads; each use is counted. */
  private memoryCards(goal: string) {
    const memories = this.host.manager.relevantMemories(goal)
    if (memories.length) this.host.manager.useMemories(memories.map(memory => memory.id))
    return memories.map(memory => this.memoryCard(memory))
  }
  private memoryCard(memory: Memory) {
    return { memory_id: memory.id, kind: memory.kind, text: memory.text,
      ...memory.directory ? { directory: memory.directory } : {}, keywords: memory.keywords }
  }

  /**
   * Launches a work unit in its agent's Session: ensures the agent's Session in its own directory, sends the unit's
   * instructions, and waits for the turn. Marks the unit running while it works and settles it with the agent's last words
   * as the updated summary when the turn ends. A person's intervention in the Session is just another turn before it.
   */
  launch(unit: WorkUnit): void {
    if (this.running.has(unit.id)) return
    const controller = new AbortController()
    const promise = (async () => {
      const agent = this.host.manager.getAgent(unit.agentId)
      // A sub-agent's workspace directory may not exist yet: create it before DSH resolves the Session's workspace.
      mkdirSync(agent.directory, { recursive: true })
      const session = await this.host.sessions.ensure(agent.sessionId, agent.directory, agent.name, 'worker')
      this.host.manager.unitStarted(unit.id)
      await this.host.sessions.prompt(session.id, key('unit', unit.id), JSON.stringify({ kind: 'work_unit', unit_id: unit.id,
        task_id: unit.taskId, title: unit.title, instructions: unit.instructions, agent_summary: agent.summary }), 'queue')
      await session.whenIdle()
      if (this.host.closing() || controller.signal.aborted) return
      const text = lastAssistantText(session)
      this.host.manager.unitSettled(unit.id, 'done', text || `Finished: ${unit.title}`)
    })().catch(error => {
      if (this.host.closing()) return
      this.host.manager.unitSettled(unit.id, 'failed', `Failed: ${error instanceof Error ? error.message : String(error)}`)
    }).finally(() => { this.running.delete(unit.id) })
    this.running.set(unit.id, { controller, promise })
  }

  /** Stops a work unit: cancels its agent turn, then records the unit as failed with the reason. */
  stop(unitId: string, reason = 'Stopped by a person'): void {
    const unit = this.host.manager.getWorkUnit(unitId)
    const running = this.running.get(unitId)
    running?.controller.abort()
    const agent = this.host.manager.getAgent(unit.agentId)
    this.host.context.agents.get(agent.sessionId as SessionId)?.cancel({ kind: 'user' }, { keepInbox: true })
    this.host.manager.stopUnit(unitId, reason)
  }

  /** Stops every running work unit and waits for the turns to settle (shutdown). */
  async stopAll(): Promise<void> {
    for (const [unitId] of this.running) this.stop(unitId, 'Manager stopped')
    await Promise.allSettled([...this.running.values()].map(item => item.promise))
  }

  /**
   * After a restart, launches the work units that were queued or running when the host stopped, oldest first, so a
   * person's task is not stranded. A unit whose agent's directory is gone is failed by launch's catch and shown as such.
   */
  resume(): void {
    for (const unit of this.host.manager.listWorkUnits().filter(item => item.state === 'queued' || item.state === 'running')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))) this.launch(unit)
  }

  /**
   * Learns from a task a person accepted (or kept refining): asks the Manager Session for one to five compact memories —
   * where this kind of work lives, how the person likes it, what went right or wrong, including a refinement a person
   * asked for — and stores each. Best effort: a failure or an unparsable answer leaves no memory and never fails the
   * completion.
   */
  learn(taskId: string): void {
    void this.learnNow(taskId).catch(error => { this.host.context.logger.warn('dsh-superagent: Manager memory failed: %s', String(error)) })
  }
  /** The async body of `learn`, for a caller that wants to wait. */
  async learnNow(taskId: string): Promise<void> {
    const task = this.host.manager.getTask(taskId)
    const agent = await this.ensure()
    const units = this.host.manager.listWorkUnits(task.id).map(unit => {
      const item = this.host.manager.getAgent(unit.agentId)
      return { title: unit.title, instructions: unit.instructions, state: unit.state, result: unit.result ?? '',
        agent_name: item.name, directory: item.directory }
    })
    const existing = this.host.manager.listMemories().map(memory => memory.text).slice(0, 20)
    const requestId = key('manager-learn', task.id, String((task.refinements ?? []).length))
    const prompt = JSON.stringify({ kind: 'learn', task_id: task.id, goal: task.goal,
      refinements: (task.refinements ?? []).map(item => item.text), units, existing_memories: existing,
      note: 'A person finished this task. Write at most 5 compact memories that will help plan similar tasks later: '
        + 'where this kind of work lives (kind directory, with its directory), the person\'s habits, and lessons from what '
        + 'a refinement asked for. Each text at most 200 characters, in the person\'s language. Skip anything already in '
        + 'existing_memories. Answer with JSON only: {"memories":[{"kind":"directory|habit|lesson","text","directory"?,"keywords"?}]}' })
    await this.host.sessions.prompt(agent.id, requestId, prompt, 'queue')
    await agent.whenIdle()
    const items = extractMemories(lastAssistantText(agent))
    const seen = new Set(this.host.manager.listMemories().map(memory => memory.text))
    for (const item of items) {
      if (seen.has(item.text)) continue
      seen.add(item.text)
      this.host.manager.remember(task.id, { kind: item.kind, text: item.text,
        ...(item.directory ? { directory: item.directory } : {}), keywords: item.keywords ?? [] })
    }
  }
}

/** The text of an agent Session's latest assistant message, or ''. */
export function lastAssistantText(agent: Agent): string {
  const last = agent.session.snapshotEvents().filter(event => event.type === 'assistant/message').at(-1)
  if (!last || last.type !== 'assistant/message') return ''
  return last.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
}
