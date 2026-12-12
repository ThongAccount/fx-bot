// Build the vendored DS-Bot window into web/dist.
import { build } from 'vite'
import { fileURLToPath } from 'node:url'

const configFile = fileURLToPath(new URL('../web/vite.config.mjs', import.meta.url))

try {
  await build({ configFile, logLevel: 'warn' })
} catch (error) {
  console.error('build:web failed')
  console.error(error?.stack ?? error)
  process.exit(1)
}
