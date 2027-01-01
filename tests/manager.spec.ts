import { describe, expect, it } from 'vitest'
import { Manager, MemoryRepositories, UserError } from '../src/core/index.ts'
import { extractMemories, extractMerges, extractPlan, extractRecovery, recoveryUnits } from '../src/app/manager-plan.ts'
import { transient } from '../src/executor/dsh.ts'

const setup = () => {
  let clock = Date.parse('2026-01-01T00:00:00Z')
  const manager = new Manager({ repo: new MemoryRepositories(), now: () => new Date(clock += 1000).toISOString() })
  return manager
}

describe('Manager', () => {
  it('turns a person\'s goal into one unit in a new sub-agent in the task workspace', () => {
    const manager = setup()
    const task = manager.submitTask('add a tokenizer', '/repo')
    expect(task.state).toBe('accepted')
    const { task: dispatched, units, agents } = manager.dispatchTask(task.id, [
      { title: 'Tokenizer', instructions: 'Write the tokenizer module', agentName: 'tokenizer', directory: '/repo', summary: 'Builds tokenizers' },
    ])
    expect(dispatched.state).toBe('dispatched')
    expect(units).toHaveLength(1)
    expect(units[0]!.state).toBe('queued')
    expect(units[0]!.reused).toBe(false)
    expect(agents[0]!.directory).toBe('/repo')
    expect(agents[0]!.summary).toBe('Builds tokenizers')
    expect(manager.listAgents()).toHaveLength(1)
  })

  it('reuses an existing sub-agent by its summary, keeping its workspace and Session', () => {
    const manager = setup()
    const first = manager.submitTask('first goal', '/repo')
    const { agents } = manager.dispatchTask(first.id, [
      { title: 'Tokenizer', instructions: 'Write tokenizer', agentName: 'tokenizer', directory: '/repo', summary: 'Builds tokenizers' },
    ])
    const agent = agents[0]!
    manager.unitSettled(manager.listWorkUnits(first.id)[0]!.id, 'done', 'Tokenizers are built and tested')
    const second = manager.submitTask('one more tokenizer', '/other')
    const { units } = manager.dispatchTask(second.id, [
      { title: 'Second tokenizer', instructions: 'Extend the tokenizer', reuseAgentId: agent.id },
    ])
    expect(units[0]!.reused).toBe(true)
    expect(units[0]!.agentId).toBe(agent.id)
    expect(manager.getAgent(agent.id)!.directory).toBe('/repo')
    expect(manager.getAgent(agent.id)!.summary).toBe('Tokenizers are built and tested')
    expect(manager.listAgents()).toHaveLength(1)
  })

  it('refuses a plan that reuses an agent in another directory, an empty plan, and an agent already busy', () => {
    const manager = setup()
    const task = manager.submitTask('goal', '/repo')
    const { agents } = manager.dispatchTask(task.id, [{ title: 'A', instructions: 'Do A', directory: '/repo', summary: 's' }])
    const agent = agents[0]!
    expect(() => manager.dispatchTask(task.id, [{ title: 'B', instructions: 'Do B', reuseAgentId: agent.id, directory: '/elsewhere' }]))
      .toThrow(UserError)
    expect(() => manager.dispatchTask(task.id, [])).toThrow(UserError)
    const next = manager.submitTask('busy goal', '/repo')
    expect(() => manager.dispatchTask(next.id, [{ title: 'C', instructions: 'Do C', reuseAgentId: agent.id }])).toThrow(UserError)
  })

  it('updates the agent summary and ends the task when every unit settled', () => {
    const manager = setup()
    const task = manager.submitTask('goal', '/repo')
    const { units, agents } = manager.dispatchTask(task.id, [
      { title: 'A', instructions: 'Do A', directory: '/repo', summary: 'old' },
      { title: 'B', instructions: 'Do B', directory: '/repo2', summary: 'old2' },
    ])
    manager.unitStarted(units[0]!.id)
    expect(manager.getWorkUnit(units[0]!.id)!.state).toBe('running')
    const settledFirst = manager.unitSettled(units[0]!.id, 'done', 'A finished')
    expect(settledFirst.task.state).toBe('dispatched')
    expect(manager.getAgent(agents[0]!.id)!.summary).toBe('A finished')
    const settledLast = manager.unitSettled(units[1]!.id, 'failed', 'B broke')
    expect(settledLast.task.state).toBe('failed')
    // A task that settled but was not accepted can still take another round, such as after a person's refinement.
    const again = manager.dispatchTask(task.id, [{ title: 'C', instructions: 'Do C', directory: '/repo3', summary: 's' }])
    expect(again.task.state).toBe('dispatched')
    expect(manager.listWorkUnits(task.id)).toHaveLength(3)
  })

  it('accepts a settled task, hides it, and refuses to dispatch it afterwards', () => {
    const manager = setup()
    const task = manager.submitTask('goal', '/repo')
    const { units } = manager.dispatchTask(task.id, [{ title: 'A', instructions: 'Do A', directory: '/repo', summary: 's' }])
    expect(task.state).toBe('accepted')
    expect(() => manager.completeTask(task.id)).toThrow(UserError)
    manager.unitSettled(units[0]!.id, 'done', 'A finished')
    const completed = manager.completeTask(task.id)
    expect(completed.state).toBe('completed')
    expect(completed.completedAt).toBeDefined()
    expect(manager.completeTask(task.id).state).toBe('completed')
    expect(() => manager.dispatchTask(task.id, [{ title: 'B', instructions: 'Do B', directory: '/repo' }])).toThrow(UserError)
    expect(() => manager.requestRefinement(task.id, 'more')).toThrow(UserError)
  })

  it('records a person\'s further requirement on the task', () => {
    const manager = setup()
    const task = manager.submitTask('goal', '/repo')
    const { units } = manager.dispatchTask(task.id, [{ title: 'A', instructions: 'Do A', directory: '/repo', summary: 's' }])
    manager.unitSettled(units[0]!.id, 'done', 'A finished')
    const refined = manager.requestRefinement(task.id, 'make it better')
    expect(refined.refinements).toHaveLength(1)
    expect(refined.refinements![0]!.text).toBe('make it better')
    expect(() => manager.requestRefinement(task.id, '  ')).toThrow(UserError)
    const round = manager.dispatchTask(task.id, [{ title: 'Refine', instructions: 'Improve', reuseAgentId: units[0]!.agentId }])
    expect(round.units[0]!.reused).toBe(true)
  })
})

