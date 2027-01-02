import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { PORTS } from '../settings.js'

/** The compose schema registry (test/services/kafka), or the one `SCHEMA_REGISTRY_URL` names. */
export const SCHEMA_REGISTRY_URL = process.env.SCHEMA_REGISTRY_URL ?? `http://localhost:${PORTS.schemaRegistry}`

export type SchemaFormat = 'avro' | 'protobuf' | 'json-schema'

const CONTENT_TYPE = 'application/vnd.schemaregistry.v1+json'

/** True when the registry answers its subject list within 2 s. */
export async function registryReachable(): Promise<boolean> {
  try {
    const response = await fetch(`${SCHEMA_REGISTRY_URL}/subjects`, { signal: AbortSignal.timeout(2000) })
    return response.ok
  } catch {
    return false
  }
}

/** Registers `schema` under `subject` and returns its id; rejects when the registry refuses it. Avro by default. */
export async function registerSchema(
  subject: string,
  schema: string,
  schemaType?: 'PROTOBUF' | 'JSON',
): Promise<number> {
  const response = await fetch(`${SCHEMA_REGISTRY_URL}/subjects/${encodeURIComponent(subject)}/versions`, {
    method: 'POST',
    headers: { 'content-type': CONTENT_TYPE },
    body: JSON.stringify(schemaType === undefined ? { schema } : { schema, schemaType }),
  })
  if (!response.ok) {
    throw new Error(`Cannot register a schema under ${subject}: HTTP ${response.status} ${await response.text()}`)
  }
  return ((await response.json()) as { id: number }).id
}

/** Deletes every subject whose name contains `run`, the ones a spec registered and the Java tools registered for it. */
export async function deleteSubjects(run: string): Promise<void> {
  const listed = await fetch(`${SCHEMA_REGISTRY_URL}/subjects`)
  const subjects = ((await listed.json()) as string[]).filter(subject => subject.includes(run))

  for (const subject of subjects) {
    // A subject is soft-deleted first; only then can it be deleted for good.
    for (const query of ['', '?permanent=true']) {
      await fetch(`${SCHEMA_REGISTRY_URL}/subjects/${encodeURIComponent(subject)}${query}`, { method: 'DELETE' })
    }
  }
}

const execFileAsync = promisify(execFile)
const COMPOSE_FILE = fileURLToPath(new URL('../../../services/kafka/docker-compose.yml', import.meta.url))
// The broker's internal listener: the registry container cannot reach the one that advertises `localhost`.
const INTERNAL_BROKER = 'kafka:9098'

// Runs a command in the container of a compose service, and returns what it wrote to stdout.
async function execIn(service: string, command: string[], signal: AbortSignal, stdin = ''): Promise<string> {
  const running = execFileAsync('docker', ['compose', '-f', COMPOSE_FILE, 'exec', '-T', service, ...command], {
    signal,
    maxBuffer: 16 * 1024 * 1024,
  })
  running.child.stdin?.end(stdin)
  return (await running).stdout
}

// Runs a Confluent console tool in the registry container, which holds them all.
function consoleTool(tool: string, args: string[], signal: AbortSignal, stdin?: string): Promise<string> {
  return execIn('schema-registry', [tool, '--bootstrap-server', INTERNAL_BROKER, ...args], signal, stdin)
}

/**
 * Writes `records` to `topic` with Confluent's `kafka-<format>-console-producer`, which registers `schema` under
 * `<topic>-value` and writes the value in the registry's wire format. The key is text, or written with `keySchema`, which
 * the tool registers under `<topic>-key`; the records carry headers all, or none. Ends the command when `signal` aborts.
 */
export async function javaProduce(
  format: SchemaFormat,
  topic: string,
  schema: string,
  records: { key: unknown; value: unknown; headers?: Record<string, string> }[],
  signal: AbortSignal,
  keySchema?: string,
): Promise<void> {
  const withHeaders = records.some(record => record.headers !== undefined)
  // The tool refuses a line with no header once it reads them: all the records have headers, or none does.
  if (withHeaders && records.some(record => record.headers === undefined)) {
    throw new Error('javaProduce: give every record headers, or none')
  }
  const lines = records.map(({ key, value, headers }) => {
    const named = Object.entries(headers ?? {})
      .map(([name, text]) => `${name}:${text}`)
      .join(',')
    const keyText = keySchema === undefined ? String(key) : JSON.stringify(key)
    return `${withHeaders ? `${named}\t` : ''}${keyText}|${JSON.stringify(value)}\n`
  })

  await consoleTool(
    `kafka-${format}-console-producer`,
    [
      '--topic',
      topic,
      '--property',
      `value.schema=${schema}`,
      '--property',
      'parse.key=true',
      '--property',
      'key.separator=|',
      '--property',
      keySchema === undefined
        ? 'key.serializer=org.apache.kafka.common.serialization.StringSerializer'
        : `key.schema=${keySchema}`,
      ...(withHeaders ? ['--property', 'parse.headers=true'] : []),
    ],
    signal,
    lines.join(''),
  )
}

/**
 * Reads the first `count` records of `topic` with Confluent's `kafka-<format>-console-consumer`, which decodes each
 * value with the schema the registry holds for its id, and returns them as parsed JSON. Ends the command when
 * `signal` aborts.
 */
export async function javaConsume(
  format: SchemaFormat,
  topic: string,
  count: number,
  signal: AbortSignal,
): Promise<unknown[]> {
  const stdout = await consoleTool(
    `kafka-${format}-console-consumer`,
    ['--topic', topic, '--from-beginning', '--max-messages', String(count)],
    signal,
  )
  return stdout
    .split('\n')
    .filter(line => line.startsWith('{'))
    .map(line => JSON.parse(line) as unknown)
}

/**
 * Runs the Java application of `test/services/kafka/documents`. It reads `count` records of `documents`, whose whole Avro
 * schema is `bytes`, and answers each on `receipts` with the same key and headers, and the SHA-256 of the value it read.
 * Rejects when it still waits for one after 60 s, which it checks between two polls; ends the command when `signal`
 * aborts.
 */
export async function archiveDocuments(
  documents: string,
  receipts: string,
  count: number,
  signal: AbortSignal,
): Promise<void> {
  await execIn('documents', ['java', 'DocumentArchive', documents, receipts, String(count)], signal)
}
