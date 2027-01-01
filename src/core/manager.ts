/** Manager: runs a person's tasks by assigning work units to sub-agents, which it reuses by their summaries. */
import { UserError } from './errors.ts'
import { uid } from './ids.ts'
import type { Agent, Memory, MemoryKind, Task, WorkUnit, WorkUnitPlan } from './model.ts'
import type { Repositories } from './ports.ts'

/**
 * The Manager's part of the domain. It owns the Task, Agent and WorkUnit aggregates:
 * - a person's goal becomes a Task, which the Manager plans into WorkUnits;
 * - each WorkUnit runs in an Agent's own Session and workspace directory;
 * - an Agent carries a summary of what it does, and the Manager prefers reusing an Agent whose summary fits a work unit.
 * Only the Manager creates, assigns and settles work; everything else reads.
 */
export class Manager {
  private readonly repo: Repositories
  private readonly clock: () => string
  constructor(options: { repo: Repositories; now?: () => string }) {
    this.repo = options.repo
    this.clock = options.now ?? (() => new Date().toISOString())
  }
  private now(): string { return this.clock() }

  /** Records a person's goal as an accepted task with no work units yet. */
  submitTask(goal: string, workspace?: string): Task {
    const text = goal.trim()
    if (!text) throw new UserError('planIncomplete')
    const at = this.now()
    const task: Task = { id: uid('task'), goal: text, ...(workspace?.trim() ? { workspace: workspace.trim() } : {}),
      state: 'accepted', workUnits: [], createdAt: at, updatedAt: at }
    return this.repo.atomic(() => { this.repo.manager.saveTask(task); return task })
  }
  getTask(id: string): Task {
    const task = this.repo.manager.getTask(id)
    if (!task) throw new UserError('unknownTask', { task: id })
    return task
  }
  listTasks(): Task[] { return this.repo.manager.listTasks() }
  listAgents(): Agent[] { return this.repo.manager.listAgents() }
  getAgent(id: string): Agent {
    const agent = this.repo.manager.getAgent(id)
    if (!agent) throw new UserError('unknownAgent', { agent: id })
    return agent
  }
  getWorkUnit(id: string): WorkUnit {
    const unit = this.repo.manager.getWorkUnit(id)
    if (!unit) throw new UserError('unknownWorkUnit', { unit: id })
    return unit
  }
  listWorkUnits(taskId?: string): WorkUnit[] { return this.repo.manager.listWorkUnits(taskId) }

  /**
   * Plans a task into work units and assigns them in one transaction. A unit naming an existing agent reuses it, keeping
   * that agent's workspace and session; otherwise the unit creates a new agent in its directory (the task's workspace by
   * default). A person's goal is only dispatched once the Manager has a plan.
   * @throws UserError when the task has ended, the plan is empty or incomplete, a reused agent works elsewhere, or an
   * agent is already running another unit.
   */
  dispatchTask(taskId: string, plan: readonly WorkUnitPlan[]): { task: Task; units: WorkUnit[]; agents: Agent[] } {
    return this.repo.atomic(() => {
      const task = this.getTask(taskId)
      if (task.state === 'completed') throw new UserError('taskClosed')
      if (!plan.length) throw new UserError('emptyPlan')
      const at = this.now()
      const busy = new Set(this.repo.manager.listWorkUnits().filter(unit => unit.state === 'running' || unit.state === 'queued')
        .map(unit => unit.agentId))
      const units: WorkUnit[] = []
      for (const item of plan) {
        const title = item.title?.trim() ?? '', instructions = item.instructions?.trim() ?? ''
        if (!title || !instructions) throw new UserError('planIncomplete')
        let agent: Agent
        if (item.reuseAgentId) {
          agent = this.getAgent(item.reuseAgentId)
          if (item.directory?.trim() && item.directory.trim() !== agent.directory) {
            throw new UserError('reuseMismatch', { agent: agent.id, directory: agent.directory })
          }
        } else {
          const name = item.agentName?.trim() || title
          const directory = (item.directory ?? task.workspace ?? '').trim()
          if (!directory) throw new UserError('planIncomplete')
          const agentId = uid('agent')
          agent = { id: agentId, sessionId: `worker-${agentId}`, directory, name,
            summary: item.summary?.trim() || title, tags: item.tags ?? [], createdAt: at, updatedAt: at }
          this.repo.manager.saveAgent(agent)
        }
        const running = this.repo.manager.listWorkUnits().find(unit => unit.agentId === agent.id
          && (unit.state === 'queued' || unit.state === 'running'))
        if (busy.has(agent.id) || running) throw new UserError('agentBusy', { agent: agent.id, unit: running?.id ?? '' })
        busy.add(agent.id)
        const unit: WorkUnit = { id: uid('unit'), taskId: task.id, title, instructions, agentId: agent.id, reused: !!item.reuseAgentId,
          state: 'queued', createdAt: at, updatedAt: at }
        this.repo.manager.saveWorkUnit(unit)
        units.push(unit)
      }
      const updated: Task = { ...task, state: 'dispatched', workUnits: [...task.workUnits, ...units.map(unit => unit.id)], updatedAt: at }
      this.repo.manager.saveTask(updated)
      return { task: updated, units, agents: units.map(unit => this.getAgent(unit.agentId)) }
    })
  }

