// The bot detail panel host. Moved out of browser-pane.js in the fx-bot
// cleanup: the old file also carried the Browser and Computer pages, which need
// DS Bot backends, but the details page is one fx-bot can fill, and this host
// renders only it (docs/web-ui-status.md). The width drag survives.
//
// Reference: DS-Bot 2.x by Fei Craft & Friends, Apache License 2.0 -- see NOTICE.
import { createElement as h, useEffect, useRef, useState } from 'react'
import { DetailsDrawer } from './details-drawer.js'
import { useInert } from './overlay-hooks.js'
import { PANEL_LINGER_MS } from './panel-linger.js'

const useNull = () => null
const useEmptyTabs = () => ({ ids: [], active: null })
const useEmptyPages = () => ({})

const WIDTH_KEY = 'bt-panel-width'
const DEFAULT_WIDTH = 380

function boundsOf(el) {
  if (!el || typeof el.getBoundingClientRect !== 'function') return null
  const rect = el.getBoundingClientRect()
  const left = Number.isFinite(rect.left) ? rect.left : 0
  const right = Number.isFinite(rect.right) ? rect.right : left
  return { left, right, width: Math.max(0, right - left) }
}

function clampWidth(raw, column) {
  const max = column ? Math.max(300, column.width - 40) : 720
  return Math.min(max, Math.max(300, raw))
}

function storedWidth() {
  try {
    const raw = window.localStorage?.getItem(WIDTH_KEY)
    const n = raw ? Number(raw) : NaN
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_WIDTH
  } catch {
    return DEFAULT_WIDTH
  }
}

function storeWidth(width) {
  try { window.localStorage?.setItem(WIDTH_KEY, String(width)) } catch { /* private window */ }
}

export function BotPanel({ pane, leaving, covered, roster, actions, workspace, useSessions, useSessionStatus, useActivity, useWork, useBrowserTabs, useBrowserPages, useBrowserHolds, useComputer }) {
  const root = useRef(null)
  useInert(root, covered)
  const useTabs = useBrowserTabs ?? useEmptyTabs
  const usePages = useBrowserPages ?? useEmptyPages
  const useHolds = useBrowserHolds ?? useNull
  const [width, setWidth] = useState(storedWidth)
  const [dragging, setDragging] = useState(false)
  useEffect(() => {
    if (!dragging) return undefined
    document.documentElement.classList.add('bt-panel-resizing')
    return () => document.documentElement.classList.remove('bt-panel-resizing')
  }, [dragging])
  const beginDrag = (event) => {
    if (event.button !== undefined && event.button !== 0) return
    if (typeof event.preventDefault === 'function') event.preventDefault()
    const panel = root.current
    const column = panel?.parentElement ?? document.body
    const startX = event.clientX
    const startWidth = width
    let nextWidth = width
    setDragging(true)
    const move = (moveEvent) => {
      const box = boundsOf(panel)
      if (!box) return
      const colBox = boundsOf(column)
      nextWidth = clampWidth(startWidth + (startX - moveEvent.clientX), colBox)
      setWidth(nextWidth)
    }
    const end = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
      setDragging(false)
      storeWidth(nextWidth)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
  }
  return h('div', {
    ref: root,
    className: 'bt-panel',
    'data-leaving': leaving || undefined,
    'data-side': pane.side ?? 'right',
    style: { width: `${width}px` },
  },
    h('div', {
      className: 'bt-panel-resize', role: 'separator', 'aria-orientation': 'vertical',
      'aria-label': 'Resize panel', tabIndex: 0,
      onPointerDown: beginDrag,
    }),
    pane.view === 'workspace' && workspace && typeof workspace.render === 'function'
      ? h('div', { className: 'bt-panel-view bt-panel-workspace', 'data-workspace-view': '' },
          workspace.render(workspace.active, true))
      : h('div', { className: 'bt-panel-view bt-panel-details' },
      h(DetailsDrawer, {
                sessionId: pane.id, startTab: pane.tab, startRenaming: pane.renaming, hasStrip: true,
        extraMenuItems: [], onSelectSideApp: null,
        roster, actions, useSessions, useSessionStatus, useActivity, useWork,
        useBrowserTabs: useTabs, useBrowserPages: usePages, useBrowserHolds: useHolds, useComputer,
      }))
    )
}

// Kept for the shells and the resize cursor rule that lived in BROWSER_CSS.
export const PANEL_WIDTH = DEFAULT_WIDTH
export { PANEL_LINGER_MS }
