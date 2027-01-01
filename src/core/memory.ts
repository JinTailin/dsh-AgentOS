/** In-memory repository implementation for testing and ephemeral engine instances. */
import { latestAssignment, type Agent, type Decision, type Memory, type Task, type Thread, type Ticket, type Trigger, type TriggerDisposition,
  type WorkUnit } from './model.ts'
import type { Repositories } from './ports.ts'

const clone = <T>(value: T): T => structuredClone(value)
/**
 * In-memory implementation of the Repositories port backed by cloned Map entries so caller mutations do not affect stored state.
 * Provides snapshot-based atomic rollback and matches the ordering semantics of the SQLite store for Engine tests.
 */
export class MemoryRepositories implements Repositories {
  private readonly triggerRows = new Map<string, Trigger>()
  private readonly dispositions = new Map<string, TriggerDisposition>()
  private readonly threadRows = new Map<string, Thread>()
  private readonly ticketRows = new Map<string, Ticket>()
  private readonly decisionRows = new Map<string, Decision>()
  private readonly taskRows = new Map<string, Task>()
  private readonly agentRows = new Map<string, Agent>()
  private readonly workUnitRows = new Map<string, WorkUnit>()
  private readonly memoryRows = new Map<string, Memory>()
  atomic<T>(work: () => T): T {
    const maps: Map<string, unknown>[] = [this.triggerRows, this.dispositions, this.threadRows, this.ticketRows, this.decisionRows,
      this.taskRows, this.agentRows, this.workUnitRows, this.memoryRows]
    const snapshot = maps.map(map => new Map(map))
    try { return work() }
    catch (error) {
      maps.forEach((map, index) => { map.clear(); for (const [id, value] of snapshot[index]!) map.set(id, value) })
      throw error
    }
  }
  readonly triggers = {
    get: (id: string) => clone(this.triggerRows.get(id)),
    save: (trigger: Trigger) => { this.triggerRows.set(trigger.id, clone(trigger)) },
    disposition: (id: string) => clone(this.dispositions.get(id)),
    saveDisposition: (id: string, value: TriggerDisposition) => { this.dispositions.set(id, clone(value)) },
  }
  readonly threads = {
    get: (key: string) => clone(this.threadRows.get(key)),
    save: (thread: Thread) => { this.threadRows.set(thread.key, clone(thread)) },
    list: () => [...this.threadRows.values()].map(clone),
    active: () => this.threads.list().filter(thread => thread.pending.length > 0 || thread.evaluating !== undefined),
  }
  readonly tickets = {
    get: (id: string) => clone(this.ticketRows.get(id)),
    save: (ticket: Ticket) => { this.ticketRows.set(ticket.id, clone(ticket)) },
    /** Newest first, matching the SQLite Store's order. */
    list: () => [...this.ticketRows.values()].reverse().map(clone),
    open: () => this.tickets.list().filter(ticket => !ticket.ended),
    active: () => this.tickets.list().filter(ticket => ticket.undelivered.length > 0 || ['pending', 'running'].includes(latestAssignment(ticket)?.state ?? '')),
  }
  readonly decisions = {
    get: (id: string) => clone(this.decisionRows.get(id)),
    save: (decision: Decision) => { this.decisionRows.set(decision.id, clone(decision)) },
    byThread: (key: string) => [...this.decisionRows.values()].filter(decision => decision.threadKey === key).map(clone),
  }
  readonly manager = {
    getTask: (id: string) => clone(this.taskRows.get(id)),
    saveTask: (task: Task) => { this.taskRows.set(task.id, clone(task)) },
    listTasks: () => [...this.taskRows.values()].reverse().map(clone),
    getAgent: (id: string) => clone(this.agentRows.get(id)),
    saveAgent: (agent: Agent) => { this.agentRows.set(agent.id, clone(agent)) },
    listAgents: () => [...this.agentRows.values()].map(clone),
    getWorkUnit: (id: string) => clone(this.workUnitRows.get(id)),
    saveWorkUnit: (unit: WorkUnit) => { this.workUnitRows.set(unit.id, clone(unit)) },
    listWorkUnits: (taskId?: string) => [...this.workUnitRows.values()].filter(unit => taskId === undefined || unit.taskId === taskId).map(clone),
    getMemory: (id: string) => clone(this.memoryRows.get(id)),
    saveMemory: (memory: Memory) => { this.memoryRows.set(memory.id, clone(memory)) },
    listMemories: () => [...this.memoryRows.values()].reverse().map(clone),
    deleteMemory: (id: string) => { this.memoryRows.delete(id) },
  }
}
