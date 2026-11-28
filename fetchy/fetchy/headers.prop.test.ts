import { fc, it } from '@fast-check/vitest'
import { describe, expect } from 'vitest'

import { FetchyHeaders } from './headers.js'

const name = fc.oneof(
  fc.string({ unit: fc.constantFrom(...Array.from('abcxyzABCXYZ-_')), minLength: 1, maxLength: 3 }),
  fc.constantFrom('cookie', 'Cookie', 'Accept', 'constructor'),
)
const value = fc.stringMatching(/^[!-~]([ -~]{0,6}[!-~])?$/)
const operation = fc.record({ kind: fc.constantFrom('set', 'append', 'delete'), name, value })

describe('FetchyHeaders (property)', () => {
  // A request must carry the headers that Headers would send for the same calls, so a transport that reads either one
  // sees the same request.
  it.prop([fc.array(operation, { maxLength: 30 })])(
    'agrees with Headers after any sequence of set, append and delete',
    operations => {
      const model = new Headers()
      const headers = new FetchyHeaders()

      for (const { kind, name, value } of operations) {
        if (kind === 'delete') {
          model.delete(name)
          headers.delete(name)
        } else {
          model[kind](name, value)
          headers[kind](name, value)
        }
      }

      expect(Object.fromEntries(headers)).toEqual(Object.fromEntries(model))

      for (const { name } of operations) {
        expect(headers.get(name)).toBe(model.get(name))
      }
    },
  )
})
