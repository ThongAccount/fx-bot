import { createElement as h, useState } from 'react'
import { isMainOf } from './sources.js'
import { PlusIcon, ChevronRightIcon } from './icons.js'
import { AdminStar, BotAvatar, BotMark } from './mark.js'
import { Card, Row, InlineText, SwitchRow } from './bot-settings.js'
import { Segmented } from './motion.js'
import { t } from './i18n.js'

// fx-bot's reply modes for a group (POST /api/groups/:name/mode in src/web.js).
export const ROOM_MODES = [
  ['admin', 'Admin'],
  ['all', 'Everyone'],
  ['chain', 'Chain'],
]

export const shownMode = (room) => (['admin', 'all', 'chain'].includes(room.mode) ? room.mode : 'admin')

export function roomSubtitle(room, roster) {
  const admin = roster.byId[room.admin]
  return [t('{count} members', { count: room.members.length }), admin ? t('Admin {name}', { name: admin.name }) : t('No admin')].join(' · ')
}

// One preset for every member in the group, or each member's own. Turning it on starts
// from DSH's default preset.
function GroupPermission({ room, catalog, update, disabled = false }) {
  if (!catalog?.options?.length) return null
  const shared = room.permission !== undefined
  return h(Card, { title: t('Permissions') },
    h(SwitchRow, {
      label: t('Same for every member'), hint: t("Replaces each member's own permissions in this group."), on: shared, disabled,
      onChange: on => update({ permission: on ? catalog.defaultPreset ?? catalog.options[0].value : null }),
    }),
    shared ? h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack bt-gs-perm bt-veil' },
      h(PermissionPicker, { catalog, saved: room.permission, wide: true, disabled, onPick: permission => update({ permission }) })) : null)
}

// A group's shared to-do list, shown in its details: every member sees the same items,
// open ones first. The user ticks, deletes, or clears the completed ones here. Adding
// is a Bot tool (`group_todo`), so this panel keeps no input of its own.
export function GroupTodos({ room, actions }) {
  const todos = [...(room.todos ?? [])].sort((a, b) => Number(a.done === true) - Number(b.done === true) || (a.createdAt ?? 0) - (b.createdAt ?? 0))
  const open = todos.filter(item => item.done !== true).length
  const done = todos.length - open
  return h('div', { className: 'bt-gt' },
    h('div', { className: 'bt-gt-head' },
      h('div', { className: 'bt-section-title' }, t('Shared to-do'), open > 0 ? h('span', { className: 'bt-note' }, ` ${t('{count} open', { count: open })}`) : null),
      done > 0 ? h('button', { type: 'button', className: 'bt-mini', onClick: () => { void actions.roomTodoClear?.(room.id).catch(() => {}) } }, t('Clear completed')) : null),
    todos.length === 0
      ? h('div', { className: 'bt-gt-empty' }, t('No shared to-dos yet. Ask a Bot in this group to add one.'))
      : todos.map(item => h('div', { key: item.id, className: `bt-gt-row${item.done === true ? ' is-done' : ''}` },
        h('label', { className: 'bt-gt-main' },
          h('input', {
            type: 'checkbox',
            checked: item.done === true,
            onChange: () => { void actions.roomTodoCheck?.(room.id, item.id, item.done !== true).catch(() => {}) },
          }),
          h('span', { className: 'bt-gt-text' }, item.text)),
        h('button', {
          type: 'button', className: 'bt-x', 'aria-label': t('Delete'), title: t('Delete'),
          onClick: () => { void actions.roomTodoRemove?.(room.id, item.id).catch(() => {}) },
        }, '×'))))
}

