# The example targets that run a server start it with its own command rather than `npm start` or `npx`: Ctrl+C
# reaches every process in the terminal's group, npm forwards it a second time, and a second signal is an order to
# exit at once, so the application's graceful shutdown never runs.

# $(call example_port,NAME,DEFAULT): the host port that CAFFEINE_EXAMPLES_NAME_PORT sets, or else the default with
# CAFFEINE_EXAMPLES_PORT_PREFIX before it. The compose files work out the same port. `.env.example` lists the variables.
example_port = $(or $(CAFFEINE_EXAMPLES_$(1)_PORT),$(CAFFEINE_EXAMPLES_PORT_PREFIX)$(2))

# The ports a config/application.yaml reads, which its target below resolves. `override`, since a port given on make's
# command line, an empty one included, beats a plain assignment. Exported here: make takes no `override export` in one.
export CAFFEINE_EXAMPLES_PETSTORE_PORT CAFFEINE_EXAMPLES_PETSTORE_DEVTOOLS_PORT CAFFEINE_EXAMPLES_PETSTORE_COLLECTOR_PORT
export CAFFEINE_EXAMPLES_AD_EXCHANGE_PORT CAFFEINE_EXAMPLES_AD_EXCHANGE_COLLECTOR_PORT

.PHONY: examples-readme
examples-readme: ## generate the examples README table of contents
	@node tools/generate-examples-readme.mjs

.PHONY: example\:devtools
example\:devtools:
	@npm run build
	@node_modules/.bin/tsx examples/02-devtools-basic/index.ts

.PHONY: example\:petstore
# A target-specific export, not a recipe line: make 3.81 (the macOS system make) ignores .ONESHELL, so an
# `export` written in the recipe dies with the line's own shell and never reaches npm.
example\:petstore: export DATABASE_URL ?= postgresql://petstore:petstore@localhost:$(call example_port,PETSTORE_POSTGRES,5432)/petstore?schema=public
example\:petstore: override CAFFEINE_EXAMPLES_PETSTORE_PORT := $(call example_port,PETSTORE,9999)
example\:petstore: override CAFFEINE_EXAMPLES_PETSTORE_DEVTOOLS_PORT := $(call example_port,PETSTORE_DEVTOOLS,9090)
example\:petstore: override CAFFEINE_EXAMPLES_PETSTORE_COLLECTOR_PORT := $(call example_port,PETSTORE_COLLECTOR,4318)
# config/application-telemetry.yaml: telemetry on, to the collector started below.
example\:petstore: export CAFFEINE_PROFILES ?= telemetry
# Not a prerequisite: make 3.81 keeps the backslash in a prerequisite name, so `build\:cli` there names a target
# that does not exist and the CLI is never built; `$(MAKE)` resolves the name the way the command line does.
example\:petstore: ## run the petstore example (Postgres, Prometheus, Tempo, Grafana in Docker; app on host at http://localhost:9999)
	@$(MAKE) build:cli
	@docker compose -f examples/03-petstore/docker-compose.yml up -d --wait --wait-timeout 60 \
		postgres otel-collector prometheus tempo grafana || { \
		docker compose -f examples/03-petstore/docker-compose.yml logs --tail 100 postgres otel-collector prometheus tempo grafana; \
		exit 1; \
	}
	@npm run build
	@npm run build -w @caffeinejs/example-petstore
	@npm run db:migrate -w @caffeinejs/example-petstore
	@npm run db:seed -w @caffeinejs/example-petstore
# Right before the app starts, so the build output does not push it out of sight.
	@printf '\n'
	@printf '%-16s %s\n' 'Petstore' 'http://localhost:$(call example_port,PETSTORE,9999)' 'API docs' 'http://localhost:$(call example_port,PETSTORE,9999)/docs' \
		'Devtools' 'http://127.0.0.1:$(call example_port,PETSTORE_DEVTOOLS,9090)/devtools (UI: make example:petstore-devtools)' \
		'Grafana' 'http://localhost:$(call example_port,PETSTORE_GRAFANA,3001)' 'Prometheus' 'http://localhost:$(call example_port,PETSTORE_PROMETHEUS,9092)' \
		'OTel Collector' 'http://localhost:$(call example_port,PETSTORE_COLLECTOR,4318) (OTLP over HTTP)' 'Postgres' 'localhost:$(call example_port,PETSTORE_POSTGRES,5432)'
	@printf '\n'
	@cd examples/03-petstore && ../../node_modules/.bin/tsx src/main.ts

