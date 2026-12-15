// Build for the vendored DS-Bot window (see README, "Vendored interface").
// The component code is unchanged; this file only resolves the DeepSeek Harness
// interface modules it used to take from the desktop app, and collects the CSS
// that app used to inject at runtime.
import { readFile } from 'node:fs/promises'
import { resolve, sep as nativeSep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build as esbuild } from 'esbuild'
import { defineConfig } from 'vite'

const here = fileURLToPath(new URL('.', import.meta.url))
const toVitePath = p => p.split(nativeSep).join('/')
const clientDir = toVitePath(resolve(here, 'ds-bot/src/client'))
const uiSrcDir = toVitePath(resolve(here, 'app/ui/src'))
const compat = name => toVitePath(resolve(here, 'compat', name))

const EAGER_CSS_SPECS = [
  ['ui/index.js', ['UI_CSS']],
  ['styles.js', ['SHELL_CSS']],
  ['sidebar.js', ['SIDEBAR_CSS', 'RETURN_CSS']],
  ['inbox.js', ['INBOX_CSS']],
  ['styles.js', ['CONVERSATION_CSS']],
  ['paste-card.js', ['PASTE_CSS']],
  ['opening.js', ['OPENING_CSS']],
  ['user-message.js', ['USER_MESSAGE_CSS']],
  ['widget-cell.js', ['WIDGET_CSS']],
  ['changes-card.js', ['CHANGES_CSS']],
  ['handoff-card.js', ['HANDOFF_CSS']],
  ['turn-error.js', ['TURN_ERROR_CSS']],
  ['queue-dock.js', ['QUEUE_CSS']],
  ['text-annotation.js', ['ANNOTATION_CSS']],
  ['secret-card.js', ['SECRET_CSS']],
  ['connectors.js', ['CONNECTOR_CSS']],
  ['model-menu.js', ['MODEL_CSS']],
  ['folder-menu.js', ['FOLDER_CSS']],
  ['permission-picker.js', ['PERMISSION_CSS']],
  ['bot-settings.js', ['BOT_SETTINGS_CSS']],
  ['settings-shell.js', ['SETTINGS_SHELL_CSS']],
  ['agent-cards.js', ['AGENT_CARDS_CSS']],
  ['agent-preset-menu.js', ['AGENT_PRESET_CSS']],
  ['avatar-library.js', ['AVATAR_LIBRARY_CSS']],
  ['group-settings.js', ['GROUP_SETTINGS_CSS']],
  ['computer.js', ['COMPUTER_CSS']],
  ['side-chat.js', ['SIDE_CSS']],
  ['side-app-styles.js', ['SIDE_APP_CSS']],
  ['goal.js', ['GOAL_CSS']],
  ['task-board.js', ['TASK_CSS']],
  ['group-delegations.js', ['DELEGATIONS_CSS']],
  ['learning-card.js', ['LEARNING_CSS']],
  ['schedules.js', ['SCHEDULE_CSS']],
  ['feedback.js', ['FEEDBACK_CSS']],
  ['privacy-page.js', ['PRIVACY_CSS']],
  ['member-status.js', ['MEMBER_CSS']],
  ['group-activity.js', ['GROUP_ACTIVITY_CSS']],
  ['approval-card.js', ['APPROVAL_CARD_CSS']],
  ['about.js', ['ABOUT_CSS']],
  ['appearance-page.js', ['APPEARANCE_PAGE_CSS']],
  ['bot-models-page.js', ['BOT_MODELS_CSS']],
  ['connectors-page.js', ['CONNECTORS_PAGE_CSS']],
  ['im-page.js', ['IM_CSS']],
  ['model-editor.js', ['MODEL_EDITOR_CSS']],
  ['providers-page.js', ['PROVIDERS_CSS']],
  ['provider-logos.js', ['PROVIDER_LOGO_CSS']],
  ['retry-editor.js', ['RETRY_EDITOR_CSS']],
  ['services-settings.js', ['SERVICES_CSS']],
  ['shortcuts-page.js', ['SHORTCUTS_PAGE_CSS']],
  ['usage-page.js', ['USAGE_CSS']],
]

const VIRTUAL_EAGER_CSS_ID = 'virtual:ds-bot-eager.css'
const RESOLVED_EAGER_CSS_ID = '\0virtual:ds-bot-eager.css'

