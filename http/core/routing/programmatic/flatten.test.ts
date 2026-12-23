import { CaffeineIoC, token } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { ScopeChains } from '../scope_chain.js'
import { flattenRouter, type FlatParent } from './flatten.js'
import { Router } from './programmatic.js'
import { stateOf, type RouterState } from './state.js'

describe('default route names', () => {
  // A path the router cannot register is refused when it registers: naming it reads the path once, without retrying
  // at every parenthesis.
  it.each([['/:id' + '('.repeat(100_000) + '\nx'], ['/:a(' + '('.repeat(100_000) + '-:b']])(
    'names a long unclosed constraint in time linear in the path',
    path => {
      const router = new Router('/pets').get(path, () => undefined)
      const started = performance.now()
      expect(flattenRouter(stateOf(router)!, new CaffeineIoC())[0]!.spec.routes.length).toBe(1)
      expect(performance.now() - started).toBeLessThan(1000)
    },
  )

  it('keeps parameter, optional and wildcard names stable', () => {
    const router = new Router('/pets')
      .get('/:id(^\\d+$)', () => undefined)
      .post('/:name?', () => undefined)
      .delete('/*', () => undefined)
    const groups = flattenRouter(stateOf(router)!, new CaffeineIoC())
    expect(groups[0].name).toBe('Pets')
    expect(groups[0].spec.routes.map(route => route.name)).toEqual(['get_id', 'post_name', 'delete_all'])
  })

  // Read as the router reads the segment: every parameter by its name, its marker and constraint dropped, and the
  // text beside it kept, so routes that differ only in that text keep names of their own.
  it.each([
    ['/near/:lat-:lng', 'get_near_lat-lng'],
    ['/files/:name.:ext', 'get_files_name.ext'],
    ['/span/:from-:to-:step', 'get_span_from-to-step'],
    ['/at/:hour(^\\d{2})h:minute(^\\d{2})m', 'get_at_hourhminutem'],
    ['/pair/:a(^\\d+)-:b', 'get_pair_a-b'],
    ['/two/:a(^\\d+)-:b(^\\d+)', 'get_two_a-b'],
    ['/esc/:id(^\\(x$)-:b', 'get_esc_id-b'],
    ['/doc/:name.json', 'get_doc_name.json'],
    ['/api/v:version', 'get_api_vversion'],
    ['/item/item-:id.json', 'get_item_item-id.json'],
    ['/opt/:lat-:lng?', 'get_opt_lat-lng'],
    ['/rgx/:id(^(?:\\d+)$)', 'get_rgx_id'],
    ['/esc/a::b/:id', 'get_esc_a:b_id'],
    ['/tail/:id-:rev/*', 'get_tail_id-rev_all'],
    ['/k/:lat:lng', 'get_k_lat:lng'],
    ['/d/:p((a|b)/c)/x', 'get_d_p_x'],
  ])('names %s %s', (path, name) => {
    const groups = flattenRouter(stateOf(new Router('/').get(path, () => undefined))!, new CaffeineIoC())
    expect(groups[0].spec.routes[0].name).toBe(name)
  })

  it('keeps apart routes that differ only in the text beside a parameter', () => {
    const router = new Router('/doc').get('/:name.json', () => undefined).get('/:name.xml', () => undefined)
    const groups = flattenRouter(stateOf(router)!, new CaffeineIoC())
    expect(groups[0].spec.routes.map(route => route.name)).toEqual(['get_name.json', 'get_name.xml'])
  })
})

/**
 * A router nested in itself, by `.mount(...)` or by a plugin's `context.server.mount(...)`, would nest without end: the
 * walk refuses it, naming the loop, rather than running out of stack.
 */
describe('a router nested in itself', () => {
  const flatten = (router: object, childrenOf?: (state: RouterState) => readonly RouterState[]) =>
    flattenRouter(stateOf(router)!, new CaffeineIoC(), childrenOf)

  it('refuses a router mounted in itself', () => {
    const loop = new Router('/loop').get('/', () => undefined)
    loop.mount(loop)

    expect(() => flatten(loop)).toThrow(/^Cannot nest router "\/loop" in itself: "\/loop" → "\/loop"/)
  })

  it('refuses a loop through another router, naming every router on it', () => {
    const a = new Router('/a').get('/', () => undefined)
    const b = new Router('/b').get('/', () => undefined)
    a.mount(b)
    b.mount(a)

    expect(() => flatten(a)).toThrow(/^Cannot nest router "\/a" in itself: "\/a" → "\/b" → "\/a"/)
  })

  // What a router's plugin mounts reaches the walk through `childrenOf`, never through `.mount(...)`.
  it('refuses a loop closed only by what a plugin mounted', () => {
    const a = new Router('/a').get('/', () => undefined)
    const b = new Router('/b').get('/', () => undefined)
    a.mount(b)
    const childrenOf = (state: RouterState) => (state === stateOf(b) ? [stateOf(a)!] : state.children)

    expect(() => flatten(a, childrenOf)).toThrow(/^Cannot nest router "\/a" in itself: "\/a" → "\/b" → "\/a"/)
  })

  it('names a router by the name it was given, and one with no path as "/"', () => {
    const named = new Router('/named').name('Loop').get('/', () => undefined)
    named.mount(named)
    const bare = new Router().get('/', () => undefined)
    bare.mount(bare)

    expect(() => flatten(named)).toThrow(/^Cannot nest router "Loop" in itself: "Loop" → "Loop"/)
    expect(() => flatten(bare)).toThrow(/^Cannot nest router "\/" in itself: "\/" → "\/"/)
  })

  // Only the routers above it count: the same router twice along one branch, at different depths, is two places.
  it('serves the same router at two depths of one branch', () => {
    const leaf = new Router('/leaf').get('/', () => undefined)
    const inner = new Router('/inner').mount(leaf)
    const outer = new Router('/outer').mount(inner, leaf)

    expect(flatten(outer).map(group => group.name)).toEqual(['OuterInnerLeaf', 'OuterLeaf'])
  })
})