// The one group setting fx-bot serves: who answers (POST /api/groups/:name/mode).
// Everything else the old form edited (name, notice, folder, members, permission,
// approvals) needs an endpoint fx-bot does not have (docs/web-ui-status.md).
export function GroupSettingsForm({ room, roster, actions, run }) {
  const readOnly = Boolean(roster?.readOnly)
  const mode = shownMode(room)
  const [adding, setAdding] = useState(false)
  const members = room.members.map(id => roster.byId[id]).filter(Boolean)
  const outside = (roster.bots ?? []).filter(bot => !room.members.includes(bot.id))
  const admin = roster.byId[room.admin]
  const update = patch => (readOnly ? undefined : run(actions.updateRoom(room.id, patch)))
  const setMode = (next) => {
    if (readOnly || mode === next) return
    void run(fetch(`api/groups/${encodeURIComponent(room.name)}/mode`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: next }),
    }).then((response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
    }))
  }
  return h('div', { className: 'bt-bs' },
    h(Card, { title: t('Profile') },
      h(Row, { label: t('Name') },
        h(InlineText, { label: t('Group name'), value: room.name, placeholder: t('Name after members'), maxLength: 32, disabled: readOnly, required: true, onSave: name => update({ name }) }))),
    h(Card, { title: t('Who answers') },
      h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
        h(Segmented, { label: t('Who answers'), value: mode }, ROOM_MODES.map(([id, label]) => h('button', {
          key: id, type: 'button', 'aria-pressed': mode === id, disabled: readOnly,
          onClick: () => setMode(id),
        }, t(label)))))),
    h(Card, { title: t('Members · {count}', { count: members.length }) },
      members.map((member) => {
        const leads = room.admin === member.id
        return h('div', { key: member.id, className: 'bt-set-row bt-bs-row bt-gs-member' },
          h('span', { className: 'bt-gs-who', title: t("Open {name}'s chat", { name: member.name }) },
            h(BotAvatar, { bot: member, size: 26, main: isMainOf(roster, member.id), admin: leads, live: false }),
            h('span', { className: 'bt-row-title' }, member.name),
            leads ? h('span', { className: 'bt-tag' }, t('Admin')) : null),
          leads
            ? h('button', { type: 'button', className: 'bt-mini', disabled: true, title: t('Current admin') }, t('Admin'))
            : h('button', { type: 'button', className: 'bt-mini', disabled: readOnly, onClick: () => update({ admin: member.id }) }, t('Make admin')),
          members.length > 1 ? h('button', { type: 'button', className: 'bt-x', disabled: readOnly || leads, 'aria-label': t('Remove {name} from the group', { name: member.name }), title: leads ? t('Make another bot admin first') : t('Remove from group'), onClick: () => update({ remove: [member.id] }) }, '×') : null)
      }),
      adding && !readOnly
        ? [...outside.map(bot => h('button', { key: bot.id, type: 'button', className: 'bt-set-row bt-bs-row bt-gs-pick', onClick: () => { setAdding(false); void update({ add: [bot.id] }) } },
            h(BotMark, { bot, size: 22 }),
            h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, bot.name)),
            h('span', { className: 'bt-set-hint' }, t('Add')))),
          h('button', { key: 'cancel', type: 'button', className: 'bt-set-row bt-bs-row bt-gs-add', onClick: () => setAdding(false) }, t('Cancel'))]
        : outside.length > 0
          ? h('button', { type: 'button', className: 'bt-set-row bt-bs-row bt-gs-add', disabled: readOnly, onClick: () => { if (!readOnly) setAdding(true) } }, h(PlusIcon), t('Add member'))
          : null,
      h('div', { className: 'bt-set-row bt-gs-note' }, h('span', { className: 'bt-set-hint' },
        members.length < 2 ? t('Add a Bot first: a group chat needs at least two.')
          : admin ? t('As admin, {name} can assign work to members, change group settings, and post here.', { name: admin.name })
            : t('No admin yet.')))))
}

