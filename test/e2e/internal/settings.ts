import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

const CLONE = resolve(import.meta.dirname, '../../..')
const DOTENV = join(CLONE, '.env')

// `make` reads it too, so one setting moves a service and the specs that reach it. The specs that restart the broker
// pass it on to `docker compose`. A variable already set stays.
if (existsSync(DOTENV)) {
  process.loadEnvFile(DOTENV)
}

function port(name: string, byDefault: number): number {
  const prefix = process.env.CAFFEINE_E2E_PORT_PREFIX ?? ''
  // `||`, since Compose and make take an empty value for an unset one.
  return Number(process.env[`CAFFEINE_E2E_${name}_PORT`] || `${prefix}${byDefault}`)
}

/** The host port of each service, from the variables and defaults its compose file has. */
export const PORTS = {
  /** Where the sign-in specs listen, one at a time. The OAuth server redirects to no other port. */
  app: port('APP', 9999),
  configserver: port('CONFIGSERVER', 8888),
  kafka: port('KAFKA', 9092),
  kafkaMTLS: port('KAFKA_MTLS', 9095),
  /** The broker's listener behind the lossy proxy, and the proxy itself, which that listener advertises. */
  kafkaProxied: port('KAFKA_PROXIED', 9096),
  kafkaProxy: port('KAFKA_PROXY', 9097),
  kafkaSecure: port('KAFKA_SECURE', 9094),
  /** The Spring application that exchanges records with the Kafka specs. */
  kafkaSpring: port('KAFKA_SPRING', 8082),
  oauthserver: port('OAUTHSERVER', 9000),
  postgres: port('POSTGRES', 5432),
  redis: port('REDIS', 6379),
  redisCluster: port('REDIS_CLUSTER', 6381),
  schemaRegistry: port('SCHEMA_REGISTRY', 8081),
  valkey: port('VALKEY', 6380),
  valkeyCluster: port('VALKEY_CLUSTER', 6382),
}
