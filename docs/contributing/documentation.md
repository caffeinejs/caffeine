# Documentation

Read this before you write TSDoc, a README or a doc page.

TSDoc is the **published contract** (`.d.ts` / hover), not git history. Write for the caller: a summary sentence first, details after a blank line.

- Write it when behavior surprises, sibling APIs look alike, callers must handle a specific `Err*` (`@throws`), a parameter's meaning is not its name, or a generic or overload is not obvious. Do not document every export.
- Do not restate the type, narrate the implementation or add internal details. Do not document tests, obvious getters or private `_` modules.
- No design history in hover ("we rejected Nest"). Do document an observable why when it **is** the contract (headers stay open because a closed schema would strip `host`).
- Do not analogize to Nest, Spring, ASP.NET, or Express in docs or TSDoc. Naming this package's real peer (`@platformatic/kafka` in `@caffeinejs/kafka`) is allowed when the reader must know it.
- Every API an `@example`, a README or a doc page shows exists today, with the signature shown: TC39 decorators have no parameter form, and a token an example injects is one a package exports.
- Tags: `{@link Symbol}`; `@param name -` only when the name is insufficient; `@throws`; `@example` only for call shapes types hide. Skip `@returns` unless the meaning is not the type. No `@class`, `@function`, or `@type`.
- Voice: sentence case; complete sentences; same acronym rules as identifiers. No `NOTE:`, `IMPORTANT:`, or changelogs.

```ts
// correct — contract + why it surprises
/**
 * Compiles an authored schema to JSON Schema.
 *
 * `headers` stays open: a closed schema would strip `host`.
 * @param context - Route id in failures, e.g. `POST /pets`
 */

// wrong — restates types / ADR / Nest
/** Takes a schema and returns a JSON Schema like Nest ValidationPipe. */
```
