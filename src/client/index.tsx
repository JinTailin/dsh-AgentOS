/** Browser plugin entry point registering the Manager sidebar icon and page, and the Plugin Manager config view. */
import { useCallback, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SidebarPanelIconOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { PluginConfigViewProps } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { openKnownSession, SessionNavigationError } from '../navigation.ts'
import { ManagerPage } from './manager.tsx'
import { MemoryPage } from './memory.tsx'
import { PanelProvider } from './provider.tsx'
import { PluginConfig } from './deployment.tsx'
import { en, zh } from './locales.ts'
import type { T } from './text.ts'
import STYLES from './client.css?raw'

type ClientContext = Context & { sessions: ISessions }
const NS = 'dshSuperagent'
const MANAGER_ID = 'dsh-manager' as MainPanelId
const MEMORY_ID = 'dsh-memory' as MainPanelId
const ENTRY = 'dsh-superagent'

function ManagerIcon({ size }: SidebarPanelIconOwnerProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M4 8h3v8H4zM10.5 6h3v12h-3zM17 9h3v6h-3z" /><path d="M7 12h3.5M13.5 12H17" />
  </svg>
}
function MemoryIcon({ size }: SidebarPanelIconOwnerProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M12 3a4 4 0 0 0-4 4v1a3 3 0 0 0 0 6v1a4 4 0 0 0 8 0v-1a3 3 0 0 0 0-6V7a4 4 0 0 0-4-4z" />
    <path d="M9 9h6M9 15h6" />
  </svg>
}

/** The Manager page: its own sidebar entry, above the workspace list. */
function ManagerMounted({ ctx, t }: { ctx: ClientContext; t: T }) {
  const openSession = useCallback(async (id: string) => {
    try {
      await openKnownSession(ctx.sessions, id as SessionId, target => { ctx.uiWorkspace.openSession(target) }, new AbortController().signal)
    } catch (error) {
      if (error instanceof SessionNavigationError) throw new Error(t(error.code === 'not-ready' ? 'sessionListNotReady' : 'managerSessionNotListed'))
      throw error
    }
  }, [ctx, t])
  return <PanelProvider t={t} openSession={openSession} navigate={() => {}} back={() => {}} backLabel="">
    <div className="dt-page"><div className="dt-column"><ManagerPage /></div></div>
  </PanelProvider>
}

export const inject = ['slots', 'locale', 'sessions', 'uiWorkspace']

/** The Memory page: its own sidebar entry beside Manager. */
function MemoryMounted({ t }: { t: T }) {
  return <PanelProvider t={t} navigate={() => {}} back={() => {}} backLabel="">
    <div className="dt-page"><div className="dt-column"><MemoryPage /></div></div>
  </PanelProvider>
}

/** The sidebar footer toggle: folds and unfolds the workspace/session list of DSH's sidebar, keeping its header. */
function WorkspaceFold({ t }: { t: T }) {
  const [folded, setFolded] = useState(() => document.body.classList.contains('dt-workspaces-folded'))
  const toggle = useCallback(() => {
    setFolded(current => {
      const next = !current
      document.body.classList.toggle('dt-workspaces-folded', next)
      return next
    })
  }, [])
  return <button type="button" className="dt-sidebar-fold" aria-pressed={folded} onClick={toggle}
    title={t(folded ? 'managerUnfoldWorkspaces' : 'managerFoldWorkspaces')}>
    <span className="dt-sidebar-fold-label">{t(folded ? 'managerUnfoldWorkspaces' : 'managerFoldWorkspaces')}</span>
  </button>
}

/** Registers the Manager page and sidebar icon, and the Plugin Manager config view; `configForms` is optional. */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-superagent: dictionaries')
  const t = ctx.locale.bind(NS)
  // Agent OS styling applies page-wide: the Manager hero, the review window, and the sidebar's folded workspaces.
  ctx.effect(() => {
    const style = document.createElement('style')
    style.dataset.dshSuperagent = 'manager'
    style.textContent = STYLES
    document.head.append(style)
    return () => { style.remove() }
  }, 'dsh-superagent: manager styles')
  // The Agent OS product title, replacing the host's default in the browser tab; re-applied when the app sets it back.
  ctx.effect(() => {
    const title = document.createElement('title')
    title.dataset.dshSuperagent = 'manager'
    document.head.append(title)
    let applying = false
    const apply = () => {
      if (document.title === 'Agent OS') return
      applying = true
      document.title = 'Agent OS'
      applying = false
    }
    const observer = new MutationObserver(() => { if (!applying) apply() })
    observer.observe(document.head, { childList: true, characterData: true, subtree: true })
    apply()
    return () => { observer.disconnect(); title.remove() }
  }, 'dsh-superagent: agent os title')
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: MANAGER_ID, locale: NS, inject: () => ({}) },
    (props: { t: T }) => <ManagerMounted ctx={ctx} t={props.t} />))
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: MEMORY_ID, locale: NS, inject: () => ({}) },
    (props: { t: T }) => <MemoryMounted t={props.t} />))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: MANAGER_ID, order: 5,
    label: () => t('managerPanel'), locale: NS }, ManagerIcon))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: MEMORY_ID, order: 6,
    label: () => t('managerMemoryPanel'), locale: NS }, MemoryIcon))
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({ name: 'sidebar.footer.action', id: 'dsh-manager-fold', locale: NS, order: 10 },
    (props: { t: T }) => <WorkspaceFold t={props.t} />))
  ctx.slots.inject('plugins.row.config', () => ctx.slots.register({ name: 'plugins.row.config', key: `${ENTRY}#${ENTRY}`, locale: NS },
    (props: PluginConfigViewProps & { t: T }) => <PluginConfig t={props.t} view={props.view} form={props.form} />))
}
