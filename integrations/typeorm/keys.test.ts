import { DataSource } from 'typeorm'
import { describe, expect, it } from 'vitest'

import { IDataSource } from './keys.js'

describe('IDataSource', () => {
  it("is TypeORM's own class for the unnamed instance", () => {
    expect(IDataSource()).toBe(DataSource)
    expect(IDataSource('default')).toBe(DataSource)
  })

  it('is one key per named instance', () => {
    expect(IDataSource('reports')).toBe(IDataSource('reports'))
    expect(IDataSource('reports')).not.toBe(IDataSource('orders'))
    expect(IDataSource('reports')).not.toBe(IDataSource())
  })
})
