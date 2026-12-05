import { describe, expect, it } from 'vitest'

import { ErrStaticFileUnreadable } from './errors.js'

describe('ErrStaticFileUnreadable', () => {
  it('names the path and the error code on its first line, and keeps the cause', () => {
    const cause = Object.assign(new Error('EIO: i/o error'), { code: 'EIO' })

    const err = new ErrStaticFileUnreadable('/srv/up/a.txt', cause)

    expect(err.message.split('\n')[0]).toBe('Cannot serve "/srv/up/a.txt": opening it failed with EIO')
    expect([err.name, err.code]).toEqual(['ErrStaticFileUnreadable', 'ERR_STATIC_FILE_UNREADABLE'])
    expect(err.cause).toBe(cause)
  })

  it.each([
    ['EACCES', 'Give the server process read access to the file'],
    ['EPERM', 'Give the server process read access to the file'],
    ['EMFILE', 'Raise the open file limit of the server process'],
    ['ENFILE', 'Raise the system-wide open file limit'],
  ])('tells the reader what to change on %s', (code, solution) => {
    expect(new ErrStaticFileUnreadable('/a', Object.assign(new Error(code), { code })).message).toContain(solution)
  })
})
