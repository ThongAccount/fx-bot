import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isName } from './names.js'

/**
 * The team lives in the repo:
 *   bots/<name>.md  one file of instructions per bot
 *   groups.json     the groups
 * No secrets here: model, base URL and key come from env.
 */
export async function loadTeam(root = process.cwd()) {
  const raw = JSON.parse(await readFile(join(root, 'groups.json'), 'utf8'))
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('groups.json must be a non-empty array of group names')
  }
  const groups = []
  for (const name of raw) {
    if (!isName(name)) throw new Error(`groups.json: bad group name ${JSON.stringify(name)}`)
    if (!groups.includes(name)) groups.push(name)
  }

  const folder = join(root, 'bots')
  const files = (await readdir(folder)).filter((file) => file.endsWith('.md')).sort()
  if (files.length === 0) throw new Error(`no bot instructions in ${folder}`)

  const bots = {}
  for (const file of files) {
    const name = file.slice(0, -'.md'.length)
    if (!isName(name)) throw new Error(`bots/${file}: bad bot name`)
    const instructions = (await readFile(join(folder, file), 'utf8')).trim()
    if (instructions === '') throw new Error(`bots/${file} is empty`)
    bots[name] = instructions
  }

  return { groups, bots }
}
