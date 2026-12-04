#!/usr/bin/env node

// Runs SonarQube on the working tree against a local server (tools/sonar/docker-compose.yml) and prints only the
// issues, hotspots and quality gate, one line each. Started by `make sonar`; CI analyses on SonarCloud instead.

import { spawn, spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const composeFile = 'tools/sonar/docker-compose.yml'
const compose = ['compose', '-f', join(root, composeFile)]
const host = 'http://127.0.0.1:9100'
const logFile = '.scannerwork/make-sonar.log'
const lcovFile = 'coverage/lcov.info'
const admin = 'Basic ' + btoa('admin:admin')

const SEVERITIES = ['BLOCKER', 'HIGH', 'MEDIUM', 'LOW', 'INFO']
const PROBABILITIES = ['HIGH', 'MEDIUM', 'LOW']
// SonarCloud analyses these languages with this profile; the local default ("Sonar way core") has far fewer rules.
const PROFILE = 'Sonar way comprehensive'
const PROFILE_LANGUAGES = ['css', 'docker', 'js', 'ts', 'yaml']
const PAGE_SIZE = 500
const MAX_ITEMS = 10_000
const POLL = 2_000
const TASK_LIMIT = 10 * 60_000

const baseKey = readFileSync(join(root, 'sonar-project.properties'), 'utf8')
  .match(/^sonar\.projectKey=(.+)$/m)[1]
  .trim()
// One server serves every worktree; a key per worktree keeps their analyses apart.
const projectKey = `${baseKey}-${basename(root)}`

async function api(method, path, params = {}) {
  const query = new URLSearchParams(params)
  const url = method === 'GET' && query.size > 0 ? `${host}${path}?${query}` : `${host}${path}`
  let res
  try {
    res = await fetch(url, {
      method,
      headers: { authorization: admin },
      body: method === 'POST' ? query : undefined,
      signal: AbortSignal.timeout(30_000),
    })
  } catch (error) {
    throw new Error(`Cannot call ${method} ${path}: ${error.cause?.message ?? error.message}`)
  }
  const text = await res.text()
  if (!res.ok) {
    throw new Error(`Cannot call ${method} ${path}: ${res.status} ${text.slice(0, 200)}`)
  }
  return text === '' ? null : JSON.parse(text)
}

function run(cmd, args, what) {
  const res = spawnSync(cmd, args, { cwd: root, encoding: 'utf8' })
  if (res.error || res.status !== 0) {
    const detail = (res.stderr ?? '')
      .trim()
      .split('\n')
      .filter(Boolean)
      .slice(-5)
      .map(line => `\n  ${line}`)
    throw new Error(`Cannot ${what}: ${cmd} exited with ${res.status ?? res.error.code}${detail.join('')}`)
  }
  return res.stdout
}

function startServer() {
  run(
    'docker',
    [...compose, 'up', '-d', '--wait', '--wait-timeout', '300', 'sonarqube'],
    `start SonarQube (its log: docker compose -f ${composeFile} logs sonarqube)`,
  )
}

async function ensureProject() {
  const { components } = await api('GET', '/api/projects/search', { projects: projectKey })
  if (components.length === 0) {
    await api('POST', '/api/projects/create', { project: projectKey, name: projectKey })
  }
  await Promise.all(
    PROFILE_LANGUAGES.map(language =>
      api('POST', '/api/qualityprofiles/add_project', { language, qualityProfile: PROFILE, project: projectKey }),
    ),
  )
}

// Runs the scanner without blocking the event loop, so the HTTP client drops the connections the server closes
// meanwhile, and returns the id of the background task that processes the report.
async function scan(token) {
  const logPath = join(root, logFile)
  mkdirSync(dirname(logPath), { recursive: true })
  const fd = openSync(logPath, 'w')
  let status
  try {
    status = await new Promise((resolve, reject) => {
      // No blame: the report scopes issues with git diff, and blame stalls the emulated scanner on an arm64 host.
      // The JS/TS analyzer runs out of its default Node heap (about 2 GB) on the whole working tree.
      const args = [
        ...compose,
        'run',
        '--rm',
        'scanner',
        `-Dsonar.projectKey=${projectKey}`,
        '-Dsonar.scm.disabled=true',
        '-Dsonar.javascript.node.maxspace=4096',
      ]
      const child = spawn('docker', args, {
        cwd: root,
        env: { ...process.env, SONAR_TOKEN: token },
        stdio: ['ignore', fd, fd],
      })
      child.on('error', reject)
      child.on('close', resolve)
    })
  } catch (error) {
    throw new Error(`Cannot scan: ${error.message}`)
  } finally {
    closeSync(fd)
  }
  const log = readFileSync(logPath, 'utf8')
  if (status !== 0) {
    const errors = log
      .split('\n')
      .filter(line => line.includes('ERROR'))
      .slice(0, 20)
      .map(line => `\n  ${line.trim()}`)
    throw new Error(`Cannot scan: scanner exited with ${status}, full log in ${logFile}${errors.join('')}`)
  }
  const id = log.match(/api\/ce\/task\?id=([\w-]+)/)?.[1]
  if (!id) {
    throw new Error(`Cannot scan: no background task id in ${logFile}`)
  }
  return id
}

async function waitForTask(id) {
  const deadline = Date.now() + TASK_LIMIT
  let status = 'PENDING'
  while (Date.now() < deadline) {
    const { task } = await api('GET', '/api/ce/task', { id })
    status = task.status
    if (status === 'SUCCESS') {
      return
    }
    if (status === 'FAILED' || status === 'CANCELED') {
      throw new Error(`Cannot analyse: background task ${id} is ${status}: ${task.errorMessage ?? 'no message'}`)
    }
    await sleep(POLL)
  }
  throw new Error(`Cannot analyse: background task ${id} still ${status} after 10 minutes`)
}

function changedFiles() {
  const what = 'list files changed against origin/main (run git fetch origin main, or set SONAR_SCOPE=all)'
  const diff = run('git', ['diff', '--name-only', '--merge-base', 'origin/main'], what)
  const untracked = run('git', ['ls-files', '--others', '--exclude-standard'], what)
  return new Set(`${diff}\n${untracked}`.split('\n').filter(Boolean))
}

async function fetchAll(path, params, key) {
  const items = []
  for (let p = 1; ; p++) {
    const res = await api('GET', path, { ...params, ps: PAGE_SIZE, p })
    items.push(...res[key])
    if (p * PAGE_SIZE >= res.paging.total || items.length >= MAX_ITEMS) {
      return { items, total: res.paging.total }
    }
  }
}

function location(item) {
  const path = item.component.slice(projectKey.length + 1)
  return { path, line: item.line ?? 0, where: item.line ? `${path}:${item.line}` : path }
}

// One block of the report: a summary line, then one line per item in scope, highest rank first.
function section(label, { items, total }, toRow, inScope, counts) {
  const rows = items
    .map(item => {
      const loc = location(item)
      return { ...loc, ...toRow(item, loc.where) }
    })
    .filter(row => inScope(row.path))
    .sort((a, b) => a.rank - b.rank || a.path.localeCompare(b.path) || a.line - b.line)
  const tally = counts ? counts(rows) : ''
  const lines = [`${label}: ${rows.length} shown${tally}, ${items.length - rows.length} outside the scope`]
  if (total > items.length) {
    lines.push(`${label}: only the first ${items.length} of ${total} were read`)
  }
  return [...lines, ...rows.map(row => row.text)]
}

function issueRow(issue, where) {
  const impact = SEVERITIES.map(s => issue.impacts?.find(i => i.severity === s)).find(Boolean)
  const severity = impact?.severity ?? 'INFO'
  const quality = impact?.softwareQuality ?? 'UNKNOWN'
  return {
    severity,
    rank: SEVERITIES.indexOf(severity),
    text: `${severity} ${quality} ${where} ${issue.rule} ${issue.message}`,
  }
}

function hotspotRow(hotspot, where) {
  const probability = hotspot.vulnerabilityProbability
  return {
    rank: PROBABILITIES.indexOf(probability),
    text: `HOTSPOT ${probability} ${where} ${hotspot.ruleKey} ${hotspot.message}`,
  }
}

function severityCounts(rows) {
  const counts = SEVERITIES.map(s => [s, rows.filter(r => r.severity === s).length])
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${s} ${n}`)
  return counts.length > 0 ? ` (${counts.join(', ')})` : ''
}

function report({ scope, dir, coverage, gate, issues, hotspots, inScope }) {
  const pathPart = dir ? ` path=${dir}` : ''
  const coveragePart = coverage ? lcovFile : 'none (run npm run test:coverage first)'
  const lines = [
    `sonar: project=${projectKey} scope=${scope}${pathPart} coverage=${coveragePart}`,
    `quality gate: ${gate.status} (local, not the CI gate)`,
  ]
  for (const c of gate.conditions ?? []) {
    if (c.status === 'ERROR' || c.status === 'WARN') {
      lines.push(`  ${c.metricKey} ${c.actualValue} ${c.comparator} ${c.errorThreshold}`)
    }
  }
  return [
    ...lines,
    ...section('issues', issues, issueRow, inScope, severityCounts),
    ...section('hotspots', hotspots, hotspotRow, inScope),
  ]
}

async function main() {
  const scope = process.env.SONAR_SCOPE || 'changed'
  if (scope !== 'changed' && scope !== 'all') {
    throw new Error(`Cannot run sonar: SONAR_SCOPE is "${scope}", expected "changed" or "all"`)
  }
  const dir = (process.env.SONAR_PATH ?? '').replace(/^\.\//, '').replace(/\/+$/, '')
  const coverage = existsSync(join(root, lcovFile))

  startServer()
  await ensureProject()
  const name = `make-sonar-${Date.now()}`
  const { token } = await api('POST', '/api/user_tokens/generate', {
    name,
    type: 'PROJECT_ANALYSIS_TOKEN',
    projectKey,
  })
  try {
    await waitForTask(await scan(token))
    const [{ projectStatus: gate }, issues, hotspots] = await Promise.all([
      api('GET', '/api/qualitygates/project_status', { projectKey }),
      fetchAll('/api/issues/search', { components: projectKey, resolved: 'false' }, 'issues'),
      fetchAll('/api/hotspots/search', { project: projectKey, status: 'TO_REVIEW' }, 'hotspots'),
    ])
    const changed = scope === 'changed' ? changedFiles() : null
    const inScope = path =>
      (changed === null || changed.has(path)) && (dir === '' || path === dir || path.startsWith(`${dir}/`))
    console.log(report({ scope, dir, coverage, gate, issues, hotspots, inScope }).join('\n'))
  } finally {
    try {
      await api('POST', '/api/user_tokens/revoke', { name })
    } catch {
      // A token left behind only works against this local server.
    }
  }
}

try {
  await main()
} catch (error) {
  console.error(`sonar: ${error.message}`)
  process.exitCode = 1
}
