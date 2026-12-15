// Fail the build if a built chunk uses a name that no module defines.
//
// esbuild and rolldown keep a free identifier as-is: if a helper is deleted
// but a call stays, the bundle builds fine and the window dies at run time
// with "x is not defined" (this killed the window on 871de99: the Settings
// edit removed useLandOnMainBot/useReportReady but TeamSidebar still called
// them, and the bundle kept the bare calls).
//
// Parse each built JS file with rolldown's parser (already a build
// dependency, via vite), walk scopes, and report every identifier reference
// that resolves to no declaration and is not a known global. Member names,
// object keys and labels are not references and are skipped.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, basename } from 'node:path'
import { parseSync } from 'rolldown/experimental'

const root = process.argv[2] ?? new URL('../web/dist', import.meta.url).pathname

const GLOBALS = new Set([
  'globalThis', 'window', 'document', 'navigator', 'location', 'history',
  'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  'requestAnimationFrame', 'cancelAnimationFrame', 'queueMicrotask',
  'fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'URL', 'URLSearchParams',
  'Date', 'Math', 'JSON', 'Object', 'Array', 'Map', 'Set', 'WeakMap', 'WeakSet',
  'Promise', 'Symbol', 'BigInt', 'Number', 'String', 'Boolean', 'RegExp', 'Error',
  'TypeError', 'ReferenceError', 'SyntaxError', 'RangeError', 'EvalError', 'URIError',
  'Reflect', 'Proxy', 'Intl', 'encodeURIComponent', 'decodeURIComponent',
  'encodeURI', 'decodeURI', 'parseInt', 'parseFloat', 'isNaN', 'isFinite',
  'structuredClone', 'atob', 'btoa', 'alert', 'confirm', 'prompt',
  'localStorage', 'sessionStorage', 'HTMLElement', 'Element', 'Node', 'Event',
  'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent', 'InputEvent',
  'FocusEvent', 'MutationObserver', 'ResizeObserver', 'IntersectionObserver',
  'getComputedStyle', 'matchMedia', 'requestIdleCallback', 'cancelIdleCallback',
  'AbortController', 'AbortSignal', 'DOMParser', 'Blob', 'File', 'FileReader',
  'FormData', 'Headers', 'Request', 'Response', 'CSS', 'crypto', 'performance',
  'screen', 'self', 'frames', 'top', 'parent', 'Image', 'Audio', 'Option',
  'Worker', 'SharedWorker', 'MessageChannel', 'MessagePort',
  'BroadcastChannel', 'Notification', 'undefined', 'NaN', 'Infinity',
  'global', 'process', 'require', 'module', 'exports', '__dirname', '__filename',
  'Buffer', 'setImmediate', 'clearImmediate', 'TextEncoder', 'TextDecoder',
  'WebAssembly', 'Atomics', 'SharedArrayBuffer', 'ArrayBuffer', 'DataView',
  'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array',
  'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array',
  'BigInt64Array', 'BigUint64Array', 'FinalizationRegistry', 'WeakRef',
  'AggregateError', 'SuppressedError', 'DisposableStack', 'AsyncDisposableStack',
  'queueMicrotask', 'TextTrack', 'Element', 'SVGElement', 'HTMLInputElement',
  'arguments', 'eval', 'Function', 'DOMMatrix', 'WebKitCSSMatrix', 'DOMRect',
  'devicePixelRatio', 'navigation', 'reportError', '__REACT_DEVTOOLS_GLOBAL_HOOK__',
  'unescape', 'escape', 'createImageBitmap', 'ClipboardItem', 'HTMLTextAreaElement',
  'HTMLSelectElement', 'XMLSerializer', 'MediaRecorder', 'AudioContext',
  'OfflineAudioContext', 'SpeechSynthesisUtterance', 'CSSStyleSheet',
  'WebGLRenderingContext', 'WebGL2RenderingContext', 'OffscreenCanvas',
  'WorkerGlobalScope', 'ImageBitmap', 'VideoFrame', 'ImageData',
  'HTMLImageElement', 'FontFace', 'HTMLCanvasElement', 'addEventListener',
  'removeEventListener', 'TouchEvent', 'WheelEvent', 'ResizeObserverEntry',
  'GestureEvent', 'getSelection', 'Document', 'Text', 'HTMLElement',
  'HTMLAnchorElement', 'HTMLButtonElement', 'HTMLDivElement', 'HTMLSpanElement',
  'Clipboard', 'Selection', 'Range', 'NodeFilter', 'TreeWalker', 'NodeIterator',
  'getSelection', 'scrollTo', 'scroll', 'moveTo', 'resizeTo', 'open', 'close',
  'print', 'stop', 'focus', 'blur', 'postMessage', 'origin', 'event', 'status',
  'innerWidth', 'innerHeight', 'outerWidth', 'outerHeight', 'screenX', 'screenY',
  'scrollX', 'scrollY', 'pageXOffset', 'pageYOffset', 'clientWidth',
  'visualViewport', 'orientation', 'devicePixelRatio',
])

