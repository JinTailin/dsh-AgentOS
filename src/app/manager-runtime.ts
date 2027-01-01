/** Manager runtime: turns a person's goal into a plan, assigns it to sub-agents, and runs each work unit in its agent's Session. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { mkdirSync } from 'node:fs'
import { key, uid, type Agent as DomainAgent, type ManagerForExecutor, type ManagerForPeople, type ManagerForRead, type Memory, type Task,
  type WorkUnit, type WorkUnitPlan } from '../core/index.ts'
import { resolveRoleModel } from './role-models.ts'
import type { Prompts } from './prompts.ts'
import type { Sessions } from './sessions.ts'
import type { Store } from './store.ts'
import { KV } from '../kv.ts'
import { extractMemories, extractMerges, extractPlan, extractRecovery, recoveryUnits } from './manager-plan.ts'
import { transient } from '../executor/dsh.ts'

/** A question a sub-agent asks with the host's `ask_user_question` tool, as the user-questions seam carries it. */
interface UserQuestionItem { id: string; question: string; detail?: string; header?: string;
  options?: { label: string; description?: string }[]; multiSelect?: boolean }
interface UserQuestionRequest { questions: UserQuestionItem[]; signal?: AbortSignal }
interface UserQuestionAnswerItem { id: string; selected: string[]; custom?: string }
declare module '@deepseek-ai/cordis' {
  interface Events {
    /** A sub-agent asked a person a question; an answerer returns the person's structured answer. */
    'user-questions/request': (request: UserQuestionRequest, next: () => Promise<{ answers: UserQuestionAnswerItem[] }>)
      => Promise<{ answers: UserQuestionAnswerItem[] }>
  }
}

/** The Manager Session's id; one per installation, so a Manager carries its conversation across tasks. */
export const managerSessionId = (masterId: string): string => `manager-${masterId}`

/** Dependencies the Manager runtime reads; it never touches the Store directly. */
export interface ManagerHost {
  readonly context: Context
  readonly store: Pick<Store, 'settings' | 'get' | 'set' | 'keys'>
  readonly sessions: Pick<Sessions, 'ensure' | 'prompt' | 'holds'>
  readonly prompts: Pick<Prompts, 'compose'>
  readonly masterId: string
  readonly machine: { readonly stateDir: string }
  readonly manager: ManagerForPeople & ManagerForExecutor & ManagerForRead
  closing(): boolean
}

interface Running { controller: AbortController; promise: Promise<void> }

/** A typed answer to one asked question, as DSH's user-questions service takes it. */
export interface QuestionAnswer { id: string; selected: string[]; custom?: string }
/** One sub-agent question waiting for a person in the Manager page. */
export interface ManagerQuestion {
  id: string
  taskId: string
  unitId: string
  agentId: string
  agentName: string
  directory: string
  title: string
  questions: { id: string; question: string; detail?: string; header?: string; options?: { label: string; description?: string }[];
    multiSelect?: boolean }[]
  answer?: QuestionAnswer[]
  askedAt: string
  answeredAt?: string
}

/**
 * The Manager's work loop. A submitted task is planned by the Manager Session (a DSH Session whose tools read the agents and
 * workspace, then answer with a plan); each work unit is sent to its agent's Session, which runs in that agent's directory.
 * A reused agent keeps its Session, so the second unit continues from the agent's first conversation.
 */
