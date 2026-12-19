// The Settings → About page must show the libfx version and the three fx-bot
// folders, from the same `settings-view` value the server serves. Before the
// fix the page showed only the fx-bot version, so these rows were missing.
import test from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { settingsView } from '../src/settings-view.js'
import { installationSection } from '../web/ds-bot/src/client/about.js'
import { SettingRow, SettingSection } from '../web/ds-bot/src/client/ui/controls.js'

const Section = SettingSection
const Row = SettingRow

test('the About installation rows show the libfx version and the real folders', () => {
  const view = settingsView({
    env: { FX_HOME: '/tmp/fx-test' },
    argv: [],
    libfxVersion: '0.0.20',
  })
  assert.equal(view.dataDir, '/tmp/fx-test')
  assert.equal(view.sessionsDir, '/tmp/fx-test/sessions')
  assert.equal(view.workspaceDir, '/tmp/fx-test/bot/workspace')
  const section = installationSection(view, { Section, Row })
  assert.ok(section, 'the section must exist once the About page grew the rows')
  const html = renderToStaticMarkup(section)
  assert.match(html, /This installation/)
  assert.match(html, /libfx/)
  assert.match(html, /0\.0\.20/)
  assert.match(html, /Data folder/)
  assert.match(html, /\/tmp\/fx-test/)
  assert.match(html, /Sessions folder/)
  assert.match(html, /\/tmp\/fx-test\/sessions/)
  assert.match(html, /Workspace folder/)
  assert.match(html, /\/tmp\/fx-test\/bot\/workspace/)
})

test('the About installation section stays out when there is no view', () => {
  assert.equal(installationSection(null, { Section, Row }), null)
  assert.equal(installationSection({}, { Section, Row }), null)
})