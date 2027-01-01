/** Manager Session tools: read the sub-agents it can reuse, read its pending task, and look at the computer's folders. */
import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { z } from 'zod'
import type { ManagerForRead } from '../../core/index.ts'
import { tool, type Tool } from './tool.ts'

export interface ManagerToolsHost {
  readonly manager: ManagerForRead
}

/** Directories a Manager may look in: its home and the drives mounted by the host (WSL mounts `/mnt/<drive>`). */
const ROOT_DIRS = (): string[] => [homedir(), '/mnt/c', '/mnt/d', '/mnt/e'].filter(Boolean)
const MAX_ENTRIES = 200

/**
 * Lists the entries of a directory, or the home directory and mounted drives when `path` is omitted, so the Manager can
 * see which folder a kind of work belongs in. Read-only: names only, no contents.
 */
async function listDirectory(path?: string) {
  if (!path) {
    const roots = ROOT_DIRS()
    const entries: { path: string; kind: 'dir' }[] = []
    for (const root of roots) {
      try { if ((await stat(root)).isDirectory()) entries.push({ path: root, kind: 'dir' }) } catch { /* not present */ }
    }
    return { path: null, entries }
  }
  const target = resolve(path)
  const items = await readdir(target, { withFileTypes: true })
  const entries: { name: string; kind: 'dir' | 'file' }[] = []
  for (const item of items.slice(0, MAX_ENTRIES)) entries.push({ name: item.name, kind: item.isDirectory() ? 'dir' : 'file' })
  return { path: target, entries, truncated: items.length > MAX_ENTRIES }
}

/**
 * Finds directories whose name contains `query` (case-insensitive) under the given roots, breadth-first, to a bounded
 * depth. Read-only, so the Manager can locate a folder such as a course directory before planning.
 */
async function findDirectories(query: string, roots: readonly string[], depth: number) {
  const needle = query.trim().toLowerCase()
  const found: string[] = []
  if (!needle) return { matches: found }
  let queue = roots.map(root => ({ path: root, depth: 0 }))
  while (queue.length && found.length < 40) {
    const next: typeof queue = []
    for (const { path, depth: at } of queue) {
      let items
      try { items = await readdir(path, { withFileTypes: true }) } catch { continue }
      for (const item of items) {
        if (!item.isDirectory()) continue
        const child = join(path, item.name)
        if (item.name.toLowerCase().includes(needle)) found.push(child)
        else if (at + 1 < depth) next.push({ path: child, depth: at + 1 })
        if (found.length >= 40) break
      }
      if (found.length >= 40) break
    }
    queue = next
  }
  return { matches: found, roots }
}

/**
 * The Manager Session's tools. The Manager answers a plan as a JSON object in its reply; these tools give it the facts it
 * plans from: the agents it knows with their summaries, a task or work unit it is asked about, and the computer's folders.
 */
export function managerTools(host: ManagerToolsHost): Tool[] {
  return [
    tool({
      name: 'manager_agents',
      description: 'List the sub-agents the Manager knows, each with its workspace directory, summary and tags, so a work unit can reuse a fitting agent.',
      schema: z.object({ tag: z.string().optional().describe('Only agents carrying this tag id.') }).strict(),
      execute: async ({ tag }) => ({ agents: host.manager.listAgents().filter(agent => !tag || agent.tags.some(item => item.id === tag))
        .map(agent => ({ agent_id: agent.id, name: agent.name, directory: agent.directory, summary: agent.summary,
          tags: agent.tags.map(item => item.id), session_id: agent.sessionId })) }),
    }),
    tool({
      name: 'manager_task',
      description: 'Read a task the Manager was given: its goal, workspace, state and work units with their agents.',
      schema: z.object({ task_id: z.string().min(1) }).strict(),
      execute: async ({ task_id }) => {
        const task = host.manager.getTask(task_id)
        return { ...task, units: host.manager.listWorkUnits(task.id).map(unit => ({ ...unit,
          agent: host.manager.getAgent(unit.agentId) })) }
      },
    }),
    tool({
      name: 'manager_agents_read',
      description: 'Read one sub-agent, its summary, tags and the work units it has done.',
      schema: z.object({ agent_id: z.string().min(1) }).strict(),
      execute: async ({ agent_id }) => ({ ...host.manager.getAgent(agent_id),
        units: host.manager.listWorkUnits().filter(unit => unit.agentId === agent_id) }),
    }),
    tool({
      name: 'manager_ls',
      description: 'List the computer\'s folders to decide which workspace a task belongs in: with no path, the home and mounted drives; with a path, that directory\'s entries.',
      schema: z.object({ path: z.string().min(1).optional().describe('The absolute directory to list; omit for the home and mounted roots.') }).strict(),
      execute: async ({ path }) => listDirectory(path),
    }),
    tool({
      name: 'manager_find',
      description: 'Find directories whose name contains the given text, such as a course or a project folder, to pick the workspace a task belongs in.',
      schema: z.object({
        query: z.string().min(1).describe('Text a directory name contains, case-insensitive, such as 量子力学 or homework.'),
        roots: z.array(z.string().min(1)).optional().describe('Directories to search under; the home and mounted drives by default.'),
        depth: z.number().int().min(1).max(6).optional().describe('How many levels below each root to descend, 3 by default.'),
      }).strict(),
      execute: async ({ query, roots, depth }) => findDirectories(query, roots?.length ? roots : ROOT_DIRS(), depth ?? 3),
    }),
  ]
}