/** A route's name is its identity in its group, and what the OpenAPI operation id is built from. */
describe('route names', () => {
  const flatten = (router: object) => flattenRouter(stateOf(router)!, new CaffeineIoC())

  it('refuses two routes of one group given the same name', () => {
    const pets = new Router('/pets')
    pets
      .get('/')
      .name('list')
      .handler(() => undefined)
    pets
      .get('/all')
      .name('list')
      .handler(() => undefined)

    expect(() => flatten(pets)).toThrow(/^Duplicate route name "list" in "Pets"/)
  })

  it('refuses two routes whose default names collide', () => {
    const pets = new Router('/pets')
      .route(['GET', 'POST'], '/ping', () => undefined)
      .route(['PUT', 'PATCH'], '/ping', () => undefined)

    expect(() => flatten(pets)).toThrow(/^Duplicate route name "any_ping" in "Pets"/)
  })

  // Names are unique per group, and a nested group is a group of its own.
  it('lets a nested group reuse a name its parent gave', () => {
    const pets = new Router('/pets')
    pets
      .get('/')
      .name('list')
      .handler(() => undefined)
    pets.group('/archived', archived => {
      archived
        .get('/')
        .name('list')
        .handler(() => undefined)
    })

    expect(flatten(pets).map(group => group.name)).toEqual(['Pets', 'PetsArchived'])
  })

  // A default name follows the whole path the group serves at: two prefixed routers nested under different parents
  // serve at different paths, and get different names.
  it('names a prefixed nested group after its parent path, prefix and path', () => {
    const items = () =>
      new Router('/items')
        .extend((group: { prefix(prefix: string): unknown }) => {
          group.prefix('/v1')
        })
        .get('/', () => undefined)

    const names = [new Router('/east').mount(items()), new Router('/west').mount(items())].flatMap(router =>
      flatten(router).map(group => group.name),
    )

    expect(names).toEqual(['EastV1Items', 'WestV1Items'])
  })
})

describe('group paths', () => {
  const flatten = (router: object) => flattenRouter(stateOf(router)!, new CaffeineIoC())

  // Each layer is normalized on its own and joined by concatenation: no slash is doubled or lost between them.
  it('composes a mount path and a router path without a prefix', () => {
    const groups = flatten(
      new Router().mount(
        '/api/',
        new Router('v1').get('/x', () => undefined),
      ),
    )

    expect(groups.map(({ spec }) => `${spec.prefix ?? ''}${spec.path}${spec.routes[0]!.path}`)).toEqual(['/api/v1/x'])
  })
})

/**
 * A router mounted once the server registers its routes starts from the place it is mounted at, not from a walk of its
 * own.
 */
describe('the place a router nests under', () => {
  it("records each place's parent", () => {
    const child = new Router('/c').get('/', () => undefined)
    const root = new Router('/r').mount(child)
    const parents = new ScopeChains<FlatParent<unknown>>()

    flattenRouter(stateOf(root)!, new CaffeineIoC(), undefined, undefined, undefined, parents)

    const chain = [
      { key: stateOf(root)!, path: '/r' },
      { key: stateOf(child)!, path: '/r/c' },
    ]
    expect(parents.get(chain)?.path).toBe('/r/c')
    expect(parents.get(chain)?.scopes).toEqual(chain)
  })

  it("nests a router under a recorded parent with the parent's injection", async () => {
    const dependency = token<number>('dependency')
    const container = new CaffeineIoC()
    container.bind(dependency, t => t.toValue(1))
    await container.init()
    const above = new Router('/p').get('/', () => undefined)
    const [place] = flattenRouter(stateOf(above)!, container)
    const parent: FlatParent<unknown> = {
      spec: place!.spec,
      path: '/p',
      scopes: place!.scopes,
      injection: { dependency },
    }
    const nested = new Router('/n').get('/', () => undefined)

    const [group] = flattenRouter(stateOf(nested)!, container, undefined, parent)
    const [bare] = flattenRouter(stateOf(nested)!, container, undefined, { ...parent, injection: undefined })

    expect(group!.spec.routes[0]!.parameters).toHaveLength(2)
    expect(bare!.spec.routes[0]!.parameters).toHaveLength(1)
  })
})