.PHONY: example\:petstore-devtools
# The devtools the petstore serves on its own port; the UI's variables are read as the environment sets them.
example\:petstore-devtools: export CAFFEINE_DEVTOOLS_TARGET__URL ?= http://127.0.0.1:$(call example_port,PETSTORE_DEVTOOLS,9090)/devtools
example\:petstore-devtools: export CAFFEINE_DEVTOOLS_SERVER__PORT ?= $(call example_port,PETSTORE_DEVTOOLS_UI,9091)
example\:petstore-devtools: ## run the devtools UI for a running petstore example (UI at http://127.0.0.1:9091)
	@npm run build
	@npm run build:static -w @caffeinejs/devtools-ui
	@node devtools-ui/dist/main.js

.PHONY: example\:spa-dashboard
# Only when a variable moves it: an exported port wins over the SPA_SERVER__PORT of the example's own .env.
ifneq ($(CAFFEINE_EXAMPLES_SPA_DASHBOARD_PORT)$(CAFFEINE_EXAMPLES_PORT_PREFIX),)
example\:spa-dashboard: export SPA_SERVER__PORT ?= $(call example_port,SPA_DASHBOARD,9010)
endif
# Not a prerequisite: make 3.81 keeps the backslash in a prerequisite name, so `build\:cli` there names a target
# that does not exist and the CLI is never built; `$(MAKE)` resolves the name the way the command line does.
example\:spa-dashboard: ## run the SPA dashboard example (app on host at http://127.0.0.1:9010)
	@$(MAKE) build:cli
	@npm run build
	@npm run build -w @caffeinejs/example-spa-dashboard
	@cd examples/04-spa-dashboard && ../../node_modules/.bin/tsx api/main.ts

.PHONY: example\:watt
example\:watt: ## run the Watt example (entrypoint at http://127.0.0.1:3042/shop, probes at http://127.0.0.1:9090)
	@npm run build
	@npm run build -w @caffeinejs/example-watt
	@node_modules/.bin/wattpm start examples/05-watt

.PHONY: example\:ad-exchange
# config/application-telemetry.yaml: telemetry on, to the collector started below.
example\:ad-exchange: export CAFFEINE_PROFILES ?= telemetry
# The DSPs of config/application.yaml take the prefix itself.
example\:ad-exchange: override CAFFEINE_EXAMPLES_AD_EXCHANGE_PORT := $(call example_port,AD_EXCHANGE,9500)
example\:ad-exchange: override CAFFEINE_EXAMPLES_AD_EXCHANGE_COLLECTOR_PORT := $(call example_port,AD_EXCHANGE_COLLECTOR,9503)
example\:ad-exchange: ## run the ad exchange example (8 VLatte DSPs, Prometheus, Tempo, Grafana in Docker; exchange on host at http://127.0.0.1:9500)
	@docker compose -f examples/06-ad-exchange/docker-compose.yml up -d --wait --wait-timeout 60 \
		dsp-alpha dsp-bravo dsp-charlie dsp-delta dsp-echo dsp-dead dsp-slow dsp-flaky \
		otel-collector prometheus tempo grafana || { \
		docker compose -f examples/06-ad-exchange/docker-compose.yml logs --tail 100; \
		exit 1; \
	}
	@npm run build
	@printf '\n'
	@printf '%-16s %s\n' 'Ad exchange' 'http://127.0.0.1:$(call example_port,AD_EXCHANGE,9500)' 'Grafana' 'http://localhost:$(call example_port,AD_EXCHANGE_GRAFANA,9501)' \
		'Prometheus' 'http://localhost:$(call example_port,AD_EXCHANGE_PROMETHEUS,9502)' 'OTel Collector' 'http://localhost:$(call example_port,AD_EXCHANGE_COLLECTOR,9503) (OTLP over HTTP)' \
		'Load test' 'make example:ad-exchange-load' 'Traffic' 'make example:ad-exchange-traffic'
	@printf '\n'
	@cd examples/06-ad-exchange && ../../node_modules/.bin/tsx src/main.ts

.PHONY: example\:ad-exchange-load
example\:ad-exchange-load: export LOAD_URL ?= http://127.0.0.1:$(call example_port,AD_EXCHANGE,9500)
example\:ad-exchange-load: ## load test a running ad exchange example (fails when p99 or the fill rate miss their budget)
	@node_modules/.bin/tsx examples/06-ad-exchange/load/load.ts

