/**
 * The script a dev build puts in every page: it polls `/build-id.txt` every second and reloads the page once the id
 * there is not `buildId`, the id of the build that wrote the page.
 *
 * A failed poll, or a miss while the server restarts, is not a new build: the page waits for the next poll.
 */
export function reloadScript(buildId: string): string {
  return `
const built = ${JSON.stringify(buildId)}
setInterval(async () => {
  try {
    const res = await fetch('/build-id.txt', { cache: 'no-store' })
    if (res.ok && (await res.text()) !== built) location.reload()
  } catch {}
}, 1000)
`
}
