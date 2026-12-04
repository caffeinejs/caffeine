import { describe, expect, it } from 'vitest'

import { isNavigation } from './navigation.js'

describe('isNavigation', () => {
  // Every current browser sends Fetch Metadata, and what it says decides, Accept or not.
  it.each([
    [{ secFetchMode: 'navigate', accept: 'application/json' }, true],
    [{ secFetchDest: 'document' }, true],
    [{ secFetchMode: 'navigate', secFetchDest: 'iframe' }, true],
    [{ secFetchMode: 'cors', accept: 'text/html' }, false],
    [{ secFetchMode: 'no-cors', secFetchDest: 'script' }, false],
  ])('lets Fetch Metadata decide: %j is %s', (headers, expected) => {
    expect(isNavigation(headers)).toBe(expected)
  })

  // Without Fetch Metadata, only a client that names HTML and does not refuse it is navigating to a document.
  it.each([
    ['text/html,application/xhtml+xml,*/*;q=0.8', true],
    ['TEXT/HTML', true],
    ['Text/Html;q=0.5', true],
    ['text/html;level=1', true],
    ['text/html;q=0, text/html', true],
    ['application/json, text/html;q=0.5', true],
    ['application/json, text/html;q=0', false],
    ['text/html;q=0', false],
    ['*/*', false],
    ['text/*', false],
    ['application/json', false],
    ['application/json;x="a,text/html"', false],
    ['application/json;x="a,text/html,b"', false],
    ['', false],
  ])('reads Accept %j as %s', (accept, expected) => {
    expect(isNavigation({ accept })).toBe(expected)
  })

  it('leaves a request that sends neither header undecided', () => {
    expect(isNavigation({})).toBe(undefined)
  })
})
