import { Controller, Post } from '@caffeinejs/http'

import { CacheInvalidate } from './cache_invalidate.js'

// Evicting is what a mutating request does, so the decorator goes on the route that mutates, never on a whole
// controller, whose reads would evict too. `npm run test:typecheck` is the test.

@Controller('/pets')
class Pets {
  @CacheInvalidate({ tags: ['pets'] })
  @Post('/')
  create(): string {
    return 'created'
  }
}
void Pets

@Controller('/owners')
class Owners {
  @CacheInvalidate({ tags: req => [`owner:${req.param('id')}`] })
  @Post('/:id')
  update(): string {
    return 'updated'
  }

  // @ts-expect-error a function answers a list of tags, never one string
  @CacheInvalidate({ tags: () => 'owner' })
  @Post('/')
  create(): string {
    return 'created'
  }
}
void Owners

// @ts-expect-error a controller is not a route
@CacheInvalidate({ tags: ['pets'] })
@Controller('/all')
class All {}
void All
