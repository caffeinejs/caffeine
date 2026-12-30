# @caffeinejs/brewer

An HTTP client typed end to end with a CaffeineJS application. It calls the server over the network, or a running
application in process, such as one a test starts.

```sh
npm install -E @caffeinejs/brewer
```

Install every `@caffeinejs/*` package at the same exact version: [Versioning](https://github.com/caffeinejs/caffeine/blob/main/docs/versioning.md).

## Call an application

```ts
import { brewer } from '@caffeinejs/brewer'

import type { App } from './server.js' // export type App = typeof app

const client = brewer<App>('https://api.example.com')

const res = await client.pets({ id: 1 }).get()
if (res.ok) {
  const pet = await res.json()
}
```

- A failing status resolves. When the route declares a response schema per status, check `res.status` to type `json()`.
- `query`, `headers` and `body` go in the verb's argument: `client.pets.get({ query: { tag: ['calm', 'small'] } })`.
- A path parameter that would leave `.` or `..` in the path rejects with `ErrBrewPathValue`.

### In process

`brewer(app)` calls the application itself, without a socket, and takes its routes from `app`. Call `app.bootstrap()` or
`app.run()` first: until then every call rejects with `ErrApplicationNotReady`. A redirect is not followed: it comes back as
the application wrote it.

### Routes that need `$request`

```ts
await client.$request('GET', '/near/:lat-:lng', { params: { lat: 38.7, lng: -9.1 } })
```

Address a route by its method and path when:

- a segment is named like a verb (`get`, `post`, …) or `then`, or, at the root, like `$request` or a helper such as `$file`;
- a segment holds a second parameter, or text beside its parameter;
- the path ends in `/`, or a parameter's constraint holds a `/`;
- its method is none of `get`, `post`, `put`, `patch`, `delete`, `head`, `options` and `query`;
- the path is chosen at run time.

## Send a body

| Pass                                       | It goes as                                             |
| ------------------------------------------ | ------------------------------------------------------ |
| an object                                  | JSON                                                   |
| `client.$formData({ ... })`                | a multipart form, its fields checked against the route |
| a `FormData`                               | a multipart form, its fields not checked               |
| a `URLSearchParams`                        | a classic form                                         |
| a string, a `Blob`, bytes or a stream      | as it is                                               |
| a function that returns a `ReadableStream` | the stream, opened when the request is sent            |

- A body the route declares as a file, or as an object that holds one, takes a form only.
- A stream or a function is for a route that declares no body schema.
- The function is called again for each follow-up of an authenticator: return a new stream every time. A stream passed as it
  is can be sent only once.
- A `content-type` you set never replaces the one of a form. One in the client's `headers` does not replace the type of a
  `Blob` that has one: name it on the call.
- Not every browser can send a stream.

## Files

```ts
const res = await client.reports({ id }).get()
const file = await client.$file(res)
```

`$file` holds the whole file in memory. For a large one, name it with `$filename(res)`, which reads only the headers, and
stream `res.body`:

```ts
const total = Number(res.headers.get('content-length'))
const counted = res.body!.pipeThrough(client.$progress(loaded => bar.update(loaded / total)))
```

- `$filename` never returns a path: it keeps the last segment, turns the characters Windows refuses into `_`, and drops the
  ones that hide how a name reads.
- `Content-Length` counts the bytes on the wire, so it is no total for a compressed response.
- To count an upload, send `file.stream().pipeThrough(client.$progress(...))`, whose total is `file.size`.

## Server-sent events

```ts
const res = await client.orders.watch.get()

for await (const event of client.$events(res)) {
  if (event.event === 'order') {
    const order = event.json() // Order
  }
}
```

- `event.data` is the text sent, and `event.json()` parses it.
- Check `res.ok` first: a response that is not an event stream rejects with `ErrBrewNotEventStream`.
- An event the server sends without `data` is skipped.
- Leaving the loop closes the stream. Aborting the call's signal closes it too, and makes the loop throw.
- The client does not reconnect: send the last `id` you read as `last-event-id` in a new call.
- The types come from what the handler returns. When the route declares a 200 or 201 body schema, or its handler is
  annotated `: Responder`, name them: `client.$events<ChatEvent>(res)`.

## Interceptors

```ts
const client = brewer<App>('https://api.example.com', {
  interceptors: [
    async (request, next) => {
      const res = await next(request.clone())
      if (res.status !== 503) {
        return res
      }
      await res.body?.cancel()
      return next(request)
    },
  ],
})
```

- Set a header on `request` itself. `new Request(request, { headers })` replaces every header it had.
- Cancel the body of a response you do not return, or it holds its connection.
- The call rejects as soon as its signal aborts. Stop what the interceptor waits on with `request.signal`.
- Outside a browser, interceptors and an authenticator need a base URL with an origin, not a path alone.

## Answer a 401

```ts
let token = await signIn()
let refreshing: Promise<void> | undefined

const client = brewer<App>('https://api.example.com', {
  headers: () => ({ authorization: `Bearer ${token}` }),
  authenticator: async (request, _response, attempt) => {
    if (attempt > 1) {
      return null
    }
    if (request.headers.get('authorization') === `Bearer ${token}`) {
      refreshing ??= refresh()
        .then(fresh => {
          token = fresh
        })
        .finally(() => {
          refreshing = undefined
        })
      await refreshing
    }
    request.headers.set('authorization', `Bearer ${token}`)
    return request
  },
})
```

- Return `null` once the server refuses the credentials you hold, and the call resolves with the 401. After `maxFollowUps`
  follow-ups, 3 by default, the next 401 rejects with `ErrBrewTooManyFollowUps`.
- Calls refused at the same time each ask the authenticator: share one refresh, as above.
- Never refresh through the client the authenticator serves: a 401 there would wait on itself.
- Keep the credential in the client's `headers`. `request` comes without what the interceptors set, and they run again on
  the follow-up, over the headers you set.
- Carry the credential in `Authorization`. On a redirect to another origin `fetch` drops that header, and forwards a
  header of your own, such as an API key: send those calls with `redirect: 'error'`.
- A 401 from another origin, reached by a redirect, goes to the caller. A follow-up to another origin, or for a call whose
  body was a stream passed as it is, rejects with `ErrBrewFollowUpNotSent`.

## License

[MIT](LICENSE)
