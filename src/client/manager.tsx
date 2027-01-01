/** Manager page: give the Manager a goal, see each task card with its sub-agents and workspaces, and review a task in a
 *  separate window where a person can accept it or ask for further work. */
import { useState, type FormEvent } from 'react'
import { usePoll, type ManagerQuestionView, type ManagerView as ManagerViewData } from './api.ts'
import { Button, Dot, Icon, Input, Modal, Tag } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { MarkdownLite, PageHead, Section, SessionButton, When } from './widgets.tsx'
import { errorText, type T } from './text.ts'

type ManagerView = ManagerViewData
type TaskRow = ManagerView['tasks'][number]
type UnitRow = TaskRow['units'][number]
type QuestionRow = ManagerQuestionView[number]

const unitDot = (state: UnitRow['state']) => state === 'running' ? 'ongoing' : state === 'done' ? 'done' : state === 'failed' ? 'error' : 'idle'
const taskDot = (state: TaskRow['state']) => state === 'done' ? 'done' : state === 'failed' ? 'error' : state === 'dispatched' ? 'ongoing' : 'idle'

/** Formats a token count compactly: 1234 -> "1.2K". */
function tokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K`
  return String(count)
}

/** Token usage of one agent's last unit in a task: tokens and cache hit rate. */
function Usage({ unit }: { unit: UnitRow }) {
  const { t } = usePanel()
  if (!unit.usage) return null
  const { total, cacheHitRate } = unit.usage
  const rate = Math.round((cacheHitRate ?? 0) * 100)
  return <span className="dt-usage" title={t('managerUsageTitle', { total: tokens(total), rate })}>
    <span>{t('managerTokens', { count: tokens(total) })}</span>
    <span className={rate >= 50 ? 'dt-usage-hit' : rate >= 20 ? 'dt-usage-mid' : 'dt-usage-low'}>{t('managerCacheHit', { rate })}</span>
  </span>
}

/** The token total of a task, summed over its units' settled usage. */
function taskUsage(task: TaskRow): { total: number; cacheHitRate: number } | undefined {
  let total = 0, cacheRead = 0, input = 0
  for (const unit of task.units) {
    if (!unit.usage) continue
    total += unit.usage.total
    cacheRead += unit.usage.cacheRead
    input += unit.usage.input + unit.usage.cacheWrite
  }
  if (!task.units.some(unit => unit.usage)) return undefined
  return { total, cacheHitRate: input > 0 ? Math.min(1, cacheRead / input) : 0 }
}

/** One sub-agent's entry inside a task card: its workspace folder and its name, its state and its latest output. */
function AgentLine({ unit, taskId }: { unit: UnitRow; taskId: string }) {
  const { t, call, notify } = usePanel()
  return <li className="dt-row">
    <Dot state={unitDot(unit.state)} label={unit.state} />
    <div className="dt-row-main">
      <div className="dt-row-title">
        <span>{t('managerAgentPrefix')} {unit.agent.name}</span>
        {unit.reused && <Tag tone="neutral">{t('managerReused')}</Tag>}
      </div>
      <div className="dt-row-meta">
        <span className="dt-mono">{t('managerFolder')} {unit.agent.directory}</span>
        {(unit.attempts ?? 0) > 0 && <span>{t('managerRecoveryAttempts', { count: unit.attempts ?? 0 })}</span>}
        <Usage unit={unit} />
        <When at={unit.createdAt} />
      </div>
      {unit.state === 'failed' && unit.error && <p className="dt-banner dt-danger" role="alert">
        <span className="dt-banner-label">{t('managerUnitFailed')} </span>{unit.error}</p>}
      {unit.result && <div className="dt-row-quote"><MarkdownLite text={unit.result.slice(0, 400)} /></div>}
    </div>
    <div className="dt-row-actions">
      <SessionButton variant="outline" sessionId={unit.agentSessionId} label={t('managerOpenAgent')} />
      {(unit.state === 'running' || unit.state === 'queued') && <Button variant="outline" size="sm" icon={<Icon name="stop" size={14} />}
        onClick={() => { call('POST manager/units/:id/stop', { id: unit.id }).catch(failure => notify(errorText(failure))) }}>{t('managerStop')}</Button>}
    </div>
  </li>
}

/** A task card: the person's goal with every sub-agent it was carried out by, one workspace each. */
function TaskCard({ task, onReview }: { task: TaskRow; onReview: (id: string) => void }) {
  const { t } = usePanel()
  const agents = new Set(task.units.map(unit => unit.agentId))
  const usage = taskUsage(task)
  const planning = task.state === 'accepted'
  return <li className="dt-card">
    <div className="dt-card-head">
      <div className="dt-row-title">{task.goal}</div>
      <div className="dt-row-actions">
        <Button variant="outline" size="sm" icon={<Icon name="review" size={14} />}
          onClick={() => { onReview(task.id) }}>{t('managerReview')}</Button>
      </div>
    </div>
    <div className="dt-row-meta">
      {planning ? <span className="dt-planning"><i className="dt-planning-dots" aria-hidden />{t('managerTaskState.accepted')}</span>
        : <Tag tone="neutral">{t(`managerTaskState.${task.state}` as T extends (key: infer K) => string ? K : never) }</Tag>}
      <span>{t('managerAgentCount', { count: agents.size })}</span>
      {task.workspace && <span className="dt-mono">{task.workspace}</span>}
      {usage && <span className="dt-usage"><span>{t('managerTokens', { count: tokens(usage.total) })}</span>
        <span className={Math.round(usage.cacheHitRate * 100) >= 50 ? 'dt-usage-hit' : 'dt-usage-mid'}>
          {t('managerCacheHit', { rate: Math.round(usage.cacheHitRate * 100) })}</span></span>}
      <When at={task.createdAt} />
    </div>
    {task.units.length > 0 && <ul className="dt-list">{task.units.map(unit => <AgentLine key={unit.id} unit={unit} taskId={task.id} />)}</ul>}
  </li>
}

/** The review window: one task's detailed results, an accept button, and a box for further requirements. */
function ReviewModal({ task, onClose, onChanged }: { task: TaskRow; onClose: () => void; onChanged: () => void }) {
  const { t, call, notify } = usePanel()
  const [requirement, setRequirement] = useState('')
  const [busy, setBusy] = useState<'complete' | 'refine' | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const settle = (next: 'complete' | 'refine') => (promise: Promise<unknown>) => {
    setBusy(next)
    setError(undefined)
    promise.then(() => { setBusy(undefined); onChanged(); onClose() })
      .catch((failure: unknown) => { setBusy(undefined); setError(errorText(failure)) })
  }
  const complete = () => { settle('complete')(call('POST manager/tasks/:id/complete', { id: task.id })) }
  const refine = () => {
    const text = requirement.trim()
    if (!text) return
    settle('refine')(call('POST manager/tasks/:id/refine', { id: task.id, body: { requirement: text } }))
  }
  const submit = (event: FormEvent) => { event.preventDefault(); refine() }
  return <Modal className="dt-review-modal" open onClose={onClose} title={t('managerReviewTitle')} closeLabel={t('close')}
    footer={<div className="dt-row-buttons">
      <Button variant="primary" size="sm" icon={<Icon name="decision" size={14} />} disabled={busy !== undefined}
        onClick={complete}>{t('managerComplete')}</Button>
      <Button variant="ghost" size="sm" onClick={onClose}>{t('close')}</Button>
    </div>}>
    <div className="dt-review-body">
      <div className="dt-row-title">{task.goal}</div>
      <div className="dt-row-meta">
        <Tag tone="neutral">{t('managerTaskState.' + task.state as never)}</Tag>
        {task.workspace && <span className="dt-mono">{t('managerWorkspace')}: {task.workspace}</span>}
        <When at={task.createdAt} />
      </div>
      <Section title={t('managerResults')} count={task.units.length}>
        {task.units.length === 0 ? <p className="dt-hint">{t('managerNoResults')}</p>
          : <ul className="dt-list">{task.units.map(unit => <li key={unit.id} className="dt-review-result">
            <div className="dt-review-head">
              <span className="dt-row-title">{unit.title}</span>
              <Dot state={unitDot(unit.state)} label={t('managerUnitState.' + unit.state as never)} />
              {unit.reused && <Tag tone="neutral">{t('managerReused')}</Tag>}
            </div>
            <div className="dt-row-meta">
              <span>{t('managerAgentPrefix')} {unit.agent.name}</span>
              <span className="dt-mono">{t('managerFolder')} {unit.agent.directory}</span>
              <When at={unit.updatedAt} />
            </div>
            <div className="dt-review-instructions"><span className="dt-hint">{t('managerInstructions')}</span>
              <MarkdownLite text={unit.instructions} /></div>
            <div className="dt-review-output"><span className="dt-hint">{t('managerOutput')}</span>
              {unit.result ? <MarkdownLite text={unit.result} /> : <span className="dt-hint">{t('managerNoOutput')}</span>}</div>
              <div className="dt-row-actions"><SessionButton variant="outline" sessionId={unit.agentSessionId} label={t('managerOpenAgent')} /></div>
            </li>)}</ul>}
      </Section>
      {error && <p className="dt-error" role="alert">{error}</p>}
      <form className="dt-review-refine" onSubmit={submit}>
        <label className="dt-hint" htmlFor="dt-review-requirement">{t('managerRefineLabel')}</label>
        <textarea id="dt-review-requirement" className="dt-textarea" rows={3} value={requirement}
          placeholder={t('managerRefinePlaceholder')} onChange={event => setRequirement(event.target.value)} />
        <div className="dt-row-actions">
          <Button variant="outline" size="sm" type="submit" disabled={!requirement.trim() || busy !== undefined}>{t('managerRefineSubmit')}</Button>
        </div>
      </form>
    </div>
  </Modal>
}

function GoalForm({ onSent, taskCount, agentCount }: { onSent: () => void; taskCount: number; agentCount: number }) {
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
  return <form className="dt-hero" onSubmit={submit}>
    <div className="dt-hero-top">
      <div className="dt-hero-badge">{t('managerBadge')}</div>
      <div className="dt-hero-stats">
        <span className="dt-hero-stat"><strong>{taskCount}</strong> {t('managerTasks')}</span>
        <span className="dt-hero-stat"><strong>{agentCount}</strong> {t('managerAgents')}</span>
      </div>
    </div>
    <h1 className="dt-hero-title">{t('managerHeroTitle')}</h1>
    <p className="dt-hero-sub">{t('managerHeroSub')}</p>
    <textarea className="dt-hero-input" rows={3} value={goal} placeholder={t('managerGoalPlaceholder')}
      aria-label={t('managerGoalTitle')} onChange={event => setGoal(event.target.value)} />
    <div className="dt-hero-bar">
      <Input className="dt-hero-workspace" value={workspace} placeholder={t('managerWorkspacePlaceholder')}
        aria-label={t('managerWorkspace')} onChange={event => setWorkspace(event.target.value)} />
      <Button variant="primary" size="md" type="submit" disabled={!goal.trim() || busy}>{t('managerSend')}</Button>
    </div>
  </form>
}


/** A sub-agent is waiting for a person's answer: shown prominently at the top of the Manager page. */
function QuestionsBanner() {
  const { t, call, notify } = usePanel()
  const { data, reload } = usePoll(() => call('GET manager/questions'), [])
  const pending = (data ?? []).filter(item => !item.answer?.length)
  const [draft, setDraft] = useState<Record<string, { selected: string[]; custom: string }>>({})
  if (!pending.length) return null
  const pick = (questionId: string, option: string, multi: boolean) => {
    setDraft(current => {
      const entry = current[questionId] ?? { selected: [], custom: '' }
      const selected = multi ? (entry.selected.includes(option) ? entry.selected.filter(item => item !== option) : [...entry.selected, option])
        : [option]
      return { ...current, [questionId]: { ...entry, selected } }
    })
  }
  const write = (questionId: string, custom: string) => {
    setDraft(current => ({ ...current, [questionId]: { ...(current[questionId] ?? { selected: [], custom: '' }), custom } }))
  }
  const answer = (question: QuestionRow, item: QuestionRow['questions'][number]) => {
    const entry = draft[item.id] ?? { selected: [], custom: '' }
    call('POST manager/questions/:id/answer', { id: question.id,
      body: { answers: [{ id: item.id, selected: entry.selected, ...(entry.custom.trim() ? { custom: entry.custom.trim() } : {}) }] } })
      .then(() => reload(), failure => notify(errorText(failure)))
  }
  return <div className="dt-questions" role="alert">
    <div className="dt-questions-head">
      <span className="dt-questions-badge">{t('managerQuestionsBadge')}</span>
      <span className="dt-questions-title">{t('managerQuestionsTitle', { count: pending.length })}</span>
    </div>
    <ul className="dt-list">{pending.map(question => <li key={question.id} className="dt-questions-card">
      <div className="dt-row-meta">
        <span>{t('managerAgentPrefix')} {question.agentName}</span>
        <span className="dt-mono">{question.title}</span>
        <When at={question.askedAt} />
      </div>
      {question.questions.map(item => {
        const entry = draft[item.id] ?? { selected: [], custom: '' }
        return <div key={item.id} className="dt-question-item">
          {item.header && <div className="dt-question-header">{item.header}</div>}
          <div className="dt-question-text">{item.question}</div>
          {item.detail && <div className="dt-hint">{item.detail}</div>}
          {item.options && item.options.length > 0 && <div className="dt-question-options">
            {item.options.map(option => <Button key={option.label} variant={entry.selected.includes(option.label) ? 'primary' : 'outline'}
              size="sm" title={option.description} onClick={() => pick(item.id, option.label, !!item.multiSelect)}>{option.label}</Button>)}
          </div>}
          <div className="dt-question-answer">
            <input className="dt-memory-search" value={entry.custom} placeholder={t('managerQuestionCustom')}
              aria-label={t('managerQuestionCustom')} onChange={event => write(item.id, event.target.value)} />
            <Button variant="primary" size="sm" onClick={() => answer(question, item)}
              disabled={!entry.selected.length && !entry.custom.trim()}>{t('managerQuestionSend')}</Button>
          </div>
        </div>
      })}
    </li>)}</ul>
  </div>
}

/** The Manager page, opened from the sidebar above the workspace list. */
export function ManagerPage() {
  const { t, call } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET manager'), [])
  const [reviewing, setReviewing] = useState<string | undefined>(undefined)
  const task = data?.tasks.find(item => item.id === reviewing)
  return <>
    <PageHead title={t('managerTitle')} />
    {error && <p className="dt-error" role="alert">{error.message}</p>}
    <QuestionsBanner />
    <GoalForm onSent={() => { void reload() }} taskCount={data?.tasks.length ?? 0} agentCount={data?.agents.length ?? 0} />
    {data?.managerSessionId && <div className="dt-row-actions">
      <SessionButton variant="outline" sessionId={data.managerSessionId} label={t('managerOpenManager')} />
    </div>}
    <Section title={t('managerTasks')} count={data?.tasks.length}>
      {!data || data.tasks.length === 0 ? <p className="dt-hint">{t('managerNoTasks')}</p>
        : <ul className="dt-list">{data.tasks.map(item => <TaskCard key={item.id} task={item} onReview={setReviewing} />)}</ul>}
    </Section>
    {task && <ReviewModal key={task.id} task={task} onClose={() => { setReviewing(undefined) }}
      onChanged={() => { void reload() }} />}
  </>
}
