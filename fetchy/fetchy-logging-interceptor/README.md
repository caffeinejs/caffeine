# @caffeinejs/fetchy-logging-interceptor

An interceptor for `@caffeinejs/fetchy` that logs every request and response. A Pino logger is under
`@caffeinejs/fetchy-logging-interceptor/pino`.

```sh
npm install -E @caffeinejs/fetchy-logging-interceptor
```

Install every `@caffeinejs/*` package at the same exact version: [Versioning](https://github.com/caffeinejs/caffeine/blob/main/docs/versioning.md).

## Use

```ts
import { newClient } from '@caffeinejs/fetchy'
import { Level, LoggingInterceptor } from '@caffeinejs/fetchy-logging-interceptor'

const logging = new LoggingInterceptor({
  level: Level.HEADERS,
  headersToRedact: new Set(['authorization', 'cookie', 'set-cookie']),
})
const client = newClient().baseURL('https://api.test').addInterceptor(logging).build()
```

| Level     | Logs                                                   |
| --------- | ------------------------------------------------------ |
| `NONE`    | Nothing                                                |
| `BASIC`   | The request line, the status and the time. The default |
| `HEADERS` | The same, with the headers of both                     |
| `BODY`    | The same, with the bodies that are text                |

No header is redacted unless `headersToRedact` or `redactHeader()` names it. At `BODY`, the body of a text response
is read whole before the caller gets the response. A binary body or an event stream is left out, and not read.

An error of the transport is handed to the logger with its `cause`, whose message may hold the whole URL.

## License

[MIT](LICENSE)
