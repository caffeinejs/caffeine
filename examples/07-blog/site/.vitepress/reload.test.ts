import { runInNewContext } from 'node:vm'

import { describe, expect, it } from 'vitest'

import { reloadScript } from './reload.js'

/** Runs the script against one answer to every poll, polls three times, and returns how often the page reloaded. */
async function reloadsAfterPolls(buildId: string, answer: () => Promise<{ ok: boolean; text(): Promise<string> }>) {
  let reloads = 0
  const polls: Array<() => Promise<void>> = []
  runInNewContext(reloadScript(buildId), {
    fetch: answer,
    location: { reload: () => reloads++ },
    setInterval: (poll: () => Promise<void>) => polls.push(poll),
  })
  for (let i = 0; i < 3; i++) {
    for (const poll of polls) {
      await poll()
    }
  }
  return reloads
}

describe('the dev reload script', () => {
  it('reloads a page whose first poll already finds a newer build, so an edit during page load is not missed', async () => {
    expect(await reloadsAfterPolls('1', async () => ({ ok: true, text: async () => '2' }))).toBe(3)
  })

  it('keeps a page that is on the current build', async () => {
    expect(await reloadsAfterPolls('1', async () => ({ ok: true, text: async () => '1' }))).toBe(0)
  })

  it('keeps the page while the server restarts or the build is half written', async () => {
    expect(await reloadsAfterPolls('1', async () => ({ ok: false, text: async () => 'Not Found' }))).toBe(0)
    expect(
      await reloadsAfterPolls('1', async () => {
        throw new TypeError('fetch failed')
      }),
    ).toBe(0)
  })
})
