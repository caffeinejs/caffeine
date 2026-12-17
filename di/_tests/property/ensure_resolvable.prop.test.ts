import { it, fc } from '@fast-check/vitest'
import { describe, expect } from 'vitest'

import { CaffeineIoC } from '../../container.js'
import { ErrUnresolvableDependencies } from '../../errors.js'
import { token } from '../../key.js'
import { buildAcyclicEdges, buildDiFromEdges } from './helpers/cycle_di_builder.js'

function maxAcyclicEdges(nodeCount: number): number {
  let total = 0
  for (let i = 1; i < nodeCount; i++) {
    total += i
  }
  return total
}

describe('compile() on resolvable and unresolvable graphs (property)', function () {
  it.prop([fc.integer({ min: 1, max: 5 }), fc.array(fc.boolean(), { minLength: 0, maxLength: 15 })], { numRuns: 100 })(
    'closed manual-bind graph does not throw',
    async (nodeCount, mask) => {
      const edgeCount = maxAcyclicEdges(nodeCount)
      const edgeMask = mask.slice(0, edgeCount)
      while (edgeMask.length < edgeCount) {
        edgeMask.push(false)
      }

      const di = buildDiFromEdges(edgesWithAllMaskTrue(nodeCount, edgeMask), false)
      await expect(di.compile()).resolves.toBeUndefined()
    },
  )

  it.prop([fc.string({ minLength: 1, maxLength: 12 })], { numRuns: 50 })(
    'missing required dependency produces an issue mentioning the key',
    async missingKey => {
      const di = new CaffeineIoC({ decorators: false })
      // A symbol, so that no generated string is the consumer's own key.
      di.bind(token<Record<string, unknown>>(Symbol('svc')), t =>
        t.toFunction((_: unknown) => ({}), [token<Record<string, unknown>>(missingKey)]),
      )

      let caught: ErrUnresolvableDependencies | undefined
      try {
        await di.compile()
      } catch (e) {
        caught = e as ErrUnresolvableDependencies
      }

      expect(caught).toBeInstanceOf(ErrUnresolvableDependencies)
      expect(caught!.issues).toHaveLength(1)
      expect(caught!.issues[0]).toContain(missingKey)
    },
  )

  it('optional missing dependency does not throw', async function () {
    const di = new CaffeineIoC({ decorators: false })
    di.bind(token<Record<string, unknown>>('svc'), t =>
      t.toFunction((_: unknown) => ({}), [{ key: token<Record<string, unknown>>('missing'), optional: true }]),
    )

    await expect(di.compile()).resolves.toBeUndefined()
  })
})

function edgesWithAllMaskTrue(nodeCount: number, mask: boolean[]) {
  return buildAcyclicEdges(nodeCount, mask)
}
