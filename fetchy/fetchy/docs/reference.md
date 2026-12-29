# Reference

How a client's declarations become requests, what a call rejects with, and the contracts of the parts you can replace.

```ts
import { API, Body, GET, newClient, Param, Params, POST, Query } from '@caffeinejs/fetchy'

@API('/users')
class UsersAPI {
  @GET('/{id}')
  @Params([Param('id'), Query('fields')])
  get!: (id: string, fields?: string[]) => Promise<User>

  @POST()
  @Params([Body()])
  create!: (user: NewUser) => Promise<User>
}

const client = newClient().baseURL('https://api.test/v1').build()
const users = client.create(UsersAPI)
```

## Classes and operations

1. An operation is a field, as above, or a method whose body returns `noop()`. A field works detached from its client. A
   method finds its client through `this`: detached, it throws `ErrFetchyClientNotBuilt`, as any operation does that the
   constructor of its class calls.
2. A client serves the operations of its class and of its base classes. Where both set something, the subclass wins, and
   an operation wins over its class. Headers merge by name.
3. A subclass's `@API(path)` replaces the path of its base classes for inherited operations too. `@API('')` removes it,
   and `@API()` keeps it.
4. A subclass method that overrides an operation without a verb decorator runs in its place, and reaches it through
   `super`.
5. Of two decorators that set one thing on one target, the upper one wins: list `@UseRequestBodyConverter()` above
   `@FormURLEncoded()` or `@Multipart()` to replace its converter.

## Paths

A trailing slash of the base URL is dropped, and one an operation writes is sent:

| Base URL              | `@API()`   | Operation   | Calls        |
| --------------------- | ---------- | ----------- | ------------ |
| `https://api.test/v1` | none       | `@GET()`    | `/v1`        |
| `https://api.test/v1` | `'/users'` | `@GET()`    | `/v1/users`  |
| `https://api.test/v1` | `'/users'` | `@GET('/')` | `/v1/users/` |

## Parameters

An argument that cannot be sent fails the call before anything is sent.

| Spec          | Takes                                                                                      | `undefined` and `null`         |
| ------------- | ------------------------------------------------------------------------------------------ | ------------------------------ |
| `Param(key)`  | Any value, as text                                                                         | `ErrFetchyMissingPathArgument` |
| `Query(key)`  | A value, or an array sent as one entry for each element                                    | Add no entry, also in an array |
| `Query()`     | A `Map`, a `URLSearchParams` or a `QueryString`                                            | Add nothing                    |
| `QueryName()` | A value sent as `?value`                                                                   | Add nothing                    |
| `Header(key)` | A value, added after one the declaration sets                                              | Add nothing                    |
| `Field(key)`  | A form field, as text                                                                      | Add no field                   |
| `Part(name)`  | A string, number, boolean, bigint, `Blob` or `File`, or an array sent as one part for each | Add no part, also in an array  |
| `Body()`      | What the operation's request body converter takes                                          | Send no body                   |
| `Signal()`    | An `AbortSignal`                                                                           | The call has its timeout only  |

1. A path argument that makes its segment empty, `.` or `..` is refused with `ErrFetchyInvalidPathArgument`, since it
   would send the call to another path.
2. A `Date` in the query is sent as its ISO 8601 text. An invalid one, and text with a lone surrogate, are refused with
   `ErrFetchyInvalidArgument`.
3. A query of your own is an object with a `[kQueryString]()` method. It returns the query percent-encoded: a `#`, a
   space, a quote, `<`, `>` or a character outside ASCII is refused with `ErrFetchyInvalidArgument`.
4. A `Blob` part is named `blob`. To name it, pass `new File([blob], 'report.pdf', { type: blob.type })`.
5. To send an object as a part, pass it as JSON:
   `new Blob([JSON.stringify(value)], { type: 'application/json' })`. Another object is refused with
   `ErrFetchyInvalidMultipartBody`.

## Request bodies