function patternNames(pattern, out = new Set()) {
  if (!pattern) return out
  if (pattern.type === 'Identifier') out.add(pattern.name)
  else if (pattern.type === 'ObjectPattern') for (const p of pattern.properties ?? []) patternNames(p.value ?? p.argument, out)
  else if (pattern.type === 'ArrayPattern') for (const el of pattern.elements ?? []) patternNames(el, out)
  else if (pattern.type === 'RestElement') patternNames(pattern.argument, out)
  else if (pattern.type === 'AssignmentPattern') patternNames(pattern.left, out)
  return out
}

function declareFrom(node, scope) {
  switch (node?.type) {
    case 'ImportDeclaration':
      for (const s of node.specifiers ?? []) scope.add(s.local.name)
      break
    case 'FunctionDeclaration':
      if (node.id) scope.add(node.id.name)
      break
    case 'ClassDeclaration':
      if (node.id) scope.add(node.id.name)
      break
    case 'VariableDeclaration':
      for (const d of node.declarations ?? []) for (const n of patternNames(d.id)) scope.add(n)
      break
    case 'ExportNamedDeclaration':
    case 'ExportAllDeclaration':
      declareFrom(node.declaration, scope)
      break
    case 'ExportDefaultDeclaration':
      declareFrom(node.declaration, scope)
      break
  }
}

// Hoist declarations of a statement list into scope (function/var names are
// visible through the block; let/const visibility is approximated generously
// to avoid false positives).
function hoist(statements, scope) {
  for (const stmt of statements ?? []) declareFrom(stmt, scope)
}

function visit(node, scopes, refs) {
  if (!node || typeof node !== 'object') return
  const type = node.type
  if (typeof type !== 'string') return
  switch (type) {
    case 'Program': {
      const scope = new Set()
      hoist(node.body, scope)
      for (const stmt of node.body ?? []) visit(stmt, [scope, ...scopes], refs)
      return
    }
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression': {
      const scope = new Set(scopes[0] ? [] : [])
      const inner = new Set()
      if (node.id) inner.add(node.id.name)
      for (const p of node.params ?? []) for (const n of patternNames(p)) inner.add(n)
      if (node.body?.type === 'BlockStatement') hoist(node.body.body, inner)
      visit(node.body, [inner, ...scopes], refs)
      // Default param values are visited in the inner scope.
      for (const p of node.params ?? []) visit(p, [inner, ...scopes], refs)
      return
    }
    case 'ClassDeclaration':
    case 'ClassExpression': {
      const inner = new Set()
      if (node.id) inner.add(node.id.name)
      visit(node.superClass, [inner, ...scopes], refs)
      for (const el of node.body?.body ?? []) visit(el, [inner, ...scopes], refs)
      return
    }
    case 'BlockStatement': {
      const inner = new Set()
      hoist(node.body, inner)
      for (const stmt of node.body ?? []) visit(stmt, [inner, ...scopes], refs)
      return
    }
    case 'CatchClause': {
      const inner = new Set()
      for (const n of patternNames(node.param)) inner.add(n)
      visit(node.body, [inner, ...scopes], refs)
      return
    }
    case 'ForStatement':
    case 'ForInStatement':
    case 'ForOfStatement': {
      const inner = new Set()
      if (node.init?.type === 'VariableDeclaration') declareFrom(node.init, inner)
      if (node.left?.type === 'VariableDeclaration') declareFrom(node.left, inner)
      const next = [inner, ...scopes]
      visit(node.init, next, refs); visit(node.left, next, refs); visit(node.right, next, refs)
      visit(node.test, next, refs); visit(node.update, next, refs); visit(node.body, next, refs)
      return
    }
    case 'VariableDeclaration':
      for (const d of node.declarations ?? []) { visit(d.id, scopes, refs); visit(d.init, scopes, refs) }
      return
    case 'Identifier': {
      refs.push({ name: node.name, scopes })
      return
    }
    case 'MetaProperty':
      return
    case 'MemberExpression':
      visit(node.object, scopes, refs)
      if (node.computed) visit(node.property, scopes, refs)
      return
    case 'PropertyDefinition':
    case 'MethodDefinition':
      visit(node.value, scopes, refs)
      if (node.computed) visit(node.key, scopes, refs)
      return
    case 'ObjectPattern':
    case 'ArrayPattern':
      // Declaration patterns were hoisted; only visit default values.
      for (const child of node.properties ?? node.elements ?? []) visit(child, scopes, refs)
      return
    case 'RestElement':
      visit(node.argument, scopes, refs)
      return
    case 'AssignmentPattern':
      visit(node.right, scopes, refs)
      return
    case 'Property':
      if (node.computed) visit(node.key, scopes, refs)
      visit(node.value, scopes, refs)
      return
    case 'LabeledStatement':
      visit(node.body, scopes, refs)
      return
    case 'BreakStatement':
    case 'ContinueStatement':
      return
    case 'ImportDeclaration':
    case 'ExportNamedDeclaration':
      if (node.declaration) visit(node.declaration, scopes, refs)
      if (node.source) { /* module string, no refs */ }
      return
    case 'ExportAllDeclaration':
    case 'ExportDefaultDeclaration':
      visit(node.declaration ?? node.exported, scopes, refs)
      return
    default:
      for (const key of Object.keys(node)) {
        if (key === 'start' || key === 'end' || key === 'type' || key === 'loc' || key === 'range') continue
        const value = node[key]
        if (Array.isArray(value)) for (const item of value) visit(item, scopes, refs)
        else if (value && typeof value === 'object' && typeof value.type === 'string') visit(value, scopes, refs)
      }
  }
}

