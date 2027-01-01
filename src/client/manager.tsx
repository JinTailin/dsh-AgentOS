/** Manager page: give the Manager a goal, watch its work units and sub-agents, and open any agent's Session to intervene. */
import { useState, type FormEvent } from 'react'
import { usePoll, type ManagerView as ManagerViewData } from './api.ts'
import { Button, Dot, Icon, Input, Tag } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { MarkdownLite, PageHead, Section, SessionButton, When } from './widgets.tsx'
import { errorText, type T } from './text.ts'

type ManagerView = ManagerViewData
type TaskRow = ManagerView['tasks'][number]
type UnitRow = TaskRow['units'][number]
type AgentRow = ManagerView['agents'][number]

function UnitLine({ unit }: { unit: UnitRow }) {
  const { t, call, notify } = usePanel()
  return <li className="dt-row">
    <Dot state={unit.state === 'running' ? 'ongoing' : unit.state === 'done' ? 'done' : unit.state === 'failed' ? 'error' : 'idle'}
      label={unit.state} />
    <div className="dt-row-main">
      <div className="dt-row-title">{unit.title}{unit.reused && <Tag tone="neutral">{t('managerReused')}</Tag>}</div>
      <div className="dt-row-meta"><span>{unit.agent.name}</span><span className="dt-mono">{unit.agent.directory}</span>
        <When at={unit.createdAt} /></div>
      {unit.result && <div className="dt-row-quote"><MarkdownLite text={unit.result.slice(0, 400)} /></div>}
    </div>
    <div className="dt-row-actions">
      <SessionButton variant="outline" sessionId={unit.agentSessionId} label={t('managerOpenAgent')} />
      {(unit.state === 'running' || unit.state === 'queued') && <Button variant="outline" size="sm" icon={<Icon name="stop" size={14} />}
        onClick={() => { call('POST manager/units/:id/stop', { id: unit.id }).catch(failure => notify(errorText(failure))) }}>{t('managerStop')}</Button>}
    </div>
  </li>
}

function TaskCard({ task }: { task: TaskRow }) {
  const { t } = usePanel()
  return <li className="dt-card">
    <div className="dt-row-title">{task.goal}</div>
    <div className="dt-row-meta"><Tag tone="neutral">{task.state}</Tag>{task.workspace && <span className="dt-mono">{task.workspace}</span>}
      <When at={task.createdAt} /></div>
    {task.units.length > 0 && <ul className="dt-list">{task.units.map(unit => <UnitLine key={unit.id} unit={unit} />)}</ul>}
  </li>
}

function AgentCard({ agent, t }: { agent: AgentRow; t: T }) {
  return <li className="dt-card">
    <div className="dt-row-title">{agent.name}<Tag tone="neutral">{agent.tags.map(tag => tag.id).join(' · ') || t('managerNoTags')}</Tag></div>
    <div className="dt-row-meta"><span className="dt-mono">{agent.directory}</span><When at={agent.updated_at} /></div>
    <p className="dt-hint">{agent.summary}</p>
    {agent.units.length > 0 && <ul className="dt-list">{agent.units.map(unit => <li key={unit.id} className="dt-row">
      <Dot state={unit.state === 'done' ? 'done' : unit.state === 'failed' ? 'error' : unit.state === 'running' ? 'ongoing' : 'idle'}
        label={unit.state} />
      <div className="dt-row-main">
        <div className="dt-row-title">{unit.title}</div>
        <div className="dt-row-meta"><When at={unit.createdAt} /></div>
        {unit.result && <div className="dt-row-quote"><MarkdownLite text={unit.result.slice(0, 400)} /></div>}
      </div>
    </li>)}</ul>}
    <div className="dt-row-actions">
      <SessionButton variant="outline" sessionId={agent.sessionId} label={t('managerOpenAgent')} />
    </div>
  </li>
}

function GoalForm({ onSent }: { onSent: () => void }) {
  const { t, call, notify } = usePanel()
  const [goal, setGoal] = useState('')
  const [workspace, setWorkspace] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    const text = goal.trim()
    if (!text || busy) return
    setBusy(true)
    call('POST manager/tasks', { body: { goal: text, ...workspace.trim() ? { workspace: workspace.trim() } : {} } }).then(() => {
      setGoal(''); onSent()
    }).catch(failure => notify(errorText(failure))).finally(() => setBusy(false))
  }
  return <form className="dt-form dt-card" onSubmit={submit}>
    <div className="dt-row-title">{t('managerGoalTitle')}</div>
    <Input value={goal} placeholder={t('managerGoalPlaceholder')} aria-label={t('managerGoalTitle')}
      onChange={event => setGoal(event.target.value)} />
    <Input value={workspace} placeholder={t('managerWorkspacePlaceholder')} aria-label={t('managerWorkspace')}
      onChange={event => setWorkspace(event.target.value)} />
    <div className="dt-row-actions"><Button variant="primary" size="sm" type="submit" disabled={!goal.trim() || busy}>
      {t('managerSend')}</Button></div>
  </form>
}

/** The Manager page, opened from the sidebar above the workspace list. */
export function ManagerPage() {
  const { t, call } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET manager'), [])
  return <>
    <PageHead title={t('managerTitle')} />
    {error && <p className="dt-error" role="alert">{error.message}</p>}
    <GoalForm onSent={() => { void reload() }} />
    {data?.managerSessionId && <div className="dt-row-actions">
      <SessionButton variant="outline" sessionId={data.managerSessionId} label={t('managerOpenManager')} />
    </div>}
    <Section title={t('managerTasks')} count={data?.tasks.length}>
      {!data || data.tasks.length === 0 ? <p className="dt-hint">{t('managerNoTasks')}</p>
        : <ul className="dt-list">{data.tasks.map(task => <TaskCard key={task.id} task={task} />)}</ul>}
    </Section>
    <Section title={t('managerAgents')} count={data?.agents.length}>
      {!data || data.agents.length === 0 ? <p className="dt-hint">{t('managerNoAgents')}</p>
        : <ul className="dt-list">{data.agents.map(agent => <AgentCard key={agent.id} agent={agent} t={t} />)}</ul>}
    </Section>
  </>
}
