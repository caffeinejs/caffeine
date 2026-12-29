import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

// The host ports of an example are worked out twice: by make, for the application, and by Compose, for its services.
// Nothing starts here: make gets another recipe for the target, and Compose only prints its configuration. Without
// Compose, its tests are skipped, as the default suite needs no Docker.

const root = fileURLToPath(new URL('..', import.meta.url))
const compose = spawnSync('docker', ['compose', 'version']).status === 0

type Variables = Record<string, string>

// The end-to-end services have variables of their own, which move no example.
const NOTHING_SET: Variables = {
  CAFFEINE_E2E_PROJECT: 'other',
  CAFFEINE_E2E_PORT_PREFIX: '3',
  CAFFEINE_E2E_POSTGRES_PORT: '7777',
}

const NAMED_AND_MOVED: Variables = { CAFFEINE_EXAMPLES_PROJECT: 'two', CAFFEINE_EXAMPLES_PORT_PREFIX: '1' }

// Every port `.env.example` lists, set to its default there with a 2 before it, in a clone whose prefix is 1.
const EVERY_PORT_SET: Variables = {
  CAFFEINE_EXAMPLES_PORT_PREFIX: '1',
  ...Object.fromEntries(
    [...readFileSync(join(root, '.env.example'), 'utf8').matchAll(/^# (CAFFEINE_EXAMPLES_\w+_PORT)=(\d+)$/gm)].map(
      ([, name, port]) => [name, `2${port}`],
    ),
  ),
}

// Not this process's environment: `make test` exports the `.env` of the clone it runs in.
const environment = (variables: Variables) => ({ PATH: process.env.PATH, HOME: process.env.HOME, ...variables })

/** The value each variable has for the commands of a make target, run with `args`. Unset, one is empty. */
function passed(target: string, names: string[], variables: Variables, args: string[] = []): string[] {
  const recipe = `${target.replace(':', '\\:')}:\n${names.map(name => `\t@echo "$$${name}"\n`).join('')}`
  const output = execFileSync('make', ['-f', 'examples/Makefile', '-f', '-', target, ...args], {
    cwd: root,
    env: environment(variables),
    input: recipe,
    stdio: 'pipe',
    encoding: 'utf8',
  })
  return output.split('\n').slice(0, -1)
}

/** The ports in the addresses a make target prints before it starts its application. */
function printed(target: string, variables: Variables): string[] {
  const output = execFileSync('make', ['-n', '-f', 'examples/Makefile', target], {
    cwd: root,
    env: environment(variables),
    stdio: 'pipe',
    encoding: 'utf8',
  })
  return [...output.matchAll(/(?:localhost|127\.0\.0\.1):(\d+)/g)].map(([, port]) => port)
}

/** The project name of an example, and the host ports each of its services publishes. */
function published(example: string, variables: Variables): { name: string; ports: Record<string, string[]> } {
  const file = join(root, 'examples', example, 'docker-compose.yml')
  // An empty file: without one, Compose reads the `.env` beside the compose file.
  const output = execFileSync(
    'docker',
    ['compose', '--env-file', '/dev/null', '-f', file, 'config', '--format', 'json'],
    { env: environment(variables), stdio: 'pipe', encoding: 'utf8' },
  )
  const config = JSON.parse(output) as { name: string; services: Record<string, { ports?: { published: string }[] }> }
  const ports: Record<string, string[]> = {}
  for (const [name, service] of Object.entries(config.services)) {
    if (service.ports) {
      ports[name] = service.ports.map(port => port.published)
    }
  }
  return { name: config.name, ports }
}

describe('what make passes to an example', () => {
  it.each([
    { clone: 'nothing is set', variables: NOTHING_SET, prefix: '' },
    { clone: 'a prefix is set', variables: NAMED_AND_MOVED, prefix: '1' },
    { clone: 'every port is set, which ignores the prefix', variables: EVERY_PORT_SET, prefix: '2' },
  ])('names the ports its services publish when $clone', ({ variables, prefix }) => {
    expect(
      passed(
        'example:petstore',
        [
          'CAFFEINE_EXAMPLES_PETSTORE_PORT',
          'CAFFEINE_EXAMPLES_PETSTORE_DEVTOOLS_PORT',
          'CAFFEINE_EXAMPLES_PETSTORE_COLLECTOR_PORT',
          'DATABASE_URL',
        ],
        variables,
      ),
    ).toEqual([
      `${prefix}9999`,
      `${prefix}9090`,
      `${prefix}4318`,
      `postgresql://petstore:petstore@localhost:${prefix}5432/petstore?schema=public`,
    ])
    expect(
      passed(
        'example:petstore-devtools',
        ['CAFFEINE_DEVTOOLS_TARGET__URL', 'CAFFEINE_DEVTOOLS_SERVER__PORT'],
        variables,
      ),
    ).toEqual([`http://127.0.0.1:${prefix}9090/devtools`, `${prefix}9091`])
    expect(
      passed(
        'example:ad-exchange',
        ['CAFFEINE_EXAMPLES_AD_EXCHANGE_PORT', 'CAFFEINE_EXAMPLES_AD_EXCHANGE_COLLECTOR_PORT'],
        variables,
      ),
    ).toEqual([`${prefix}9500`, `${prefix}9503`])
    for (const target of ['example:ad-exchange-load', 'example:ad-exchange-traffic']) {
      expect(passed(target, ['LOAD_URL'], variables)).toEqual([`http://127.0.0.1:${prefix}9500`])
    }
  })

  // A variable given to make on its command line beats what a makefile assigns, an empty one included.
  it('takes a port emptied on the command line for one that is not set', () => {
    const emptied = (target: string, names: string[]) =>
      passed(
        target,
        names,
        EVERY_PORT_SET,
        names.map(name => `${name}=`),
      )

    expect(
      emptied('example:petstore', [
        'CAFFEINE_EXAMPLES_PETSTORE_PORT',
        'CAFFEINE_EXAMPLES_PETSTORE_DEVTOOLS_PORT',
        'CAFFEINE_EXAMPLES_PETSTORE_COLLECTOR_PORT',
      ]),
    ).toEqual(['19999', '19090', '14318'])
    expect(
      emptied('example:ad-exchange', [
        'CAFFEINE_EXAMPLES_AD_EXCHANGE_PORT',
        'CAFFEINE_EXAMPLES_AD_EXCHANGE_COLLECTOR_PORT',
      ]),
    ).toEqual(['19500', '19503'])
  })

  it.each([
    { clone: 'a prefix is set', variables: NAMED_AND_MOVED, prefix: '1' },
    { clone: 'every port is set', variables: EVERY_PORT_SET, prefix: '2' },
  ])('is what it prints when $clone', ({ variables, prefix }) => {
    // The petstore, its documentation, the devtools, Grafana, Prometheus, the collector and PostgreSQL.
    expect(printed('example:petstore', variables)).toEqual(
      ['9999', '9999', '9090', '3001', '9092', '4318', '5432'].map(port => `${prefix}${port}`),
    )
    // The exchange, Grafana, Prometheus and the collector.
    expect(printed('example:ad-exchange', variables)).toEqual(
      ['9500', '9501', '9502', '9503'].map(port => `${prefix}${port}`),
    )
  })

  it('leaves the dashboard the port of its own .env until a variable moves it', () => {
    const port = (variables: Variables) => passed('example:spa-dashboard', ['SPA_SERVER__PORT'], variables)

    expect(port(NOTHING_SET)).toEqual([''])
    expect(port(NAMED_AND_MOVED)).toEqual(['19010'])
    expect(port({ CAFFEINE_EXAMPLES_SPA_DASHBOARD_PORT: '7777' })).toEqual(['7777'])
  })

  it.each([
    { target: 'example:petstore', name: 'DATABASE_URL' },
    { target: 'example:petstore-devtools', name: 'CAFFEINE_DEVTOOLS_TARGET__URL' },
    { target: 'example:petstore-devtools', name: 'CAFFEINE_DEVTOOLS_SERVER__PORT' },
    { target: 'example:spa-dashboard', name: 'SPA_SERVER__PORT' },
    { target: 'example:ad-exchange-load', name: 'LOAD_URL' },
    { target: 'example:ad-exchange-traffic', name: 'LOAD_URL' },
  ])('gives way to the $name already set for $target', ({ target, name }) => {
    expect(passed(target, [name], { ...NAMED_AND_MOVED, [name]: 'mine' })).toEqual(['mine'])
  })
})

describe.skipIf(!compose)('the services of an example', { timeout: 30_000 }, () => {
  // The bidders have no variable each: the prefix alone moves them.
  it.each([
    { clone: 'nothing is set', variables: NOTHING_SET, name: '', prefix: '', bidders: '' },
    { clone: 'a name and a prefix are set', variables: NAMED_AND_MOVED, name: 'two-', prefix: '1', bidders: '1' },
    { clone: 'every port is set', variables: EVERY_PORT_SET, name: '', prefix: '2', bidders: '1' },
  ])('have the name and the ports of their clone when $clone', ({ variables, name, prefix, bidders }) => {
    expect(published('03-petstore', variables)).toEqual({
      name: `${name}03-petstore`,
      ports: {
        grafana: [`${prefix}3001`],
        'otel-collector': [`${prefix}4318`],
        petstore: [`${prefix}3000`],
        postgres: [`${prefix}5432`],
        prometheus: [`${prefix}9092`],
      },
    })
    expect(published('04-spa-dashboard', variables)).toEqual({
      name: `${name}04-spa-dashboard`,
      ports: { 'spa-dashboard': [`${prefix}9010`] },
    })
    expect(published('06-ad-exchange', variables)).toEqual({
      name: `${name}06-ad-exchange`,
      ports: {
        'dsp-alpha': [`${bidders}8101`, `${bidders}8201`],
        'dsp-bravo': [`${bidders}8102`, `${bidders}8202`],
        'dsp-charlie': [`${bidders}8103`, `${bidders}8203`],
        'dsp-delta': [`${bidders}8104`, `${bidders}8204`],
        'dsp-echo': [`${bidders}8105`, `${bidders}8205`],
        'dsp-dead': [`${bidders}8106`, `${bidders}8206`],
        'dsp-slow': [`${bidders}8107`, `${bidders}8207`],
        'dsp-flaky': [`${bidders}8108`, `${bidders}8208`],
        exchange: [`${prefix}9500`],
        grafana: [`${prefix}9501`],
        'otel-collector': [`${prefix}9503`],
        prometheus: [`${prefix}9502`],
      },
    })
  })
})