function jsFiles(dir) {
  // Only the assets/ chunks Vite emits. Files at the dist root are hand-copied
  // bundles (deep-view-rich.js) built by other scripts; they are not ours to
  // police here and use a require() shim this check cannot model.
  const assets = join(dir, 'assets')
  try {
    return readdirSync(assets).filter((name) => name.endsWith('.js')).map((name) => join(assets, name))
  } catch {
    return readdirSync(dir).filter((name) => name.endsWith('.js')).map((name) => join(dir, name))
  }
}

export function findUndefinedNames(dir) {
  const problems = []
  for (const file of jsFiles(dir)) {
  const code = readFileSync(file, 'utf8')
  let program
  try {
    program = parseSync(basename(file), code, { lang: 'js' }).program
  } catch (error) {
    problems.push(`${basename(file)}: does not parse: ${error.message}`); continue
  }
  const refs = []
  visit(program, [], refs)
  // A name declared anywhere in this file but out of scope in our walk is a
  // scope-model gap, not a deleted helper. A deleted helper is declared
  // nowhere, so it still fails.
  const fileDeclared = new Set()
  ;(function collect(node) {
    if (!node || typeof node !== 'object') return
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
      if (node.id) fileDeclared.add(node.id.name)
    }
    if (node.type === 'VariableDeclaration') for (const d of node.declarations ?? []) for (const n of patternNames(d.id)) fileDeclared.add(n)
    if (node.type === 'ImportDeclaration') for (const sp of node.specifiers ?? []) fileDeclared.add(sp.local.name)
    if (node.type === 'CatchClause') for (const n of patternNames(node.param)) fileDeclared.add(n)
    for (const key of Object.keys(node)) {
      const v = node[key]
      if (Array.isArray(v)) v.forEach(collect)
      else if (v && typeof v === 'object' && typeof v.type === 'string') collect(v)
    }
  })(program)
  for (const ref of refs) {
    if (GLOBALS.has(ref.name)) continue
    if (ref.scopes.some((scope) => scope.has(ref.name))) continue
    if (fileDeclared.has(ref.name)) continue
    problems.push(`${basename(file)}: uses undefined name "${ref.name}"`)
  }
}

  return [...new Set(problems)]
}

if (import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const problems = findUndefinedNames(root)
  if (problems.length > 0) {
    console.error('check-bundle-free-ids: built bundle has undefined names:')
    for (const line of problems.slice(0, 80)) console.error(`  ${line}`)
    process.exit(1)
  }
  console.log('check-bundle-free-ids: ok')
}
