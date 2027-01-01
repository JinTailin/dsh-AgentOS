/** Manager views: tasks, sub-agents (with their summaries and reuse tags), and work units, plus the manager Session. */
import type { Agent, ManagerForRead, Memory, MemoryKind, Task, WorkUnit } from '../../core/index.ts'

export interface ManagerViewHost {
  readonly manager: ManagerForRead
  readonly masterId: string
  /** Whether a Session is loaded in DSH now, so the panel can offer to open or intervene in it. */
  loaded(sessionId: string): boolean
}

/** The Manager Session's id; one per installation. */
export const managerSession = (masterId: string): string => `manager-${masterId}`

/** What the panel reads about one sub-agent: its summary, workspace directory, tags, and session for intervention. */
export function agentView(host: ManagerViewHost, agent: Agent) {
  return { id: agent.id, name: agent.name, directory: agent.directory, summary: agent.summary, tags: agent.tags,
    sessionId: agent.sessionId, created_at: agent.createdAt, updated_at: agent.updatedAt, live: host.loaded(agent.sessionId) }
}
/** The Manager panel's whole state: the Manager Session, every task with its units, and every sub-agent. */
export function managerView(host: ManagerViewHost) {
  const units = host.manager.listWorkUnits()
  const unitRow = (unit: WorkUnit) => {
    const agent = host.manager.getAgent(unit.agentId)
    return { ...unit, agent: { id: agent.id, name: agent.name, directory: agent.directory, summary: agent.summary },
      agentSessionId: agent.sessionId }
  }
  // A task a person completed is no longer shown; the panel shows the work still under a person's review.
  const tasks = host.manager.listTasks().filter((task: Task) => task.state !== 'completed').map((task: Task) => ({ ...task,
    units: units.filter(unit => unit.taskId === task.id).map(unitRow) }))
  return {
    managerSessionId: managerSession(host.masterId),
    managerLive: host.loaded(managerSession(host.masterId)),
    tasks,
    agents: host.manager.listAgents().map((agent: Agent) => ({ ...agentView(host, agent),
      units: units.filter(unit => unit.agentId === agent.id).map(unit => ({ id: unit.id, title: unit.title, state: unit.state,
        taskId: unit.taskId, createdAt: unit.createdAt, ...(unit.result ? { result: unit.result } : {}) })) })),
  }
}
export type ManagerView = ReturnType<typeof managerView>

/** One question a sub-agent asked a person, as the panel reads it. */
export interface QuestionView {
  id: string
  taskId: string
  unitId: string
  agentId: string
  agentName: string
  directory: string
  title: string
  questions: { id: string; question: string; detail?: string; header?: string; options?: { label: string; description?: string }[];
    multiSelect?: boolean }[]
  answer?: { id: string; selected: string[]; custom?: string }[]
  askedAt: string
  answeredAt?: string
}

/** One memory as the panel reads it. */
export interface MemoryView {
  id: string
  kind: MemoryKind
  text: string
  directory?: string
  keywords: string[]
  taskId: string
  useCount: number
  lastUsedAt?: string
  createdAt: string
  updatedAt: string
}
/** Every memory the Manager learned, newest first. */
export function memoriesView(host: Pick<ManagerViewHost, 'manager'>): MemoryView[] {
  return host.manager.listMemories().map((memory: Memory): MemoryView => ({ id: memory.id, kind: memory.kind, text: memory.text,
    ...(memory.directory ? { directory: memory.directory } : {}), keywords: memory.keywords, taskId: memory.taskId,
    useCount: memory.useCount, ...(memory.lastUsedAt ? { lastUsedAt: memory.lastUsedAt } : {}),
    createdAt: memory.createdAt, updatedAt: memory.updatedAt }))
}
