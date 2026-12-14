import { describe, expect, it } from 'vitest'

import { HealthProbesBuilder } from './probes_builder.js'

describe('HealthProbesBuilder', () => {
  it('keeps what it resolved when route options are added afterwards', () => {
    const builder = new HealthProbesBuilder().routeOptions({ cors: false })

    const options = builder.resolve()
    builder.routeOptions({ cors: true })

    expect(options.routeOptions).toEqual([{ cors: false }])
  })
})
