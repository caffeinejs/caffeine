import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { findAiDir, scaffold } from './scaffolder.js'

let tmpDir: string

beforeAll(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'caffeine-scaffolder-test-'))
})

afterAll(async () => {
  await rm(tmpDir, { recursive: true, force: true })
})

test('writes no agent files from a pack that holds only placeholders', async () => {
  const templateDir = join(tmpDir, 'tpl-empty-pack')
  await mkdir(templateDir, { recursive: true })
  await writeFile(join(templateDir, 'package.json'), JSON.stringify({ name: 'my-app' }))

  const aiDir = join(tmpDir, 'ai-empty-pack')
  await mkdir(join(aiDir, 'templates'), { recursive: true })
  await mkdir(join(aiDir, 'skills'), { recursive: true })
  await writeFile(join(aiDir, 'templates', '.gitkeep'), '')
  await writeFile(join(aiDir, 'skills', '.gitkeep'), '')

  const outDir = join(tmpDir, 'out-empty-pack')
  await scaffold({ templateDir, outDir, projectName: 'empty-pack', aiDir })

  expect(await readdir(outDir)).toEqual(['package.json'])
})

test('finds a pack that holds only placeholders, past a nearer ai/ directory that is not one', async () => {
  await mkdir(join(tmpDir, 'repo', 'ai', 'templates'), { recursive: true })
  await writeFile(join(tmpDir, 'repo', 'ai', 'templates', '.gitkeep'), '')
  await mkdir(join(tmpDir, 'repo', 'cli', 'ai'), { recursive: true })
  await mkdir(join(tmpDir, 'repo', 'cli', 'command'), { recursive: true })

  expect(await findAiDir(join(tmpDir, 'repo', 'cli', 'command'))).toBe(join(tmpDir, 'repo', 'ai'))
})
