import type { ParameterPickOptions } from '@caffeinejs/application/framework'
import { $t } from '@caffeinejs/application/schema'
import type { IRoute } from '@caffeinejs/http'
import { $multipart } from '@caffeinejs/http/multipart'
import { describe, expect, it } from 'vitest'

import { ComponentRegistry } from './components.js'
import { deriveRequestBody } from './request_body.js'

/** A route with what `deriveRequestBody` reads of one: its methods, accepted media types, pickers and schema. */
const route = (method: string, options: { parameters?: ParameterPickOptions<unknown>[]; body?: unknown } = {}) =>
  ({
    method: [method],
    accept: [],
    parameters: options.parameters ?? [],
    schema: options.body === undefined ? undefined : { body: options.body },
  }) as unknown as IRoute<unknown>

describe('deriveRequestBody', () => {
  // The HTTP engine reads a DELETE body, so the document describes it.
  it('documents the multipart body of a DELETE that reads its parts', () => {
    const parts: ParameterPickOptions<unknown> = { type: 'multipart:parts' }

    expect(deriveRequestBody(route('DELETE', { parameters: [parts] }), new ComponentRegistry(), 'DELETE /')).toEqual({
      required: true,
      content: { 'multipart/form-data': { schema: { type: 'object', additionalProperties: true } } },
    })
  })

  it('documents the file stream(name) reads as a binary property', () => {
    const stream = $multipart.stream('doc')

    expect(deriveRequestBody(route('POST', { parameters: [stream] }), new ComponentRegistry(), 'POST /')).toEqual({
      required: true,
      content: {
        'multipart/form-data': {
          schema: { type: 'object', properties: { doc: { type: 'string', format: 'binary' } } },
        },
      },
    })
  })

  it('documents an open multipart body for streams()', () => {
    const streams = $multipart.streams()

    expect(deriveRequestBody(route('POST', { parameters: [streams] }), new ComponentRegistry(), 'POST /')).toEqual({
      required: true,
      content: { 'multipart/form-data': { schema: { type: 'object', additionalProperties: true } } },
    })
  })

  it('documents the JSON body of a DELETE that declares a body schema', () => {
    const body = $t.Object({ ids: $t.Array($t.String()) })
    const derived = deriveRequestBody(route('DELETE', { body }), new ComponentRegistry(), 'DELETE /')

    expect(derived?.required).toBe(true)
    expect(Object.keys(derived?.content ?? {})).toEqual(['application/json'])
  })
})
