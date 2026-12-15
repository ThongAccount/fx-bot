// Build the vendored DS-Bot window into web/dist.
import { build } from 'vite'
import { fileURLToPath } from 'node:url'

const configFile = fileURLToPath(new URL('../web/vite.config.mjs', import.meta.url))

try {
  await build({ configFile, logLevel: 'warn' })
  // A deleted helper with a live call builds fine and dies at run time
  // ("useLandOnMainBot is not defined" killed the window on 871de99).
  // Fail the build instead: every chunk must only use defined names.
  const { findUndefinedNames } = await import('./check-bundle-free-ids.mjs')
  const distDir = fileURLToPath(new URL('../web/dist', import.meta.url))
  const problems = findUndefinedNames(distDir)
  if (problems.length > 0) {
    console.error('build:web failed: built bundle has undefined names:')
    for (const line of problems.slice(0, 80)) console.error(`  ${line}`)
    process.exit(1)
  }
} catch (error) {
  console.error('build:web failed')
  console.error(error?.stack ?? error)
  process.exit(1)
}