// Some style modules touch the document while they load; give them a quiet one.
function fakeDocument() {
  const node = () => ({ style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, appendChild() {}, remove() {}, addEventListener() {}, removeEventListener() {} })
  return {
    createElement: node,
    createTextNode: () => ({}),
    documentElement: node(),
    head: node(),
    body: node(),
    getElementById: () => null,
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
  }
}

async function extractEagerCss() {
  const entry = EAGER_CSS_SPECS
    .map(([file, names], i) => `import { ${names.join(', ')} } from ${JSON.stringify(toVitePath(resolve(clientDir, file)))}; export const _${i} = [${names.join(', ')}];`)
    .join('\n')
  const result = await esbuild({
    stdin: { contents: entry, resolveDir: clientDir, loader: 'js' },
    bundle: true,
    metafile: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    treeShaking: true,
    logLevel: 'silent',
    external: ['react', 'react-dom'],
    alias: {
      '@deepseek-ai/dsh-client-ui-primitives': toVitePath(resolve(uiSrcDir, 'primitives.js')),
      'ds-bot/deep-view/react': compat('deep-view-stub.js'),
      'ds-bot/deep-view/fence-languages': compat('deep-view-stub.js'),
    },
  })
  const inputs = Object.keys(result.metafile?.inputs ?? {}).filter(p => !p.startsWith('<'))
  const stub = new Proxy(function stub() { return null }, {
    get: (_target, key) => (key === '__esModule' ? true : key === 'DEEP_VIEW_CSS' ? '' : stub),
  })
  const mod = { exports: {} }
  runInNewContext(result.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require: () => stub,
    console,
    URL,
    URLSearchParams,
    Map,
    Set,
    WeakMap,
    RegExp,
    Math,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Symbol,
    Promise,
    JSON,
    Date,
    Intl,
    navigator: { userAgent: '', platform: '' },
    window: undefined,
    document: fakeDocument(),
    setTimeout,
    clearTimeout,
    queueMicrotask,
  })
  const parts = []
  for (let i = 0; i < EAGER_CSS_SPECS.length; i += 1) {
    for (const css of mod.exports[`_${i}`]) {
      if (typeof css === 'string' && css.trim() !== '') parts.push(css)
    }
  }
  return { css: parts.join('\n'), inputs }
}

const eagerCss = {
  name: 'ds-bot-eager-css',
  resolveId(id) {
    if (id === VIRTUAL_EAGER_CSS_ID) return RESOLVED_EAGER_CSS_ID
    return null
  },
  async load(id) {
    if (id !== RESOLVED_EAGER_CSS_ID) return null
    const { css, inputs } = await extractEagerCss()
    for (const input of inputs) this.addWatchFile(toVitePath(resolve(process.cwd(), input)))
    return css
  },
}

const ALIASES = new Map([
  ['@deepseek-ai/dsh-client-store', toVitePath(resolve(uiSrcDir, 'dsh-client-store-compat.js'))],
  ['@deepseek-ai/dsh-client-ui-primitives', toVitePath(resolve(uiSrcDir, 'primitives.js'))],
  ['@deepseek-ai/dsh-llm/assistant-stream', compat('assistant-stream.js')],
  ['@deepseek-ai/dsh-util-values', compat('util-values.js')],
  ['@deepseek-ai/cordis', compat('plugin-stub.js')],
  ['@deepseek-ai/dsh-client-ui-slots', compat('plugin-stub.js')],
  ['ds-bot/deep-view/fence-languages', compat('deep-view-stub.js')],
  ['ds-bot/deep-view/react', compat('deep-view-stub.js')],
])

// The vendored client imports its interface primitives from the window's own module.
const ownPrimitives = {
  name: 'ds-bot-own-primitives',
  enforce: 'pre',
  resolveId(source, importer) {
    const imp = (importer ?? '').split(nativeSep).join('/')
    if ((source === './dsh-primitives.js' && imp.includes('/ds-bot/src/client/'))
      || source.endsWith('/ds-bot/src/client/dsh-primitives.js')) {
      return toVitePath(resolve(uiSrcDir, 'primitives.js'))
    }
    return ALIASES.get(source) ?? null
  },
}

export default defineConfig({
  root: toVitePath(resolve(here, 'app/ui')),
  base: '/',
  publicDir: toVitePath(resolve(here, 'ds-bot/assets')),
  plugins: [ownPrimitives, eagerCss],
  resolve: { dedupe: ['react', 'react-dom'] },
  build: {
    outDir: toVitePath(resolve(here, 'dist')),
    emptyOutDir: true,
    chunkSizeWarningLimit: 4096,
  },
})
