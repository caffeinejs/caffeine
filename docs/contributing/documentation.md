# Documentation

Read this before you write TSDoc, a README or a doc page.

## TSDoc

TSDoc has two readers: the developer who hovers a symbol, and the contributor, human or AI, who opens the file. It
tells them what the symbol is for and what they must do to use it right. How it works is the code's job, and edge
cases belong to the tests.

Keep a sentence only when both answers are yes:

1. Would a caller write different code without it?
2. Would it stay true after a bug fix or a refactor that keeps the signature?

- Write one sentence, two when one is not enough. The limit is 40 words of prose: a tag and its text, such as
  `@example` or `@throws`, do not count. Only a mistake that costs security or data may go past it, and then say only
  that.
- Never write the order of internal steps, what runs before or after what, which helper, hook or store does the work,
  a list of edge cases, how another package or a third-party library behaves, why it was built this way, or what may
  come later.
- Skip TSDoc when the name and the type already say it. No export needs one, and an `Err*` class says when it is
  thrown, not that it is an error.
- State a default once, on the option it belongs to.
- Code a user cannot import gets one sentence at most. A constraint on a line goes in a `//` comment at that line.
- A fix, a refactor or a review finding does not add to TSDoc. The edge case it found goes in a test. When TSDoc says
  something false, remove the sentence before you think of qualifying it.
- A detail a caller needs and TSDoc has no room for goes in the package's README or doc page. Write the page when there
  is none.
- Tags: `@throws` for an error a caller handles, with its condition in a few words. `@param name -` only when the name
  is not enough. One short `@example`, only when the types hide the call shape. `{@link Symbol}` for a symbol. Skip
  `@returns` unless the meaning is not the type. No `@class`, `@function` or `@type`.

```ts
// correct: what it is for, what the caller gets, what the caller handles
/**
 * Releases the key if this holder still has it. Resolves `true` when this call freed the key.
 *
 * @throws ErrLockBackendTimeout when the backend times out on a lock not known to be lost.
 */

// wrong: edge cases and internal order, which the next fix makes false
/**
 * Releases the key. Once `signal` has aborted, a release the backend fails resolves `false` as well, and the
 * failure is logged, so that it does not hide the loss. A loss the release is the first to find is reported as a
 * `lost` event.
 */
```

## Every doc

- Every API an `@example`, a README or a doc page shows exists today, with the signature shown: TC39 decorators have no
  parameter form, and a token an example injects is one a package exports.
- Do not compare with Nest, Spring, ASP.NET or Express. Naming a package's real peer (`@platformatic/kafka` in
  `@caffeinejs/kafka`) is allowed when the reader must know it.
- Sentence case, complete sentences, the acronym rules of identifiers. No `NOTE:`, `IMPORTANT:` or changelog.
