import { validateSchema } from '@caffeinejs/application/schema'
import { describe, expect, it } from 'vitest'

import { HelmetConfigSchema } from './helmet.js'

describe('HelmetConfigSchema', () => {
  // A configuration file or an environment variable spells a directive in camelCase: each nonce directive is taken so.
  it('takes every nonce directive in camelCase', () => {
    const nonceDirectives = ['scriptSrc', 'scriptSrcElem', 'styleSrc', 'styleSrcElem']

    const result = validateSchema(HelmetConfigSchema, { contentSecurityPolicy: { nonceDirectives } }, { decode: true })

    expect(result).toEqual({ ok: true, value: { contentSecurityPolicy: { nonceDirectives } } })
  })

  it('refuses a global that is not a boolean', () => {
    expect(validateSchema(HelmetConfigSchema, { global: 'maybe' }, { decode: true }).ok).toBe(false)
  })
})