| Converter                       | Used                              | `content-type` it sets              |
| ------------------------------- | --------------------------------- | ----------------------------------- |
| `JSONRequestBodyConverter`      | By default                        | `application/json`, for JSON alone  |
| `FormRequestBodyConverter`      | Under `@FormURLEncoded()`         | `application/x-www-form-urlencoded` |
| `MultipartRequestBodyConverter` | Under `@Multipart()`              | None: the transport sets it         |
| `RawRequestBodyConverter`       | With `@UseRequestBodyConverter()` | None                                |

A `content-type` that a decorator or a `Header()` argument sets wins, except over a `FormData`: that body always goes
out as `multipart/form-data` under the transport's own boundary and length. On an operation with `Part()` parameters, or
with a `Body()` that `MultipartRequestBodyConverter` converts, a `Header('content-type')` or `Header('content-length')`
parameter fails `create()` with `ErrFetchyInvalidRoute`.

A part that is a `Blob` or `File` of another implementation, such as formdata-node's, is refused with
`ErrFetchyInvalidMultipartBody`: copy it into a global one.

## Responses

1. `JSONResponseConverter` is the default. A reviver set with `FetchyBuilder.reviver()` also reads the error bodies of
   `ErrFetchyHTTP`. To use one on an operation that names its own converter, pass
   `new JSONResponseConverter({ reviver })`.
2. An `ErrFetchyConversion` holds what the converter threw as its `cause`. A body read that fails with a code such as
   `ECONNRESET` rejects with the transport error that code names instead, and a converter's own error that extends
   `ErrFetchy` is not wrapped.
3. `@RawResponse()` skips the conversion, and an error status does not throw. Do not test for `instanceof Response`: a
   transport may return an object of its own. The call's timeout does not end a body read after the call returned.

## Timeouts and cancellation

`@Timeout()` on an operation wins over one on its class, and both win over `FetchyBuilder.timeout()`. A `Signal()`
argument applies beside the timeout, and a call that one of them ends rejects with its reason.

At the deadline `request.signal` aborts, which ends only work that honors it. Pass that signal on in a transport, an
interceptor or an authenticator of your own: one that ignores it holds the call past the timeout.

## Retries

```ts
import { Retry, RetryInterceptor } from '@caffeinejs/fetchy/retry'

const client = newClient().baseURL(url).addInterceptor(RetryInterceptor.INSTANCE).build()
```

An attempt is sent again in these cases, unless `shouldRetry` decides otherwise:

| Outcome                                                            | Retried                                          |
| ------------------------------------------------------------------ | ------------------------------------------------ |
| A status in `statusCodes`                                          | For a method in `methods`                        |
| `413`, when in `statusCodes`                                       | The same, and only when the server names a wait  |
| `ErrFetchyNetwork` and `ErrFetchyConnectionLost`                   | For a method in `methods`                        |
| `ErrFetchyConnectionFailed`                                        | For every method, since no connection was opened |
| An attempt past `attemptTimeout`                                   | For a method in `methods`                        |
| `ErrFetchyTimeout`, `ErrFetchyInvalidResponse` and any other error | No                                               |

1. `statusCodes` defaults to 408, 413, 429, 500, 502, 503, 504, 521, 522 and 524.
2. `shouldRetry` returning `true` retries whatever the method, so a POST can run twice.
3. A body that can be read only once, such as a stream, is never sent again, and an aborted call is not retried.
4. A wait that would end after the call's timeout is not started: the call ends with the last response or error.
5. An `idempotencyKeyHeader` applies to a method outside `methods`. A key the caller sends with `Header()` is kept. A
   fixed one, as from `@HeaderMap()`, fails `create()` with `ErrFetchyInvalidRetryOptions`.
6. With a `budget`, each failure that can be retried takes a token, any other response gives back `tokenRatio`, and a
   retry goes out only while more than half of `maxTokens` remain.
7. With `resumeBody`, each range request is an attempt under `maxAttempts` and the budget, and `shouldRetry` and
   `onRetry` are not called for it. A response that can be resumed is a new `Response`, whose `url` is empty. A
   body read after the call returned can go on past the call's timeout, but no resume starts then.