.PHONY: example\:ad-exchange-traffic
example\:ad-exchange-traffic: export LOAD_URL ?= http://127.0.0.1:$(call example_port,AD_EXCHANGE,9500)
example\:ad-exchange-traffic: ## send a running ad exchange example steady traffic with bursts, until Ctrl+C
	@node_modules/.bin/tsx examples/06-ad-exchange/load/traffic.ts

.PHONY: example\:blog
# Not a prerequisite: make 3.81 keeps the backslash in a prerequisite name, so `build\:cli` there names a target
# that does not exist and the CLI is never built; `$(MAKE)` resolves the name the way the command line does.
example\:blog: ## run the blog example in dev mode (rebuilds and reloads on every change; http://127.0.0.1:9020)
	@$(MAKE) build:cli
	@npm run build
# nodemon runs here, not through `npm run dev`, so it lacks npm's PATH: its command runs `tsx` from node_modules/.bin.
	@cd examples/07-blog && PATH="$(CURDIR)/node_modules/.bin:$$PATH" nodemon

.PHONY: example\:react-ssr
example\:react-ssr: ## run the React SSR example in dev mode (live editing; http://127.0.0.1:9030)
	@npm run build
	@cd examples/08-react-ssr && ../../node_modules/.bin/tsx watch src/main.ts

.PHONY: example\:distlock
example\:distlock: export REDIS_URL ?= redis://localhost:$(or $(CAFFEINE_E2E_REDIS_PORT),$(CAFFEINE_E2E_PORT_PREFIX)6379)
example\:distlock: ## run the distlock example (Redis in Docker): two replicas share one lock
	@docker compose -f test/services/redis/docker-compose.yml up -d --wait redis
	@npm run build
	@cd examples/09-distlock && ../../node_modules/.bin/tsx index.ts

.PHONY: example\:schedule
example\:schedule: export REDIS_URL ?= redis://localhost:$(or $(CAFFEINE_E2E_REDIS_PORT),$(CAFFEINE_E2E_PORT_PREFIX)6379)
example\:schedule: ## run the schedule example (Redis in Docker): two replicas share their scheduled jobs
	@docker compose -f test/services/redis/docker-compose.yml up -d --wait redis
	@npm run build
	@cd examples/10-schedule && ../../node_modules/.bin/tsx index.ts

help::
	@printf "\033[36m%-20s\033[0m %s\n" "example:petstore" "run the petstore example (Postgres, Prometheus, Tempo, Grafana in Docker; app on host at http://localhost:9999)"
	@printf "\033[36m%-20s\033[0m %s\n" "example:petstore-devtools" "run the devtools UI for a running petstore example (UI at http://127.0.0.1:9091)"
	@printf "\033[36m%-20s\033[0m %s\n" "example:spa-dashboard" "run the SPA dashboard example (app on host at http://127.0.0.1:9010)"
	@printf "\033[36m%-20s\033[0m %s\n" "example:watt" "run the Watt example (entrypoint at http://127.0.0.1:3042/shop, probes at http://127.0.0.1:9090)"
	@printf "\033[36m%-20s\033[0m %s\n" "example:ad-exchange" "run the ad exchange example (8 VLatte DSPs, Prometheus, Tempo, Grafana in Docker; exchange on host at http://127.0.0.1:9500)"
	@printf "\033[36m%-20s\033[0m %s\n" "example:ad-exchange-load" "load test a running ad exchange example (fails when p99 or the fill rate miss their budget)"
	@printf "\033[36m%-20s\033[0m %s\n" "example:ad-exchange-traffic" "send a running ad exchange example steady traffic with bursts, until Ctrl+C"
	@printf "\033[36m%-20s\033[0m %s\n" "example:blog" "run the blog example in dev mode (rebuilds and reloads on every change; http://127.0.0.1:9020)"
	@printf "\033[36m%-20s\033[0m %s\n" "example:react-ssr" "run the React SSR example in dev mode (live editing; http://127.0.0.1:9030)"
	@printf "\033[36m%-20s\033[0m %s\n" "example:distlock" "run the distlock example (Redis in Docker): two replicas share one lock"
	@printf "\033[36m%-20s\033[0m %s\n" "example:schedule" "run the schedule example (Redis in Docker): two replicas share their scheduled jobs"
