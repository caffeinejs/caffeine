---
date: 2026-12-03
---

# One URL, two formats

The address of this post has no extension. Behind it sit two files, `one-url-two-formats.html` and
`one-url-two-formats.md`, and Caffeine picks one by the request's `Accept` header.

![A request choosing between HTML and Markdown](/images/negotiation.svg)

A browser asks for `text/html` and gets the page you are reading. A client that asks for `text/markdown`, such as
an agent or a script, gets the Markdown source instead. A client that names neither gets HTML, the first format
in the mount's list.

Every negotiated answer carries `Vary: Accept, Accept-Encoding`, so a shared cache keeps the two apart.