8. `rateLimitResetHeader` is read only on a 429 whose `retryAfterHeader` gives no wait.

## Authentication

```ts
const authenticator: Authenticator = {
  async authenticate(request, _response, attempt) {
    if (attempt > 2) {
      return null
    }

    const followUp = request.clone()
    followUp.headers.set('authorization', `Bearer ${attempt === 1 ? tokens.current() : await tokens.refresh()}`)
    return followUp
  },
}
```

1. `attempt` is 1 for the 401 that answers the first send. After 3 follow-ups, a 401 rejects the call with
   `ErrFetchyTooManyAuthenticationAttempts`.
2. A 401 for a wrong password, from a login sent through this client, reaches the authenticator too: return `null` for
   one the credentials do not answer.
3. Calls in flight together can each ask the authenticator about one expired credential. Share one refresh among them,
   refresh only when `request` still carries the current credential, and bound the refresh with a timeout.
4. Interceptors do not run for a follow-up: compute again what one computes for each request, such as a signature.
5. A follow-up to another origin, or with a stream as its body, rejects the call with `ErrFetchyFollowUpNotSent`.
6. Release a reader of the 401's body before returning, or its connection stays busy.

## Errors

These stand for a request that failed on its way, or a response that did. `request` and `cause` are left out of their
JSON, but a logger that inspects an error writes its `cause`, whose message may hold a header's value or the whole URL.

| Error                       | Says                                                           | Extends                    |
| --------------------------- | -------------------------------------------------------------- | -------------------------- |
| `ErrFetchyTransport`        | The transport failed in a way no other class names             | `ErrFetchy`                |
| `ErrFetchyNetwork`          | It failed on the network, and the server may have received it  | `ErrFetchyTransport`       |
| `ErrFetchyConnectionFailed` | No connection was opened                                       | `ErrFetchyNetwork`         |
| `ErrFetchyConnectionLost`   | The connection closed before the response was complete         | `ErrFetchyNetwork`         |
| `ErrFetchyTimeout`          | The transport's own timeout passed                             | `ErrFetchyTransport`       |
| `ErrFetchyInvalidResponse`  | The response is not valid HTTP, or exceeds a transport's limit | `ErrFetchyTransport`       |
| `ErrFetchyResponseTooLarge` | The body is larger than `maxResponseSize`                      | `ErrFetchyInvalidResponse` |

`transportCode` holds the code the runtime gave, such as `ECONNRESET`. Deno and browsers give none, so there a network
failure is an `ErrFetchyNetwork`.

## The fetch transport

```ts
import { FetchTransportFactory } from '@caffeinejs/fetchy/fetch'
import { MiB } from '@caffeinejs/std/bytes'

const client = newClient()
  .baseURL('https://api.test')
  .transportFactory(new FetchTransportFactory({ init: { redirect: 'manual' }, maxResponseSize: 10 * MiB }))
  .build()
```

1. `init.redirect: 'manual'` hands the redirect response back. `'error'` fails the call with an `ErrFetchyNetwork` on
   most runtimes, which `@Retry()` retries.
2. A `fetch` of your own passes what `init` cannot carry: `(url, init) => fetch(url, { ...init, dispatcher })`. It must
   reject with a `TypeError` for a network failure only, since `@Retry()` retries that.
3. `maxResponseSize` applies to the body of an error status too, which fails only once more than that is read. With a
   limit, a response with a body is a new `Response`, whose `url` is empty. The limit counts for each response, so a
   body that `resumeBody` continues can be larger.

## A transport of your own

1. `send()` throws its own errors: a call rejects with them as the `cause` of an `ErrFetchyTransport`, or of the
   subclass its `code` names. An `ErrFetchy` rejects the call as it is.
2. It decides which redirects it follows.
3. `close()` releases what the transport owns, and `Fetchy.close()` calls it once.
