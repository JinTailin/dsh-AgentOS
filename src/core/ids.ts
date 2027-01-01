/** Stable content-derived identifiers; equal inputs always produce the same id. */
import { createHash, randomUUID } from 'node:crypto'
export function key(...values: string[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 32)
}
/** A fresh identifier, for records created at run time (tasks, agents, work units) that have no natural key. */
export function uid(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`
}
