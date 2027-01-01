/** Manager Session tools: read the sub-agents it can reuse, and read its pending task. */
import { z } from 'zod'
import type { ManagerForRead } from '../../core/index.ts'
import { tool, type Tool } from './tool.ts'

export interface ManagerToolsHost {
  readonly manager: ManagerForRead
}

/**
 * The Manager Session's tools. The Manager answers a plan as a JSON object in its reply; these tools give it the facts it
 * plans from: the agents it knows with their summaries, and a task or work unit it is asked about.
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
  ]
}
