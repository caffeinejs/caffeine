import { describe, expect, it } from 'vitest'

import { fromUndiciHeaders } from './headers_util.js'

describe('fromUndiciHeaders()', () => {
  // Node's header record types a header it lacks as undefined. Appended, it would read as the text "undefined".
  it('drops a header whose value is undefined, and joins a repeated one', () => {
    const headers = fromUndiciHeaders({ accept: 'application/json', 'x-missing': undefined, 'x-tag': ['a', 'b'] })

    expect([...headers]).toEqual([
      ['accept', 'application/json'],
      ['x-tag', 'a, b'],
    ])
  })
})