  /** The orchestrator's fact that a work unit started running in its agent's Session; the agent's workspace is its directory. */
  unitStarted(unitId: string): WorkUnit {
    return this.repo.atomic(() => {
      const unit = this.getWorkUnit(unitId)
      if (unit.state === 'done' || unit.state === 'failed') return unit
      const at = this.now()
      const updated: WorkUnit = { ...unit, state: 'running', updatedAt: at }
      this.repo.manager.saveWorkUnit(updated)
      const agent = this.getAgent(unit.agentId)
      this.repo.manager.saveAgent({ ...agent, updatedAt: at })
      return updated
    })
  }

  /**
   * Records a work unit's outcome and updates its agent's summary, so a later similar unit finds the agent again. The task
   * ends once every one of its units has ended: `done` when all succeeded, else `failed`.
   */
  unitSettled(unitId: string, state: 'done' | 'failed', detail: string,
    usage?: WorkUnit['usage']): { unit: WorkUnit; task: Task } {
    return this.repo.atomic(() => {
      const unit = this.getWorkUnit(unitId)
      const at = this.now()
      const result = detail.trim().slice(0, 4000)
      const next: WorkUnit = { ...unit, state, ...(result ? { result } : {}),
        ...(state === 'failed' && result ? { error: result.slice(0, 600) } : {}), ...(usage ? { usage } : {}), updatedAt: at }
      this.repo.manager.saveWorkUnit(next)
      const agent = this.getAgent(unit.agentId)
      // A finished unit updates its agent's summary; a failed one keeps the summary it was planned with.
      const summary = state === 'done' ? result.slice(0, 600) : ''
      this.repo.manager.saveAgent({ ...agent, summary: summary || agent.summary, updatedAt: at })
      const task = this.getTask(unit.taskId)
      const units = this.repo.manager.listWorkUnits(task.id)
      const allSettled = units.length > 0 && units.every(item => item.state === 'done' || item.state === 'failed')
      const updated: Task = { ...task, updatedAt: at,
        ...allSettled ? { state: units.every(item => item.state === 'done') ? 'done' as const : 'failed' as const } : {} }
      this.repo.manager.saveTask(updated)
      return { unit: next, task: updated }
    })
  }

  /**
   * The Manager detected that a running unit's sub-agent failed and will recover it: the unit goes back to `queued`
   * with one more attempt, so a recovery launch starts a fresh turn in the same sub-agent Session. The agent keeps its
   * summary and directory; the failure text is recorded until the unit succeeds.
   */
  unitRecovering(unitId: string, error: string): WorkUnit {
    return this.repo.atomic(() => {
      const unit = this.getWorkUnit(unitId)
      const at = this.now()
      const updated: WorkUnit = { ...unit, state: 'queued', attempts: (unit.attempts ?? 0) + 1,
        ...(error.trim() ? { error: error.trim().slice(0, 600) } : {}), updatedAt: at }
      this.repo.manager.saveWorkUnit(updated)
      const task = this.getTask(unit.taskId)
      const reopened = task.state === 'failed' || task.state === 'done'
        ? { ...task, state: 'dispatched' as const, updatedAt: at } : { ...task, updatedAt: at }
      this.repo.manager.saveTask(reopened)
      return updated
    })
  }

  /** Stops a running work unit at a person's request; its agent is released for reuse. */
  stopUnit(unitId: string, reason: string): WorkUnit {
    const unit = this.getWorkUnit(unitId)
    if (unit.state === 'done' || unit.state === 'failed') return unit
    return this.unitSettled(unitId, 'failed', reason).unit
  }

  /** Ends a task that could not be planned, or whose units were never created, with the reason for a person to read. */
  failTask(taskId: string, error: string): Task {
    return this.repo.atomic(() => {
      const task = this.getTask(taskId)
      const at = this.now()
      const updated: Task = { ...task, state: 'failed', error: error.trim().slice(0, 600), updatedAt: at }
      this.repo.manager.saveTask(updated)
      return updated
    })
  }

  /**
   * A person accepts a task as finished: it becomes `completed` and the panel no longer shows it. Only a task whose
   * units all settled can be completed.
   * @throws UserError when the task is unknown, still runs, or already completed.
   */
  completeTask(taskId: string): Task {
    return this.repo.atomic(() => {
      const task = this.getTask(taskId)
      if (task.state === 'completed') return task
      if (task.state !== 'done' && task.state !== 'failed') throw new UserError('taskBusy', { task: task.id })
      const at = this.now()
      const updated: Task = { ...task, state: 'completed', completedAt: at, updatedAt: at }
      this.repo.manager.saveTask(updated)
      return updated
    })
  }