// A new group chat from Settings: its admin first, then the other members, then a name
// if the member names will not do.
export function NewGroupForm({ roster, actions, run, onCreated, onCancel }) {
  const [admin, setAdmin] = useState(null)
  const [members, setMembers] = useState([])
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const toggle = id => setMembers(list => (list.includes(id) ? list.filter(item => item !== id) : [...list, id]))
  const pickAdmin = (id) => { setAdmin(id); setMembers(list => list.filter(item => item !== id)) }
  const create = async () => {
    if (busy || admin === null || members.length === 0) return
    setBusy(true)
    let room
    const done = await run(actions.createRoom([admin, ...members], { admin, greet: true, ...(name.trim() ? { name: name.trim() } : {}) }).then((value) => { room = value }))
    if (done && room) onCreated(room)
    else setBusy(false)
  }
  const chip = (bot, on, onClick, role) => h('button', {
    key: bot.id, type: 'button', role, className: 'bt-ng-chip', 'aria-checked': on, onClick,
  }, h(BotAvatar, { bot, size: 22, badge: false, live: false }), h('span', { className: 'bt-ng-name' }, bot.name), on && role === 'radio' ? h(AdminStar) : null)
  return h('div', { className: 'bt-set-card bt-ng' },
    h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label bt-ng-label' }, h(AdminStar), t('Choose the group admin'))),
      h('div', { className: 'bt-ng-picks', role: 'radiogroup', 'aria-label': t('Group admin') },
        roster.bots.map(bot => chip(bot, admin === bot.id, () => pickAdmin(bot.id), 'radio')))),
    admin === null ? null : h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack bt-ng-step' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Who to chat with…'))),
      h('div', { className: 'bt-ng-picks', role: 'group', 'aria-label': t('Members') },
        roster.bots.filter(bot => bot.id !== admin).map(bot => chip(bot, members.includes(bot.id), () => toggle(bot.id), 'checkbox')))),
    admin === null || members.length === 0 ? null : h('label', { className: 'bt-set-row bt-bs-row bt-ng-step' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Name'))),
      h('input', { className: 'bt-bs-input', value: name, maxLength: 60, placeholder: t('Name after members'), onChange: event => setName(event.target.value) })),
    h('div', { className: 'bt-set-row bt-task-foot' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onCancel }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: busy || admin === null || members.length === 0, onClick: () => void create() }, t('Create group chat'))))
}

export const GROUP_SETTINGS_CSS = `
.bt-ng{animation:bt-q-in .4s cubic-bezier(.22,1,.36,1),bt-veil-in .2s ease-out}
.bt-ng-step{animation:bt-veil-in .22s ease-out}
.bt-ng-label{display:inline-flex;align-items:center;gap:6px}
.bt-ng-picks{display:flex;flex-wrap:wrap;gap:6px}
.bt-ng-chip{display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 10px 0 5px;border-radius:999px;border:.5px solid var(--bt-line);background:var(--bt-card);color:var(--bt-ink-2);font:inherit;font-size:13px;cursor:pointer;transition:background-color .12s ease,color .12s ease,border-color .12s ease,scale .3s cubic-bezier(.34,1.56,.64,1)}
.bt-ng-chip:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-ng-chip:active{scale:.96}
.bt-ng-chip[aria-checked=true]{background:var(--bt-active);border-color:var(--bt-line-2);color:var(--bt-ink)}
.bt-ng-chip .bt-admin-star{animation:bt-check-pop .4s cubic-bezier(.34,1.56,.64,1)}
.bt-ng-name{max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
@media (prefers-reduced-motion:reduce){.bt-ng,.bt-ng-step,.bt-ng-chip .bt-admin-star{animation:none}}
.bt-gs-member{gap:8px}
.bt-gs-who{flex:1;display:flex;align-items:center;gap:8px;min-width:0;padding:0;border:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.bt-gs-who .bt-row-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-gs-who:hover .bt-row-title{text-decoration:underline;text-underline-offset:2px}
.bt-gs-add{gap:8px;color:var(--bt-ink-2)}
.bt-gs-pick{gap:10px;animation:bt-rise .16s ease-out}
.bt-bs-stack .bt-seg{align-self:stretch}
.bt-gt{display:flex;flex-direction:column;gap:4px}
.bt-gt-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px}
.bt-gt-head>.bt-section-title{margin:0}
.bt-gt-head>.bt-mini{flex:none}
.bt-gt-row{display:flex;align-items:flex-start;gap:4px;padding:3px 0;font-size:13px;line-height:18px;color:var(--bt-ink)}
.bt-gt-main{flex:1;display:flex;align-items:flex-start;gap:8px;min-width:0;cursor:pointer}
.bt-gt-row input{margin:2px 0 0;flex:none;accent-color:var(--bt-accent);cursor:pointer}
.bt-gt-text{min-width:0;overflow-wrap:anywhere}
.bt-gt-row.is-done .bt-gt-text{color:var(--bt-ink-3);text-decoration:line-through}
.bt-gt-row .bt-x{flex:none;margin-top:-3px}
.bt-gt-empty{font-size:12px;line-height:16px;color:var(--bt-ink-3)}
@media (prefers-reduced-motion:reduce){.bt-gs-pick{animation:none}}
`
