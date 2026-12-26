# Error messages

Read this before you write an `Err*` class or an error message.

A person reads the message in a terminal and a coding agent reads it in a log. Both act on the text alone, so it says what failed, why, and what to do next.

- Sentence case; no trailing period; no contractions (`does not`, not `doesn't`)
- Active voice: `Cannot X` not `Unable to X` or `Failed to X`
- Colon for detail: `Cannot do X: reason`
- Double-quote user-supplied values: `"${keyStr(key)}"`
- Class prefix `Err`: `ErrNoResolutionForKey`, not `NoResolutionForKeyError`
- `.name` and `code` align: `ErrFoo` → `this.name = 'ErrFoo'`, `code = 'ERR_FOO'`
- The first line stands alone: what failed and why, naming the exact key, route, option or file the reader can search for. Logs and tools often keep only that line.
- Plain text: no ANSI codes, no markdown, no emoji. Never a secret, a token or a request body.

## Solutions and links

Build a message that carries solutions or links with `errMessage(...)` from `@caffeinejs/std/err`. Never hand-write a `Possible Solutions` block, a bullet or a URL.

```ts
// correct
throw new ErrConfiguration(
  errMessage(`Cannot set the base path: "${base}" contains "${char}"`)
    .solutions('Give the base path as path segments only, without a query or a fragment')
    .reference('@caffeinejs/http', ErrConfiguration)
    .build(),
)

// wrong
throw new ErrConfiguration(
  `Cannot set the base path: "${base}" contains "${char}"\n  - Give the base path as path segments only, without a query or a fragment`,
)
```

- A solution is one action the reader can take now: imperative, naming the exact method, option or decorator, most likely fix first. `Check your configuration` is not a solution.
- No leading dash and no trailing period: the builder writes the bullets.
- A solution never proposes or mentions `rebind()`: it exists only inside `overrides()`, for the framework and `@caffeinejs/testing`, not for applications. A duplicate binding is fixed by removing it, binding it under its own key or name, `.primary()`, a profile or a condition.
- Fixed, context-free solutions go in the constructor. Solutions that depend on the call go at the throw site. A class whose first line is fixed takes the site's solutions as a rest parameter and builds the message itself, as `ErrFeatureNotInstalled(feature, ...solutions)` does; a class that takes a free-form message takes it finished.
- Every first-party error message carries `.reference(package, ErrClass)`, added where the message is written: in the constructor of a class that writes its own text, at the construction site or the factory of a class that takes a message. `package` is the package that defines the class, not the one throwing it. Nothing is printed until the error pages are published. A warning takes none.
- An `ErrHTTP` message is the response body a client reads, so neither an `ErrHTTP` nor any subclass of it (`ErrCSRFCrossOrigin`, `ErrRefreshTokenRejected`) carries solutions or a reference.
- On a hot path, a class may build its footer once, in a static field, and append it to the text it writes: `ErrCallNotPermitted` does, because refusals come in bulk.
- `.links(...)` adds further reading.
- The builder lives in `std/err/message.ts` and imports nothing. A package that cannot depend on `std` gets a generated copy, a `*.gen.ts` file whose path [`tools/copy-err-message.json`](../../tools/copy-err-message.json) gives. Never edit a copy: change the source and run `make err-message`, which `make check` also runs. A change to the source changes every package with a copy, so it takes `make check`.