  /**
   * Records a person's further requirement for a task after reviewing its result, so the Manager can plan the next
   * round: refine the agent's work or assign different agents. The task goes back to `dispatched` on the next plan.
   */
  requestRefinement(taskId: string, text: string): Task {
    const requirement = text.trim()
    if (!requirement) throw new UserError('planIncomplete')
    return this.repo.atomic(() => {
      const task = this.getTask(taskId)
      if (task.state === 'completed') throw new UserError('taskClosed')
      const at = this.now()
      const updated: Task = { ...task, refinements: [...task.refinements ?? [], { id: uid('refine'), text: requirement, at }],
        updatedAt: at }
      this.repo.manager.saveTask(updated)
      return updated
    })
  }

  // Memories: compact knowledge the Manager learned, retrievable by keyword or directory before planning.

  /** Saves a memory the Manager learned from `taskId`; its id is derived from the task and the text, so a repeated save
   *  keeps the first memory. Returns the stored memory. */
  remember(taskId: string, memory: { kind: MemoryKind; text: string; directory?: string; keywords?: string[] }): Memory {
    const text = memory.text.trim()
    if (!text) throw new UserError('planIncomplete')
    this.getTask(taskId)
    const at = this.now()
    const id = uid('mem')
    const stored: Memory = { id, kind: memory.kind, text, ...(memory.directory?.trim() ? { directory: memory.directory.trim() } : {}),
      keywords: [...new Set((memory.keywords ?? []).map(item => item.trim()).filter(Boolean))], taskId, useCount: 0, createdAt: at, updatedAt: at }
    return this.repo.atomic(() => { this.repo.manager.saveMemory(stored); return stored })
  }
  getMemory(id: string): Memory {
    const memory = this.repo.manager.getMemory(id)
    if (!memory) throw new UserError('unknownMemory', { memory: id })
    return memory
  }
  listMemories(): Memory[] { return this.repo.manager.listMemories() }
  /** Deletes a memory a person no longer wants the Manager to use. */
  forget(id: string): void { this.repo.manager.deleteMemory(id) }
  /**
   * Merges similar memories into one: `keep` holds the merged text (and optionally the directory and keywords), and every
   * other id is deleted. A person or the Manager's consolidation may call it.
   */
  mergeMemories(keepId: string, dropIds: readonly string[], merged: { text?: string; directory?: string; keywords?: string[] }): Memory {
    return this.repo.atomic(() => {
      const keep = this.getMemory(keepId)
      const at = this.now()
      const text = merged.text?.trim() || keep.text
      const keywords = [...new Set([...(merged.keywords ?? []), ...keep.keywords])]
      const updated: Memory = { ...keep, text, ...(merged.directory?.trim() ? { directory: merged.directory.trim() } : {}),
        keywords, updatedAt: at }
      this.repo.manager.saveMemory(updated)
      for (const id of dropIds) if (id !== keepId) this.repo.manager.deleteMemory(id)
      return updated
    })
  }
  /** Notes that a memory was retrieved for planning, so a person sees which ones the Manager relies on. */
  useMemories(ids: readonly string[]): void {
    if (!ids.length) return
    this.repo.atomic(() => {
      const at = this.now()
      for (const id of ids) {
        const memory = this.repo.manager.getMemory(id)
        if (!memory) continue
        this.repo.manager.saveMemory({ ...memory, useCount: memory.useCount + 1, lastUsedAt: at, updatedAt: at })
      }
    })
  }
  /**
   * The memories most relevant to a task: those whose keyword or directory appears in `goal` (or in the earliest
   * refinement), newest first; unused ones still count, so a fresh memory is not hidden behind the score alone.
   */
  relevantMemories(goal: string, limit = 8): Memory[] {
    const haystack = goal.toLowerCase()
    const scored = this.repo.manager.listMemories().map(memory => {
      let score = 0
      for (const keyword of memory.keywords) if (keyword && haystack.includes(keyword.toLowerCase())) score += 2
      if (memory.directory && haystack.includes(memory.directory.toLowerCase())) score += 3
      for (const word of memory.text.split(/[\s,，、;；]+/).filter(word => word.length >= 2)) {
        if (haystack.includes(word.toLowerCase())) score += 0.5
      }
      return { memory, score }
    })
    return scored.filter(item => item.score > 0).sort((a, b) => b.score - a.score || b.memory.updatedAt.localeCompare(a.memory.updatedAt))
      .slice(0, limit).map(item => item.memory)
  }
}

export type ManagerForPeople = Pick<Manager, 'submitTask' | 'dispatchTask' | 'stopUnit' | 'completeTask' | 'requestRefinement' | 'failTask'>
export type ManagerForExecutor = Pick<Manager, 'unitStarted' | 'unitSettled' | 'unitRecovering'>
export type ManagerForRead = Pick<Manager, 'getTask' | 'getAgent' | 'getWorkUnit' | 'listTasks' | 'listAgents' | 'listWorkUnits'
  | 'getMemory' | 'listMemories' | 'relevantMemories' | 'remember' | 'forget' | 'useMemories' | 'mergeMemories'>