describe('extractPlan', () => {
  it('reads a plan from a prose-wrapped answer and normalizes its fields', () => {
    const plan = extractPlan(`Here is the plan:\n{"units":[{"title":"T","instructions":"Do it","reuse_agent_id":"agent-1"}]}`)
    expect(plan).toEqual([{ title: 'T', instructions: 'Do it', reuseAgentId: 'agent-1' }])
  })
  it('refuses an answer with no plan', () => {
    expect(() => extractPlan('no json here')).toThrow()
    expect(() => extractPlan('{"units":[]}')).toThrow()
  })
})

describe('Manager memory', () => {
  it('stores a memory from a task, retrieves it by keyword or directory, and counts its use', () => {
    const manager = setup()
    const task = manager.submitTask('write the quantum mechanics homework', '/home/trandas/quantum')
    const memory = manager.remember(task.id, { kind: 'directory', text: 'Quantum mechanics homework lives here',
      directory: '/home/trandas/quantum', keywords: ['quantum', 'homework', '闁插繐鐡欓崝娑橆劅'] })
    expect(manager.listMemories()).toHaveLength(1)
    expect(manager.relevantMemories('please do my 闁插繐鐡欓崝娑橆劅 homework').map(item => item.id)).toContain(memory.id)
    expect(manager.relevantMemories('write /home/trandas/quantum hw2').map(item => item.id)).toContain(memory.id)
    expect(manager.relevantMemories('cook dinner')).not.toContain(memory)
    manager.useMemories([memory.id])
    expect(manager.getMemory(memory.id).useCount).toBe(1)
    manager.forget(memory.id)
    expect(manager.listMemories()).toHaveLength(0)
  })
  it('refuses an empty memory or an unknown task', () => {
    const manager = setup()
    const task = manager.submitTask('goal', '/repo')
    expect(() => manager.remember(task.id, { kind: 'lesson', text: '  ' })).toThrow(UserError)
    expect(() => manager.remember('missing', { kind: 'lesson', text: 'x' })).toThrow(UserError)
  })
})

