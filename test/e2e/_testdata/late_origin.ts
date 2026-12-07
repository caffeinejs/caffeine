// Run by `bun` from test/e2e/internal/bun.test.ts: prints a JSON line that names no origin, then the line that does,
// and stays up until it is killed.

console.log(JSON.stringify({ ready: true }))
console.log(JSON.stringify({ origin: 'http://127.0.0.1:1' }))

setInterval(() => undefined, 60_000)
