#!/usr/bin/env bash
# Starts the e2e broker with its SASL_SSL (9094) and mutual-TLS (9095) listeners. Test-only: the identity is the
# public one @caffeinejs/testing ships, and every password is a test constant.
set -euo pipefail

ready=/tmp/caffeine-secure-ready
tls=/tmp/caffeine-tls
bin=/opt/kafka/bin
rm -f "$ready"
mkdir -p "$tls"

# localhost.json holds each PEM as a JSON string with \n escapes.
pem() { printf '%b\n' "$(sed -n "s/^ *\"$1\": *\"\(.*\)\",\{0,1\}\$/\1/p" /opt/caffeine/localhost.json)"; }
{ pem key; pem certificate; } >"$tls/keystore.pem"
pem certificate >"$tls/truststore.pem"

/etc/kafka/docker/run &
broker=$!
# Stop the broker cleanly on docker stop or restart, and exit with its status.
trap 'kill -TERM "$broker" 2>/dev/null || true; wait "$broker"; exit $?' TERM INT

# Bounded by wall-clock time, inside CI's 180-second --wait-timeout, which the schema registry's start also uses.
deadline=$((SECONDS + 75))
until timeout 10 "$bin/kafka-broker-api-versions.sh" --bootstrap-server localhost:9092 >/dev/null 2>&1; do
  kill -0 "$broker" 2>/dev/null || exit 1
  if [ "$SECONDS" -ge "$deadline" ]; then echo 'kafka: broker not ready within 75s' >&2; exit 1; fi
  sleep 1
done

# One request per mechanism: Kafka refuses two credentials for one user in a single request.
for mechanism in SCRAM-SHA-256 SCRAM-SHA-512; do
  timeout 20 "$bin/kafka-configs.sh" --bootstrap-server localhost:9092 --alter --entity-type users \
    --entity-name caffeinescram --add-config "$mechanism=[password=caffeinescram-test-only]"
done
timeout 20 "$bin/kafka-acls.sh" --bootstrap-server localhost:9092 --add --allow-principal User:caffeinerestricted \
  --operation Describe --operation Read --operation Write --topic caffeine-e2e- --resource-pattern-type prefixed
timeout 20 "$bin/kafka-acls.sh" --bootstrap-server localhost:9092 --add --allow-principal User:caffeinerestricted \
  --operation Read --group caffeine-e2e- --resource-pattern-type prefixed

touch "$ready"
wait "$broker"
