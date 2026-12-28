import { fc, it } from '@fast-check/vitest'
import { describe, expect } from 'vitest'

import { $t } from './t.js'
import { compileValidator, validateSchema } from './validate.js'

describe('an integer (property)', () => {
  const schema = $t.Object({ n: $t.Integer() })
  const refused = Symbol('refused')
  const unsafe = fc.oneof(
    fc.bigInt({ min: BigInt(Number.MAX_SAFE_INTEGER) + 1n }),
    fc.bigInt({ max: BigInt(Number.MIN_SAFE_INTEGER) - 1n }),
  )
  const fraction = fc.double({ noInteger: true, noNaN: true, noDefaultInfinity: true })

  // What is sent, and the number it must arrive as, known from how it was made rather than read back from it.
  const sent = fc.oneof(
    fc.maxSafeInteger().map(n => [n, n] as const),
    fc.maxSafeInteger().map(n => [String(n), n] as const),
    fc.maxSafeInteger().map(n => [n.toExponential(), n] as const),
    unsafe.map(n => [String(n), refused] as const),
    // Rounded before it is read, as `JSON.parse` leaves it.
    unsafe.map(n => [Number(n), Number(n)] as const),
    fraction.map(n => [n, refused] as const),
    fraction.map(n => [String(n), refused] as const),
  )

  // One schema serves a request and a configuration source: a value must not mean two numbers.
  it.prop([sent])(
    'arrives from a request and from configuration as the number sent, or is refused by both',
    async ([n, expected]) => {
      const request = await compileValidator(schema)['~standard'].validate({ n })
      const configuration = validateSchema(schema, { n })

      expect(request.issues === undefined ? request.value.n : refused).toBe(expected)
      expect(configuration.ok ? configuration.value.n : refused).toBe(expected)
    },
  )
})
