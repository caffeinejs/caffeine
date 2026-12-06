import { $t } from '@caffeinejs/application/schema'
import { describe, it, expect } from 'vitest'

import { ErrConfiguration } from '../error/common.js'
import { checkRouteResponse, isRouteResponse } from './spec.js'

const standard = { '~standard': { version: 1, vendor: 'test', validate: () => ({ value: null }) } }
const standardFunction = Object.assign(() => null, standard)

describe('isRouteResponse', () => {
  it('takes a $t schema for a schema', () => {
    expect(isRouteResponse($t.Object({}))).toBe(false)
    expect(isRouteResponse($t.Unknown())).toBe(false)
  })

  it('takes a Standard Schema for a schema', () => {
    expect(isRouteResponse(standard)).toBe(false)
    expect(isRouteResponse(standardFunction)).toBe(false)
  })

  it('takes a well-formed response object', () => {
    expect(isRouteResponse({})).toBe(true)
    expect(isRouteResponse({ description: 'x' })).toBe(true)
    expect(isRouteResponse({ content: { 'text/plain': {} } })).toBe(true)
    expect(isRouteResponse({ content: { 'application/json': { schema: $t.Object({}) } } })).toBe(true)
    expect(isRouteResponse({ headers: { etag: {} } })).toBe(true)
    expect(isRouteResponse({ headers: { etag: { description: 'x', schema: $t.String() } } })).toBe(true)
  })

  it('refuses a malformed one', () => {
    expect(isRouteResponse({ description: 7 })).toBe(false)
    expect(isRouteResponse({ content: [] })).toBe(false)
    expect(isRouteResponse({ content: null })).toBe(false)
    expect(isRouteResponse({ content: $t.Unknown() })).toBe(false)
    expect(isRouteResponse({ headers: $t.Unknown() })).toBe(false)
    expect(isRouteResponse({ content: { 'text/plain': null } })).toBe(false)
    expect(isRouteResponse({ content: { 'application/json': $t.Unknown() } })).toBe(false)
    expect(isRouteResponse({ content: { 'application/json': $t.Object({}) } })).toBe(false)
    expect(isRouteResponse({ content: { 'application/json': { schema: { type: 'object' } } } })).toBe(false)
    expect(isRouteResponse({ headers: { etag: null } })).toBe(false)
    expect(isRouteResponse({ headers: { 'Content-Type': {} } })).toBe(false)
    expect(isRouteResponse({ content: { 'text/html': {}, 'text/html; charset=utf-8': {} } })).toBe(false)
  })

  it('refuses another key', () => {
    expect(isRouteResponse({ type: 'object' })).toBe(false)
    expect(isRouteResponse({ contnet: {} })).toBe(false)
  })
})

describe('checkRouteResponse', () => {
  const where = 'GET /x response 200'

  it('passes over an entry not shaped as a response object', () => {
    expect(checkRouteResponse($t.Object({}), where)).toBe(false)
    expect(checkRouteResponse({ type: 'object' }, where)).toBe(false)
  })

  it('takes a well-formed one', () => {
    expect(checkRouteResponse({ content: { 'text/plain': {} } }, where)).toBe(true)
  })

  it.each([
    [{ description: 7 }, 'its description is not a string'],
    [{ content: [] }, 'its content is not an object of media types'],
    [{ content: $t.Unknown() }, 'its content is not an object of media types'],
    [{ content: { 'application/json': $t.Object({}) } }, 'media type "application/json" takes { schema } only'],
    [
      { content: { 'application/json': { schema: { type: 'object' } } } },
      'the schema of media type "application/json" is not a $t or Standard Schema',
    ],
    [
      { content: { 'text/html': {}, 'text/html; charset=utf-8': {} } },
      '"text/html" and "text/html; charset=utf-8" are one media type',
    ],
    [{ headers: 'x' }, 'its headers are not an object of headers'],
    [{ headers: { etag: null } }, 'header "etag" takes { description, schema } only'],
    [{ headers: { etag: { description: 7 } } }, 'header "etag" takes { description, schema } only'],
    [{ headers: { etag: { schema: { type: 'string' } } } }, 'header "etag" takes { description, schema } only'],
    [{ headers: { 'Content-Type': {} } }, 'header "Content-Type" is given by the content\'s media types'],
  ])('refuses each malformation, naming it: %j', (entry, problem) => {
    const check = () => checkRouteResponse(entry, where)

    expect(check).toThrow(ErrConfiguration)
    expect(check).toThrow(`Cannot compile "${where}": ${problem}`)
  })
})
