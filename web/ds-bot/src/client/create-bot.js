import { createElement as h, useState } from 'react'
import { ChevronLeftIcon, CloseIcon } from './icons.js'
import { useCloseLayer, useEscape } from './overlay-hooks.js'
import { Dialog } from './ui/dialog.js'
import { t } from './i18n.js'

// fx-bot bot names: 1-32 letters, digits, _ or - (src/names.js).
const fxNameProblem = (name) => {
  const text = String(name ?? '').trim()
  if (text === '') return t('A Bot needs a name')
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(text)) return t('A Bot name is 1-32 letters, digits, _ or -, and starts with a letter or digit')
  return undefined
}

// The new-Bot form: name, model and instructions. Nothing exists until Create.
// Empty model follows FX_MODEL; empty instructions get fx-bot's default.
export function CreateBot({ roster, actions, start, brief = '', onBack, canGoBack, onCreated, inline = false }) {
  const [name, setName] = useState(start?.name ?? '')
  const [model, setModel] = useState('')
  const [instructions, setInstructions] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEscape(onBack)
  useCloseLayer(onBack)
  const finalName = name.trim()
  const clash = finalName !== '' && roster.bots.some(bot => bot.name.toLowerCase() === finalName.toLowerCase())
  const problem = clash ? t('A Bot named {name} already exists', { name: finalName }) : fxNameProblem(finalName)
  const blocked = busy || finalName === '' || Boolean(problem)
  const create = async () => {
    if (blocked) return
    setError('')
    setBusy(true)
    try {
      const payload = { name: finalName }
      if (model.trim()) payload.model = model.trim()
      if (instructions.trim()) payload.instructions = instructions.trim()
      if (brief && brief.trim()) payload.brief = brief.trim()
      const bot = await actions.createBot(payload)
      onCreated(bot)
    } catch (failure) {
      setError(failure?.message ?? String(failure))
      setBusy(false)
    }
  }
  const createOnEnter = (event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); void create() } }
  const card = h('div', { className: 'bt-create-card' },
    h('label', { className: 'bt-field' },
      h('span', { className: 'bt-field-label' }, t('Name')),
      h('input', {
        className: 'bt-input', autoFocus: !inline, value: name, maxLength: 32, 'aria-label': t('Name'),
        onChange: event => setName(event.target.value),
        onKeyDown: createOnEnter,
      }),
      problem && finalName !== '' ? h('span', { className: 'bt-note bt-danger' }, problem) : null),
    h('label', { className: 'bt-field' },
      h('span', { className: 'bt-field-label' }, t('Model')),
      h('input', {
        className: 'bt-input', value: model, maxLength: 120, 'aria-label': t('Model'),
        placeholder: t('the group default'),
        onChange: event => setModel(event.target.value),
        onKeyDown: createOnEnter,
      }),
      h('span', { className: 'bt-note' }, t('Leave it empty to follow the default model.'))),
    h('label', { className: 'bt-field' },
      h('span', { className: 'bt-field-label' }, t('Instructions')),
      h('textarea', { className: 'bt-input bt-input-area', value: instructions, placeholder: t('What this Bot is responsible for\u2026'), 'aria-label': t('Instructions'), onChange: event => setInstructions(event.target.value) })),
    error ? h('div', { className: 'bt-error', role: 'alert', style: { padding: 0 } }, error) : null,
    h('div', { className: 'bt-create-foot' },
      h('button', { type: 'button', className: 'bt-soft', onClick: onBack }, canGoBack ? t('Back') : t('Cancel')),
      h('button', { type: 'button', className: 'bt-send bt-create-go', disabled: blocked, onClick: () => void create() }, busy ? t('Creating\u2026') : t('Create'))))
  if (inline) return h('div', { className: 'bt-create-inline', role: 'group', 'aria-label': t('Create Bot') }, card)
  return h(Dialog, { variant: 'sheet', ariaModal: true, dismiss: 'none', label: t('Create Bot'), className: 'bt-create' },
    h('div', { className: 'bt-create-head' },
      canGoBack ? h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Back to new chat'), onClick: onBack }, h(ChevronLeftIcon)) : h('span', { className: 'bt-create-gap' }),
      h('span', { className: 'bt-create-title' }, t('Create Bot')),
      h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Close'), onClick: () => actions.closeOverlay() }, h(CloseIcon))),
    h('div', { className: 'bt-create-body' }, card))
}
