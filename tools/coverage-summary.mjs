#!/usr/bin/env node

import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const summaryPath = join(root, 'coverage', 'coverage-summary.json')

function expandWorkspacePattern(pattern) {
  if (!pattern.includes('*')) {
    const dir = resolve(root, pattern)
    return existsSync(join(dir, 'package.json')) ? [dir] : []
  }

  const star = pattern.indexOf('*')
  const base = pattern.slice(0, star).replace(/\/$/, '')
  const baseDir = resolve(root, base)
  if (!existsSync(baseDir)) {
    return []
  }

  return readdirSync(baseDir, { withFileTypes: true })
    .filter(ent => ent.isDirectory())
    .map(ent => join(baseDir, ent.name))
    .filter(dir => existsSync(join(dir, 'package.json')))
}

function workspacePrefixes() {
  const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const dirs = []
  for (const pattern of rootPkg.workspaces ?? []) {
    dirs.push(...expandWorkspacePattern(pattern))
  }
  return dirs
    .map(dir => relative(root, dir).replaceAll('\\', '/'))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
}

function packageForFile(relFile, prefixes) {
  const normalized = relFile.replaceAll('\\', '/')
  return prefixes.find(prefix => normalized === prefix || normalized.startsWith(`${prefix}/`))
}

function fmtPct(covered, total) {
  if (total === 0) {
    return 'n/a'
  }
  return `${((covered / total) * 100).toFixed(1)}%`
}

// Bun's coverage of http-bun arrives as lcov: `SF:` opens a record, `LF:` and `LH:` are its lines found and hit.
function readLcov(path, prefixes, byPkg) {
  const sums = { covered: 0, total: 0 }
  let file
  let found = 0
  let hit = 0
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (line.startsWith('SF:')) {
      file = line.slice(3).trim()
    } else if (line.startsWith('LF:')) {
      found = Number(line.slice(3))
    } else if (line.startsWith('LH:')) {
      hit = Number(line.slice(3))
    } else if (line.trim() === 'end_of_record') {
      const pkg = file === undefined ? undefined : packageForFile(file, prefixes)
      if (pkg) {
        const entry = byPkg.get(pkg) ?? { covered: 0, total: 0 }
        entry.covered += hit
        entry.total += found
        byPkg.set(pkg, entry)
        sums.covered += hit
        sums.total += found
      }
      file = undefined
      found = 0
      hit = 0
    }
  }
  return sums
}

function emit(markdown) {
  process.stdout.write(markdown)
  const out = process.env.GITHUB_STEP_SUMMARY
  if (out) {
    appendFileSync(out, markdown)
  }
}

function main() {
  if (!existsSync(summaryPath)) {
    emit('Coverage summary not found; skipping table.\n')
    return
  }

  const summary = JSON.parse(readFileSync(summaryPath, 'utf8'))
  const prefixes = workspacePrefixes()
  const byPkg = new Map()

  for (const [key, stats] of Object.entries(summary)) {
    if (key === 'total' || !stats?.lines) {
      continue
    }
    const rel = relative(root, key)
    if (rel.startsWith(`..${sep}`) || rel === '..') {
      continue
    }
    const normalized = rel.replaceAll('\\', '/')
    if (normalized === 'examples' || normalized.startsWith('examples/')) {
      continue
    }
    const pkg = packageForFile(normalized, prefixes)
    if (!pkg || pkg === 'examples' || pkg.startsWith('examples/')) {
      continue
    }
    const entry = byPkg.get(pkg) ?? { covered: 0, total: 0 }
    entry.covered += stats.lines.covered ?? 0
    entry.total += stats.lines.total ?? 0
    byPkg.set(pkg, entry)
  }

  const bunPath = join(root, 'coverage', 'http-bun', 'lcov.info')
  const bun = existsSync(bunPath) ? readLcov(bunPath, prefixes, byPkg) : { covered: 0, total: 0 }

  const rows = [...byPkg.entries()].sort(([a], [b]) => a.localeCompare(b))
  const total = summary.total?.lines
  const lines = [
    '### Coverage',
    '',
    '| Package | Lines |',
    '| --- | ---: |',
    ...rows.map(([pkg, n]) => `| ${pkg} | ${fmtPct(n.covered, n.total)} |`),
  ]
  if (total || bun.total > 0) {
    lines.push(`| **total** | ${fmtPct((total?.covered ?? 0) + bun.covered, (total?.total ?? 0) + bun.total)} |`)
  }
  lines.push('')
  emit(`${lines.join('\n')}\n`)
}

main()
