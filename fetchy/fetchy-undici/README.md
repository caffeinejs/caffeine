# @caffeinejs/fetchy-undici

A transport for `@caffeinejs/fetchy` that sends requests with undici.

```sh
npm install -E @caffeinejs/fetchy-undici
```

Install every `@caffeinejs/*` package at the same exact version: [Versioning](https://github.com/caffeinejs/caffeine/blob/main/docs/versioning.md).

## Use

```ts
import { newClient } from '@caffeinejs/fetchy'
import { PoolOptionsBuilder, UndiciTransportFactory } from '@caffeinejs/fetchy-undici'

const options = new PoolOptionsBuilder().connections(20).build()
const client = newClient().baseURL('https://api.test').transportFactory(new UndiciTransportFactory(options)).build()
```

`UndiciTransportFactory` follows up to 20 redirects, to any origin, and `client.close()` closes its connections. A redirect
to another origin drops `authorization`, `cookie` and `proxy-authorization`, and keeps any other header, such as
`x-api-key`. The redirect past the limit, and a 307 or a 308 to a request whose body is a stream, fail the call with
`ErrFetchyHTTP`.

To send through a dispatcher of your own, return `new UndiciTransport(dispatcher)` from a `TransportFactory`, and close
the dispatcher yourself. A `Pool` or a `Client` sends every request to its own origin.

The response of this transport is not an `instanceof Response`: do not test for one in an interceptor or on what a
`@RawResponse()` operation returns.

## License

[MIT](LICENSE)
