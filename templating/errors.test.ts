import { describe, expect, it } from 'vitest'

import { ErrTemplateNotFound, ErrTemplating, ErrTemplatingConfiguration } from './errors.js'

describe('ErrTemplateNotFound', () => {
  it('names the template in its first line and carries its code', () => {
    const error = new ErrTemplateNotFound('a', 'gone')

    expect(error).toBeInstanceOf(ErrTemplating)
    expect(error.name).toBe('ErrTemplateNotFound')
    expect(error.code).toBe('ERR_TEMPLATE_NOT_FOUND')
    expect(error.template).toBe('a')
    expect(error.message.split('\n')[0]).toBe('Cannot find template "a": gone')
  })
})

describe('ErrTemplatingConfiguration', () => {
  it('carries the finished message it is given and its code', () => {
    const error = new ErrTemplatingConfiguration('Cannot x')

    expect(error).toBeInstanceOf(ErrTemplating)
    expect(error.name).toBe('ErrTemplatingConfiguration')
    expect(error.code).toBe('ERR_TEMPLATING_CONFIGURATION')
    expect(error.message).toBe('Cannot x')
  })
})
