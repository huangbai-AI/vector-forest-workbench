import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

test('业务页面只通过公共控件打开选择菜单、日历和确认框', async () => {
  const root = fileURLToPath(new URL('../src/', import.meta.url))
  const files = (await readdir(root, {recursive:true})).filter(name => /\.jsx?$/.test(name))
  const violations = []
  for (const file of files) {
    const source = await readFile(join(root, file), 'utf8')
    const patterns = [
      /(?<![\w$.])(?:window\.)?(?:alert|confirm|prompt)\s*\(/g,
      /\.showPicker\b|<datalist\b/g,
      /<input\b[^>]*?\btype=["'](?:date|month|time|datetime-local|week)["']/g,
    ]
    if (file !== 'components/ui/Picker.jsx') patterns.push(/<select\b/g)
    for (const pattern of patterns) {
      for (const match of source.matchAll(pattern)) {
        violations.push(file + ':' + source.slice(0, match.index).split('\n').length)
      }
    }
  }
  assert.deepEqual(violations, [])
})