describe('extractMemories', () => {
  it('reads a memory answer and yields none on an unparsable answer', () => {
    const memories = extractMemories('done {"memories":[{"kind":"habit","text":"prefers markdown","keywords":["markdown"]}]}')
    expect(memories).toEqual([{ kind: 'habit', text: 'prefers markdown', keywords: ['markdown'] }])
    expect(extractMemories('no json')).toEqual([])
    expect(extractMemories('{"memories":[{"kind":"bogus","text":"x"}]}')).toEqual([])
  })
})

describe('recovery', () => {
  it('records a failed unit, then a recovery attempt that re-queues it and reopens the task', () => {
    const manager = setup()
    const task = manager.submitTask('goal', '/repo')
    const { units } = manager.dispatchTask(task.id, [{ title: 'A', instructions: 'Do A', directory: '/repo', summary: 's' }])
    manager.unitSettled(units[0]!.id, 'failed', 'boom')
    expect(manager.getWorkUnit(units[0]!.id)!.state).toBe('failed')
    expect(manager.getWorkUnit(units[0]!.id)!.error).toBe('boom')
    const recovering = manager.unitRecovering(units[0]!.id, 'boom')
    expect(recovering.state).toBe('queued')
    expect(recovering.attempts).toBe(1)
    expect(manager.getTask(task.id)!.state).toBe('dispatched')
    expect(manager.listWorkUnits(task.id)[0]!.state).toBe('queued')
  })
})

describe('recovery plan parsing', () => {
  it('reads continue, reassign and giveup answers, and throws on an empty answer', () => {
    expect(extractRecovery('{"action":"continue","instructions":"retry"}')).toEqual({ action: 'continue', instructions: 'retry' })
    expect(extractRecovery('{"action":"giveup","reason":"no way"}')).toEqual({ action: 'giveup', reason: 'no way' })
    const reassign = extractRecovery('{"action":"reassign","units":[{"title":"T","instructions":"Do","agent_name":"x","directory":"/r","summary":"s"}]}')
    expect(reassign.action).toBe('reassign')
    expect(recoveryUnits(reassign as never)).toHaveLength(1)
    expect(() => extractRecovery('nothing')).toThrow()
  })
})

describe('memory consolidation', () => {
  it('merges similar memories into one, keeping its keywords and dropping the rest', () => {
    const manager = setup()
    const task = manager.submitTask('goal', '/repo')
    const a = manager.remember(task.id, { kind: 'habit', text: 'prefers markdown', keywords: ['markdown'] })
    const b = manager.remember(task.id, { kind: 'habit', text: 'writes notes in markdown', keywords: ['notes'] })
    manager.mergeMemories(a.id, [b.id], { text: 'prefers markdown notes', keywords: ['markdown', 'notes'] })
    const memories = manager.listMemories()
    expect(memories).toHaveLength(1)
    expect(memories[0]!.text).toBe('prefers markdown notes')
    expect(memories[0]!.keywords).toContain('notes')
  })
})

describe('extractMerges', () => {
  it('reads a merge plan and yields none on an unparsable answer', () => {
    const merges = extractMerges('{"merges":[{"keep_id":"mem-1","drop_ids":["mem-2"],"text":"merged"}]}')
    expect(merges).toHaveLength(1)
    expect(merges[0]!.keep_id).toBe('mem-1')
    expect(extractMerges('no json')).toEqual([])
  })
})

describe('transient failures', () => {
  it('recognises the rate-limit error a provider returns as transient', () => {
    const message = '429 Rate limit exceeded for team: X. Limit type: tokens. Current limit: 5000000, Remaining: 0'
    expect(transient(message)).toBe(true)
    expect(transient({ status: 429 })).toBe(true)
    expect(transient('model not found')).toBe(false)
  })
})
