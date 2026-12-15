// The Settings screen: read only, and only what fx-bot can back. One view from
// `settings-view` — the default model, the data folders, the web address and
// the versions. There are no editable rows and no other pages.
import { createElement as h, Fragment, useEffect, useState } from 'react'
import { Dialog } from './ui/dialog.js'
import { CloseIcon } from './icons.js'
import { hostText, t } from './i18n.js'

export const SETTINGS_CSS = `
.bt-settings{position:relative;width:min(560px,calc(100vw - 48px));max-height:min(640px,calc(100vh - 2*max(32px,var(--bt-overlay-top,32px))));background:var(--bt-main);border-radius:20px;border:.5px solid var(--bt-line-2);box-shadow:0 24px 80px rgba(0,0,0,.24);display:flex;flex-direction:column;overflow:hidden;color:var(--bt-ink)}
.bt-settings-head{display:flex;align-items:center;gap:8px;height:60px;flex:none;padding:0 14px 0 24px;border-bottom:.5px solid var(--bt-line);box-sizing:border-box}
.bt-settings-head h2{margin:0;font-size:17px;line-height:24px;font-weight:600;white-space:nowrap}
.bt-settings-head-gap{flex:1}
.bt-settings-body{flex:1;overflow-y:auto;padding:18px 24px 22px;display:flex;flex-direction:column;gap:18px}
.bt-settings-sec{display:flex;flex-direction:column;gap:6px}
.bt-settings-title{font-size:13px;line-height:18px;font-weight:600;color:var(--bt-ink-2)}
.bt-settings-row{display:flex;flex-direction:column;gap:2px;padding:8px 0;border-bottom:.5px solid var(--bt-line)}
.bt-settings-row:last-child{border-bottom:0}
.bt-settings-label{font-size:13px;line-height:18px;color:var(--bt-ink-2)}
.bt-settings-value{font-size:14px;line-height:20px;overflow-wrap:anywhere}
.bt-settings-note{font-size:12px;line-height:17px;color:var(--bt-ink-3)}
`

function Row({ label, value, note }) {
  return h('div', { className: 'bt-settings-row' },
    h('span', { className: 'bt-settings-label' }, label),
    h('span', { className: 'bt-settings-value' }, value),
    note ? h('span', { className: 'bt-settings-note' }, note) : null)
}

function Section({ title, children }) {
  return h('section', { className: 'bt-settings-sec' },
    h('div', { className: 'bt-settings-title' }, title),
    children)
}

export function SettingsDialog({ actions, leaving = false }) {
  const [view, setView] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let stop = false
    actions.settingsView?.().then((value) => { if (!stop) setView(value) }).catch((failure) => { if (!stop) setError(failure?.message ?? String(failure)) })
    return () => { stop = true }
  }, [])
  const close = () => actions.closeSettings?.()
  return h(Dialog, {
    variant: 'console',
    layer: 'CONSOLE_CHILD',
    size: 'lg',
    leaving,
    label: t('Settings'),
    onClose: close,
    className: 'bt-settings',
  },
    h('div', { className: 'bt-settings-head' },
      h('h2', null, t('Settings')),
      h('span', { className: 'bt-settings-head-gap' }),
      h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Close settings'), onClick: close }, h(CloseIcon))),
    h('div', { className: 'bt-settings-body' },
      error ? h('div', { className: 'bt-error', role: 'alert', style: { padding: 0 } }, hostText(error))
        : view === null ? h('div', { className: 'bt-empty' }, t('Loading…'))
          : h(Fragment, null,
            h(Section, { title: t('Model') },
              h(Row, {
                label: t('Default model (FX_MODEL)'),
                value: view.defaultModel ?? t('Not set'),
                note: view.defaultModelNote ?? null,
              })),
            h(Section, { title: t('Folders') },
              h(Row, { label: t('Data folder (FX_HOME)'), value: view.dataDir }),
              h(Row, { label: t('Sessions folder'), value: view.sessionsDir }),
              h(Row, { label: t('Workspace folder'), value: view.workspaceDir })),
            h(Section, { title: t('Web') },
              h(Row, { label: t('Web address'), value: view.webUrl }),
              view.lanUrl ? h(Row, { label: t('On your network'), value: view.lanUrl }) : null,
              h(Row, {
                label: t('Port'),
                value: String(view.webPort),
                note: view.webHostSource === '--host' ? t('Set with --host.')
                  : view.webHostSource === 'FX_WEB_HOST' ? t('Set with FX_WEB_HOST.')
                    : t('Default. Set FX_WEB_HOST or --host to change it.'),
              })),
            h(Section, { title: t('Versions') },
              h(Row, { label: t('fx-bot'), value: view.appVersion ?? t('Not known') }),
              h(Row, { label: t('libfx'), value: view.libfxVersion ?? t('Not known') })))))
}
