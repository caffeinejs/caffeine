---
date: 2026-12-01
---

# Hello, Caffeine

This blog is written in Markdown and built by VitePress. Caffeine serves the result: the pages, the scripts and
the images, each one compressed ahead of time with Brotli, gzip and Zstandard.

![A cup of espresso](/images/espresso.svg)

Nothing here runs at request time. VitePress turns every post into an HTML page, a plugin writes the same post
out as Markdown, and `caffeine static build` lists every file in a manifest with its compressed variants. The
server reads that manifest once when it starts, and from then on each request is a lookup.

Open this page with `curl` and an `Accept: text/markdown` header to read the Markdown version.