export class ManagerRuntime {
  private readonly running = new Map<string, Running>()
  /** Questions a sub-agent asked a person, by id; a pending one waits here for its answer. */
  private readonly questionWaits = new Map<string, (answer: QuestionAnswer[]) => void>()
  /** Worker Agents whose user-questions requests are already bridged, keyed by Session id. */
  /** The work unit each Manager sub-agent Session is running, keyed by Session id. */
  private readonly sessionUnits = new Map<string, string>()
  /** The last error a worker Session reported, by Session id, and the last turn-end reason it recorded. */
  private readonly workerErrors = new Map<string, string>()
  /** Whether the worker Session's last error was transient (a rate limit, network failure or provider 5xx). */
  private readonly workerTransient = new Map<string, boolean>()
  private readonly turnEnds = new Map<string, string>()
  /** How many times the Manager recovered a unit after its sub-agent failed. */
  private static readonly MAX_RECOVERIES = 2
  /** How many times a transient failure (rate limit, network, 5xx) is retried without asking the Manager. */
  private static readonly MAX_TRANSIENT_RETRIES = 5
  /** Backoff before the nth transient retry: 15s, 30s, 60s, 120s, 240s. */
  private static transientDelay(attempt: number): number { return 15_000 * 2 ** Math.min(attempt, 4) }
  constructor(private readonly host: ManagerHost) {
    // Monitor the sub-agents: remember each worker Session's last error and how its last turn ended, so a failed turn
    // can be told from a completed one when the Session goes idle.
    host.context.on('agent/error', ({ agent, error }) => {
      const message = error instanceof Error ? error.message : String(error)
      this.workerErrors.set(agent.id, message)
      this.workerTransient.set(agent.id, transient(error) || transient(message))
    })
    host.context.on('session/event', (session, event) => {
      if (event.type === 'turn/end') this.turnEnds.set(session.id, event.data.reason?.kind ?? '')
    })
  }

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
    let plan: WorkUnitPlan[]
    try { plan = await this.plan(task) }
    catch (error) {
      // Planning failed: the task is recorded failed with why, instead of staying accepted forever.
      this.host.context.logger.warn('dsh-superagent: Manager could not plan task %s: %s', task.id, String(error))
      const failed = this.host.manager.failTask(task.id, error instanceof Error ? error.message : String(error))
      return { task: failed, units: [] }
    }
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
    await this.turn(agent.id, requestId, prompt)
    const text = lastAssistantText(agent)
    return extractPlan(text)
  }

  /**
   * Sends a request to the Manager Session and waits for its turn. A transient failure (a rate limit, network, 5xx) is
   * retried with backoff, the same request idempotently, before giving up.
   */
  private async turn(sessionId: string, requestId: string, text: string): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      this.workerErrors.delete(sessionId)
      this.workerTransient.delete(sessionId)
      await this.host.sessions.prompt(sessionId, `${requestId}:${attempt}`, text, 'queue')
      const agent = this.host.context.agents.get(sessionId as SessionId)
      await agent?.whenIdle()
      const error = this.workerErrors.get(sessionId)
      if (!error || !(this.workerTransient.get(sessionId) ?? transient(error))) return
      if (attempt >= ManagerRuntime.MAX_TRANSIENT_RETRIES) return
      const wait = ManagerRuntime.transientDelay(attempt)
      this.host.context.logger.warn('dsh-superagent: retrying Manager turn %s after a transient failure in %ds: %s', requestId, wait / 1000, error)
      await new Promise(resolve => setTimeout(resolve, wait))
    }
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
    let plan: WorkUnitPlan[]
    try { plan = await this.planRefinement(task, requirement) }
    catch (error) {
      this.host.context.logger.warn('dsh-superagent: Manager could not plan refinement of %s: %s', task.id, String(error))
      const failed = this.host.manager.failTask(task.id, error instanceof Error ? error.message : String(error))
      return { task: failed, units: [] }
    }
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
    await this.turn(agent.id, requestId, prompt)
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
      this.sessionUnits.set(session.id, unit.id)
      this.host.manager.unitStarted(unit.id)
      // Errors and turn ends from before this turn belong to an earlier turn, not to this launch.
      this.workerErrors.delete(session.id)
      this.workerTransient.delete(session.id)
      this.turnEnds.delete(session.id)
      await this.host.sessions.prompt(session.id, key('unit', unit.id), JSON.stringify({ kind: 'work_unit', unit_id: unit.id,
        task_id: unit.taskId, title: unit.title, instructions: unit.instructions, agent_summary: agent.summary }), 'queue')
      await session.whenIdle()
      if (this.host.closing() || controller.signal.aborted) return
      const failure = this.turnFailure(session.id)
      if (failure) { await this.recover(unit, failure.message, failure.transient, session); return }
      const text = lastAssistantText(session)
      this.host.manager.unitSettled(unit.id, 'done', text || `Finished: ${unit.title}`, sessionUsage(session))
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

  /** Whether the turn the worker just ran failed, and why; undefined when it completed. */
  private turnFailure(sessionId: string): { message: string; transient: boolean } | undefined {
    const error = this.workerErrors.get(sessionId)
    const turnEnd = this.turnEnds.get(sessionId)
    if (error) return { message: error, transient: this.workerTransient.get(sessionId) ?? transient(error) }
    if (turnEnd && turnEnd !== 'completed' && turnEnd !== 'max-tokens') {
      return { message: `The turn ended as ${turnEnd}`, transient: transient(turnEnd) }
    }
    return undefined
  }

  /** The sub-agent's recent context, for the Manager to continue or reassign from: what it did and ended with. */
  private subAgentContext(session: Agent) {
    const events = session.session.snapshotEvents()
    const calls: { name: string; arguments: string }[] = []
    const results: string[] = []
    for (const event of events) {
      if (event.type === 'tool/call') calls.push({ name: event.data.name, arguments: event.data.arguments.slice(0, 500) })
      else if (event.type === 'tool/result') {
        const text = event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join(' ')
        results.push(`${text.slice(0, 300)}${(event.data.message as { isError?: boolean }).isError ? ' (error)' : ''}`)
      }
    }
    return { last_message: lastAssistantText(session).slice(0, 1500),
      recent_tool_calls: calls.slice(-8), recent_tool_results: results.slice(-6) }
  }

  /**
   * A sub-agent's turn failed: the Manager Session is told the failure and the sub-agent's recent context, and decides
   * whether to resume the same agent (with new instructions), reassign the work, or give up. Resuming re-runs the unit in
   * the same Session, so the agent keeps its context; the Manager sees one more attempt is recorded.
   */
  private async recover(unit: WorkUnit, failure: string, isTransient: boolean, session: Agent): Promise<void> {
    const agent = this.host.manager.getAgent(unit.agentId)
    const attempts = unit.attempts ?? 0
    this.host.manager.unitSettled(unit.id, 'failed', `Failed: ${failure}`)
    // A rate limit, network hiccup or provider 5xx is transient: retry the same sub-agent after a backoff, without
    // bothering the Manager (whose own request may be rate limited too).
    if (isTransient) {
      if (attempts >= ManagerRuntime.MAX_TRANSIENT_RETRIES) return
      const recovering = this.host.manager.unitRecovering(unit.id, failure)
      const wait = ManagerRuntime.transientDelay(attempts)
      const retry = { kind: 'work_unit', unit_id: unit.id, task_id: unit.taskId, title: unit.title,
        instructions: `${unit.instructions}\n\n(Your previous turn failed with a transient error: ${failure}. Continue from where you stopped.)`,
        agent_summary: agent.summary, recovery: true }
      this.host.context.logger.warn('dsh-superagent: retrying unit %s after a transient failure in %ds (attempt %d/%d)', unit.id, wait / 1000,
        attempts + 1, ManagerRuntime.MAX_TRANSIENT_RETRIES)
      setTimeout(() => { this.launchWithText(recovering, retry) }, wait)
      return
    }
    if (attempts >= ManagerRuntime.MAX_RECOVERIES) return
    const manager = await this.ensure()
    const requestId = key('manager-recovery', unit.id, String(attempts))
    const prompt = JSON.stringify({ kind: 'recovery', task_id: unit.taskId, task_goal: this.host.manager.getTask(unit.taskId).goal,
      unit: { unit_id: unit.id, title: unit.title, instructions: unit.instructions }, agent: this.agentCard(agent),
      error: failure, context: this.subAgentContext(session),
      note: 'This sub-agent\'s turn failed. Read its context: decide to continue it (action continue, with new instructions; '
        + 'it keeps its session and context), reassign (action reassign, units: [...]), or give up (action giveup, reason). '
        + 'Answer JSON only.' })
    let decision
    try {
      await this.turn(manager.id, requestId, prompt)
      decision = extractRecovery(lastAssistantText(manager))
    } catch (error) {
      this.host.context.logger.warn('dsh-superagent: Manager recovery failed for %s: %s', unit.id, String(error))
      return
    }
    if (decision.action === 'continue') {
      const recovering = this.host.manager.unitRecovering(unit.id, failure)
      const followUp = { kind: 'work_unit', unit_id: unit.id, task_id: unit.taskId, title: unit.title,
        instructions: `${decision.instructions}\n\n(Your previous turn failed: ${failure}. Continue from where you stopped.)`,
        agent_summary: agent.summary, recovery: true }
      // The current launch still holds the unit's running entry until its promise settles; relaunch after it does.
      setTimeout(() => { this.launchWithText(recovering, followUp) }, 0)
    } else if (decision.action === 'reassign') {
      const dispatched = this.host.manager.dispatchTask(unit.taskId, recoveryUnits(decision))
      for (const item of dispatched.units) this.launch(item)
    }
  }

  /** Launches a unit whose message text is prepared by a recovery (the same launch flow with a different request). */
  private launchWithText(unit: WorkUnit, message: Record<string, unknown>): void {
    if (this.running.has(unit.id)) return
    const controller = new AbortController()
    const promise = (async () => {
      const agent = this.host.manager.getAgent(unit.agentId)
      mkdirSync(agent.directory, { recursive: true })
      const session = await this.host.sessions.ensure(agent.sessionId, agent.directory, agent.name, 'worker')
      this.sessionUnits.set(session.id, unit.id)
      this.host.manager.unitStarted(unit.id)
      this.workerErrors.delete(session.id)
      this.workerTransient.delete(session.id)
      this.turnEnds.delete(session.id)
      await this.host.sessions.prompt(session.id, key('unit', unit.id, String(unit.attempts ?? 0)), JSON.stringify(message), 'queue')
      await session.whenIdle()
      if (this.host.closing() || controller.signal.aborted) return
      const failure = this.turnFailure(session.id)
      if (failure) { await this.recover(unit, failure.message, failure.transient, session); return }
      const text = lastAssistantText(session)
      this.host.manager.unitSettled(unit.id, 'done', text || `Finished: ${unit.title}`, sessionUsage(session))
    })().catch(error => {
      if (this.host.closing()) return
      this.host.manager.unitSettled(unit.id, 'failed', `Failed: ${error instanceof Error ? error.message : String(error)}`)
    }).finally(() => { this.running.delete(unit.id) })
    this.running.set(unit.id, { controller, promise })
  }

  /**
   * Bridges a sub-agent's user questions to the Manager page: when the worker asks with `ask_user_question`, the request
   * is recorded as a pending question and this handler waits for a person's answer, which the Manager page submits.
   */
  /**
   * A sub-agent asks a person a question: recorded as pending (shown at the top of the Manager page), answered by the
   * person through `answerQuestion`. A cancelled ask (its turn stopped) resolves empty.
   */
  async askPerson(session: Agent, questions: UserQuestionItem[], signal?: AbortSignal): Promise<QuestionAnswer[]> {
    const unitId = this.sessionUnits.get(session.id)
    if (!unitId) return []
    const unit = this.host.manager.getWorkUnit(unitId)
    const agent = this.host.manager.getAgent(unit.agentId)
    const items = questions.map(item => ({ id: item.id, question: item.question, ...(item.detail ? { detail: item.detail } : {}),
      ...(item.header ? { header: item.header } : {}),
      ...(item.options ? { options: item.options.map(option => ({ label: option.label,
        ...(option.description ? { description: option.description } : {}) })) } : {}),
      ...(item.multiSelect ? { multiSelect: true } : {}) }))
    const id = uid('q')
    const record: ManagerQuestion = { id, taskId: unit.taskId, unitId: unit.id, agentId: agent.id, agentName: agent.name,
      directory: agent.directory, title: unit.title, questions: items, askedAt: new Date().toISOString() }
    this.host.store.set(KV.manager.questions(id), record)
    const answers = await new Promise<QuestionAnswer[]>(resolve => {
      this.questionWaits.set(id, resolve)
      signal?.addEventListener('abort', () => {
        if (!this.questionWaits.has(id)) return
        this.questionWaits.delete(id)
        resolve([])
      }, { once: true })
    })
    this.questionWaits.delete(id)
    const stored = this.host.store.get(KV.manager.questions(id))
    if (stored) this.host.store.set(KV.manager.questions(id), { ...stored, answer: answers, answeredAt: new Date().toISOString() })
    return answers
  }

  /** Every question a sub-agent asked, newest first, with the person's answer when given. */
  listQuestions(): ManagerQuestion[] {
    return this.host.store.keys('manager-question:').map(name => this.host.store.get(name as never) as unknown as ManagerQuestion | undefined)
      .filter((item): item is ManagerQuestion => !!item)
      .sort((a, b) => b.askedAt.localeCompare(a.askedAt))
  }
  /** The questions still waiting for a person. */
  pendingQuestions(): ManagerQuestion[] {
    return this.listQuestions().filter(item => !item.answer?.length)
  }
  /** Answers a pending question: the waiting sub-agent receives it and goes on. Returns whether it was waiting. */
  answerQuestion(id: string, answers: readonly QuestionAnswer[]): boolean {
    const resolve = this.questionWaits.get(id)
    if (!resolve) return false
    this.questionWaits.delete(id)
    resolve([...answers])
    return true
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
   * Consolidates the Manager's memories when they grow: the Manager Session reads every memory and answers which similar
   * ones to merge (keeping one, folding the rest into it) and which to drop as duplicates. Returns how many memories were
   * merged and removed. Best effort: an unparsable answer leaves memories untouched.
   */
  async consolidate(): Promise<{ merged: number; removed: number }> {
    const memories = this.host.manager.listMemories()
    if (memories.length < 2) return { merged: 0, removed: 0 }
    const agent = await this.ensure()
    const requestId = key('manager-consolidate', String(memories.length), memories.map(memory => memory.updatedAt).join('|').slice(0, 120))
    const prompt = JSON.stringify({ kind: 'consolidate', memories: memories.map(memory => ({ memory_id: memory.id, kind: memory.kind,
      text: memory.text, directory: memory.directory, keywords: memory.keywords, use_count: memory.useCount })),
      note: 'These are the Manager\'s memories. Merge ones that say the same thing or overlap (keep the clearest id as keep_id, '
        + 'fold the others into its text, drop_ids the rest), and drop exact duplicates. Leave distinct memories alone. '
        + 'Each merged text at most 200 characters, in the person\'s language. Answer JSON only: '
        + '{"merges":[{"keep_id":"mem-…","drop_ids":["mem-…"],"text":"…","directory"?,"keywords"?}]}; answer {"merges":[]} when nothing should merge.' })
    await this.turn(agent.id, requestId, prompt)
    const merges = extractMerges(lastAssistantText(agent))
    let merged = 0, removed = 0
    for (const plan of merges) {
      const keep = memories.find(memory => memory.id === plan.keep_id)
      if (!keep) continue
      this.host.manager.mergeMemories(plan.keep_id, plan.drop_ids, { text: plan.text,
        ...(plan.directory ? { directory: plan.directory } : {}), ...(plan.keywords ? { keywords: plan.keywords } : {}) })
      merged += 1
      removed += plan.drop_ids.filter(id => id !== plan.keep_id).length
    }
    return { merged, removed }
  }

  /**
   * Learns from a task a person accepted (or kept refining): asks the Manager Session for one to five compact memories 鈥?
   * where this kind of work lives, how the person likes it, what went right or wrong, including a refinement a person
   * asked for 鈥?and stores each. Best effort: a failure or an unparsable answer leaves no memory and never fails the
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
    await this.turn(agent.id, requestId, prompt)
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

/** A Session's cumulative token usage over its whole log, and its cache hit rate (cache reads / input tokens, 0-1). */
export function sessionUsage(agent: Agent): { input: number; output: number; total: number; cacheRead: number; cacheWrite: number; cacheHitRate: number } {
  let input = 0, output = 0, total = 0, cacheRead = 0, cacheWrite = 0
  for (const event of agent.session.snapshotEvents()) {
    if (event.type !== 'assistant/message' || !event.data.usage) continue
    const usage = event.data.usage
    input += usage.inputTokens ?? 0
    output += usage.outputTokens ?? 0
    total += usage.totalTokens ?? ((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0))
    cacheRead += usage.cacheReadTokens ?? 0
    cacheWrite += usage.cacheWriteTokens ?? 0
  }
  // inputTokens counts only uncached prompt tokens; cached reads and writes are reported separately.
  const prompt = input + cacheRead + cacheWrite
  return { input, output, total, cacheRead, cacheWrite, cacheHitRate: prompt > 0 ? Math.min(1, cacheRead / prompt) : 0 }
}
