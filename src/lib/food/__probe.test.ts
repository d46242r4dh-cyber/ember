import { readFileSync, writeFileSync } from 'node:fs'
import { it } from 'vitest'
import { decodeStaples, searchStaples } from './staples'

it('probe', () => {
  const list = decodeStaples(JSON.parse(readFileSync('public/data/foods.json', 'utf8')))
  const qs = (process.env.QS ?? '').split('|')
  let out = `${list.length} foods\n`
  for (const q of qs) {
    out += `== ${q}: ` + searchStaples(list, q, Number(process.env.N ?? 6)).map((f) => `${f.name} [${f.pop}]`).join(' | ') + '\n'
  }
  writeFileSync(process.env.OUT ?? '/dev/null', out)
})
