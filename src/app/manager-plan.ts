/** Parses and validates the Manager Session's plan into work units for `Manager.dispatchTask`, and its memories. */
import { z } from 'zod'
import type { WorkUnitPlan } from '../core/index.ts'

/** One planned work unit, as the Manager Session answers it. */
export const WorkUnitPlanSchema = z.object({
  title: z.string().trim().min(1).max(200),
  instructions: z.string().trim().min(1).max(8000),
  reuse_agent_id: z.string().trim().min(1).nullish(),
  agent_name: z.string().trim().min(1).max(80).nullish(),
  directory: z.string().trim().min(1).nullish(),
  summary: z.string().trim().max(600).nullish(),
  tags: z.array(z.object({ id: z.string().trim().min(1).max(60), summary: z.string().trim().max(200) })).nullish(),
}).strict()
export const ManagerPlanSchema = z.object({ units: z.array(WorkUnitPlanSchema).min(1).max(12) }).strict()
export type ManagerPlan = z.infer<typeof ManagerPlanSchema>

/**
 * Extracts the plan JSON from a Manager Session's answer. The answer may wrap it in prose or a fenced code block; the last
 * balanced JSON object carrying a `units` array is read. Returns the normalized `WorkUnitPlan`s.
 * @throws Error when the answer holds no valid plan.
 */
export function extractPlan(text: string): WorkUnitPlan[] {
  const candidates: string[] = []
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    const end = matchingBrace(text, start)
    if (end > start) candidates.push(text.slice(start, end + 1))
  }
  for (const candidate of candidates.reverse()) {
    let value: unknown
    try { value = JSON.parse(candidate) } catch { continue }
    const parsed = ManagerPlanSchema.safeParse(value)
    if (parsed.success) return parseUnits(parsed.data.units)
  }
  throw new Error('The Manager answer holds no plan: expected JSON {"units":[...]} with at least one unit.')
}
function parseUnits(units: ManagerPlan['units']): WorkUnitPlan[] {
  return units.map(unit => ({ title: unit.title, instructions: unit.instructions,
    ...(unit.reuse_agent_id ? { reuseAgentId: unit.reuse_agent_id } : {}),
    ...(unit.agent_name ? { agentName: unit.agent_name } : {}),
    ...(unit.directory ? { directory: unit.directory } : {}),
    ...(unit.summary ? { summary: unit.summary } : {}),
    ...(unit.tags ? { tags: unit.tags } : {}) }))
}
/** The index of the `}` matching the `{` at `start`, skipping strings; -1 when unbalanced. */
function matchingBrace(text: string, start: number): number {
  let depth = 0, quoted = false, escaped = false
  for (let index = start; index < text.length; index++) {
    const char = text[index]!
    if (quoted) {
      if (escaped) { escaped = false; continue }
      if (char === '\\') { escaped = true; continue }
      if (char === '"') quoted = false
      continue
    }
    if (char === '"') { quoted = true; continue }
    if (char === '{') depth++
    else if (char === '}') { if (--depth === 0) return index }
  }
  return -1
}

/** One memory the Manager Session learned, as it answers it. */
export const MemoryItemSchema = z.object({
  kind: z.enum(['directory', 'habit', 'lesson']),
  text: z.string().trim().min(1).max(400),
  directory: z.string().trim().max(500).nullish(),
  keywords: z.array(z.string().trim().min(1).max(60)).max(12).nullish(),
}).strict()
export const MemoryAnswerSchema = z.object({ memories: z.array(MemoryItemSchema).max(5) }).strict()
export type MemoryItem = z.infer<typeof MemoryItemSchema>

/** The Manager's decision when a sub-agent failed: resume it, reassign the work, or give up with a reason. */
export const RecoverySchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('continue'), instructions: z.string().trim().min(1).max(4000),
    reason: z.string().trim().max(500).optional() }).strict(),
  z.object({ action: z.literal('reassign'), units: z.array(WorkUnitPlanSchema).min(1).max(12),
    reason: z.string().trim().max(500).optional() }).strict(),
  z.object({ action: z.literal('giveup'), reason: z.string().trim().min(1).max(500) }).strict(),
])
export type RecoveryDecision = z.infer<typeof RecoverySchema>

/** Extracts the recovery decision a Manager Session's answer carries; throws when none is valid. */
export function extractRecovery(text: string): RecoveryDecision {
  const candidates: string[] = []
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    const end = matchingBrace(text, start)
    if (end > start) candidates.push(text.slice(start, end + 1))
  }
  for (const candidate of candidates.reverse()) {
    let value: unknown
    try { value = JSON.parse(candidate) } catch { continue }
    const parsed = RecoverySchema.safeParse(value)
    if (parsed.success) return parsed.data
  }
  throw new Error('The Manager answer holds no recovery decision: expected {"action":"continue|reassign|giveup",…}')
}

/** Reads a reassign decision's work units into the plans `Manager.dispatchTask` takes. */
export function recoveryUnits(decision: Extract<RecoveryDecision, { action: 'reassign' }>): WorkUnitPlan[] {
  return parseUnits(decision.units)
}

/**
 * Extracts the memories a Manager Session's answer carries: JSON {"memories":[…]}. A malformed or absent answer yields
 * no memories rather than failing the task's completion.
 */
export function extractMemories(text: string): MemoryItem[] {
  const candidates: string[] = []
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    const end = matchingBrace(text, start)
    if (end > start) candidates.push(text.slice(start, end + 1))
  }
  for (const candidate of candidates.reverse()) {
    let value: unknown
    try { value = JSON.parse(candidate) } catch { continue }
    const parsed = MemoryAnswerSchema.safeParse(value)
    if (parsed.success) return parsed.data.memories
  }
  return []
}

/** A merge plan the Manager Session answers for consolidating similar memories. */
export const ConsolidateSchema = z.object({ merges: z.array(z.object({
  keep_id: z.string().min(1),
  drop_ids: z.array(z.string().min(1)).min(1),
  text: z.string().trim().min(1).max(400),
  directory: z.string().trim().max(500).nullish(),
  keywords: z.array(z.string().trim().min(1).max(60)).max(12).nullish(),
}).strict()).max(20) }).strict()
export type ConsolidatePlan = z.infer<typeof ConsolidateSchema>

/** Extracts the merge plan a Manager answer carries; an empty list or an unparsable answer means nothing to merge. */
export function extractMerges(text: string): ConsolidatePlan['merges'] {
  const candidates: string[] = []
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    const end = matchingBrace(text, start)
    if (end > start) candidates.push(text.slice(start, end + 1))
  }
  for (const candidate of candidates.reverse()) {
    let value: unknown
    try { value = JSON.parse(candidate) } catch { continue }
    const parsed = ConsolidateSchema.safeParse(value)
    if (parsed.success) return parsed.data.merges
  }
  return []
}