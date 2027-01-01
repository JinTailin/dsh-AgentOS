/** Memory page: the compact knowledge the Manager carries between tasks, as its own sidebar entry beside Manager. */
import { useState } from 'react'
import { usePoll, type ManagerMemoryView } from './api.ts'
import { Button, Tag } from './controls.tsx'
import { ConfirmButton, PageHead, Section, When } from './widgets.tsx'
import { usePanel } from './provider.tsx'

type MemoryRow = ManagerMemoryView[number]
const MEMORY_KINDS: readonly MemoryRow['kind'][] = ['directory', 'habit', 'lesson']

/** What the Manager knows: folders it learned, the person's habits, and lessons, filterable and forgettable. */
export function MemoryPage() {
  const { t, call } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET manager/memories'), [])
  const [kind, setKind] = useState<MemoryRow['kind'] | 'all'>('all')
  const [query, setQuery] = useState('')
  const [consolidating, setConsolidating] = useState(false)
  const memories = data ?? []
  const needle = query.trim().toLowerCase()
  const shown = memories.filter(memory => (kind === 'all' || memory.kind === kind)
    && (!needle || `${memory.text} ${memory.directory ?? ''} ${memory.keywords.join(' ')}`.toLowerCase().includes(needle)))
  const label = (value: MemoryRow['kind'] | 'all') => value === 'all' ? t('managerMemoryAll') : t(`managerMemoryKind.${value}` as never)
  return <>
    <PageHead title={t('managerMemories')} />
    {error && <p className="dt-error" role="alert">{error.message}</p>}
    <div className="dt-row-actions dt-memory-filter">
      {(['all', ...MEMORY_KINDS] as const).map(value => <Button key={value} variant={kind === value ? 'primary' : 'outline'}
        size="sm" onClick={() => setKind(value)}>{label(value)}</Button>)}
      <input className="dt-memory-search" type="search" value={query} placeholder={t('searchPlaceholder')}
        aria-label={t('searchLabel')} onChange={event => setQuery(event.target.value)} />
      <Button variant="outline" size="sm" disabled={consolidating || memories.length < 2}
        onClick={() => { setConsolidating(true); call('POST manager/memories/consolidate').then(() => reload()).catch(() => {}).finally(() => setConsolidating(false)) }}>{t('managerMemoryConsolidate')}</Button>
    </div>
    <Section title={t('managerMemories')} count={memories.length}>
      {memories.length === 0 ? <p className="dt-hint">{t('managerNoMemories')}</p>
        : shown.length === 0 ? <p className="dt-hint">{t('empty')}</p>
          : <ul className="dt-list">{shown.map(memory => <li key={memory.id} className="dt-row">
            <Tag tone="neutral">{label(memory.kind)}</Tag>
            <div className="dt-row-main">
              <div className="dt-row-title">{memory.text}</div>
              <div className="dt-row-meta">
                {memory.directory && <span className="dt-mono">{t('managerMemoryDirectory')} {memory.directory}</span>}
                {memory.keywords.length > 0 && <span>{t('managerMemoryKeywords')} {memory.keywords.join(' · ')}</span>}
                <span>{t('managerMemoryUses', { count: memory.useCount })}</span>
                <When at={memory.updatedAt} />
              </div>
            </div>
            <div className="dt-row-actions"><ConfirmButton variant="ghost" label={t('managerMemoryDelete')} title={t('managerMemoryForgetTitle')}
              message={t('managerMemoryForgetNote')}
              onConfirm={() => call('DELETE manager/memories/:id', { id: memory.id }).then(() => reload())} /></div>
          </li>)}</ul>}
    </Section>
  </>
}
