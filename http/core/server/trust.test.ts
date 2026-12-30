import { describe, expect, it } from 'vitest'

import { ErrConfiguration } from '../error/common.js'
import { clientAddress, compileTrustProxy, forwardedAddresses } from './trust.js'

// An application whose runtime says which address a request came from, as Node's does.
const ADDRESSED = { name: 'Node application', peerAddress: true }

function trusts(value: unknown): (address: string | undefined) => boolean {
  const trust = compileTrustProxy(value, ADDRESSED)

  if (trust === undefined) {
    throw new Error(`${String(value)} compiled to no trust test`)
  }

  return trust
}

describe('compileTrustProxy', () => {
  it('trusts no peer when unset or false', () => {
    expect(compileTrustProxy(undefined, ADDRESSED)).toBe(undefined)
    expect(compileTrustProxy(false, ADDRESSED)).toBe(undefined)
  })

  it('trusts any peer, one with no address included, under true', () => {
    expect(trusts(true)('8.8.8.8')).toBe(true)
    expect(trusts(true)(undefined)).toBe(true)
  })

  // A dual-stack socket reports an IPv4 client as an IPv4-mapped IPv6 address.
  it('matches an address however the socket writes it, and only that address', () => {
    const trust = trusts('127.0.0.1')

    expect(trust('127.0.0.1')).toBe(true)
    expect(trust('::ffff:127.0.0.1')).toBe(true)
    expect(trust('127.0.0.2')).toBe(false)
    expect(trust('::1')).toBe(false)
    expect(trust(undefined)).toBe(false)
    expect(trust('not-an-ip')).toBe(false)
  })

  it('expands loopback to both families', () => {
    expect(trusts('loopback')('127.5.5.5')).toBe(true)
    expect(trusts('loopback')('::1')).toBe(true)
  })

  it('reads a comma-separated string of ranges and addresses', () => {
    const trust = trusts('10.0.0.0/8, 192.168.0.1')

    expect(trust('10.9.9.9')).toBe(true)
    expect(trust('192.168.0.1')).toBe(true)
    expect(trust('192.168.0.2')).toBe(false)
  })

  it('expands uniquelocal to the private ranges of both families', () => {
    const trust = trusts(['uniquelocal'])

    expect(trust('172.16.3.4')).toBe(true)
    expect(trust('fd00::1')).toBe(true)
    expect(trust('8.8.8.8')).toBe(false)
  })

  it('matches an IPv4 peer against an IPv4-mapped IPv6 range', () => {
    expect(trusts(['::ffff:10.0.0.0/104'])('10.1.2.3')).toBe(true)
  })

  it('matches an IPv6 range', () => {
    expect(trusts(['fe80::/10'])('fe80::1')).toBe(true)
  })

  // A hop count cannot tell a proxy from a client, and an entry that parses as another host would trust it.
  it.each([
    [1, 'Cannot set trustProxy to "1": a hop count cannot tell a proxy from a client'],
    [0, 'Cannot set trustProxy to "0": a hop count cannot tell a proxy from a client'],
    ['', 'Cannot set trustProxy to an empty list: it would trust no proxy'],
    [' , ', 'Cannot set trustProxy to an empty list: it would trust no proxy'],
    [[], 'Cannot set trustProxy to an empty list: it would trust no proxy'],
    [['nope'], 'Cannot set trustProxy: "nope" is not an IP address, a CIDR range, loopback, linklocal or uniquelocal'],
    ['192.168.1', 'Cannot set trustProxy: "192.168.1" is not an IP address'],
    ['10.0.0.0/33', 'Cannot set trustProxy: "10.0.0.0/33" is not an IP address'],
    [[1], 'Cannot set trustProxy to "1": it must be true, false, a list of addresses or a comma-separated string'],
    [{}, 'Cannot set trustProxy to "[object Object]": it must be true, false, a list of addresses'],
  ])('refuses %j', (value, message) => {
    expect(() => compileTrustProxy(value, ADDRESSED)).toThrow(ErrConfiguration)
    expect(() => compileTrustProxy(value, ADDRESSED)).toThrow(message)
  })

  it('tells a reader who wrote the boolean as a string to write the boolean', () => {
    expect(() => compileTrustProxy('true', ADDRESSED)).toThrow('Write trustProxy: true as a boolean, not a string')
  })

  // Where the runtime gives no peer address, a list could never match: only a boolean is taken.
  it.each([
    [1, 'Cannot set trustProxy to "1": a hop count cannot tell a proxy from a client'],
    [
      'loopback',
      'Cannot set trustProxy to a list of addresses on the fetch application: the runtime does not say which address a request came from',
    ],
    [
      ['10.0.0.1'],
      'Cannot set trustProxy to a list of addresses on the fetch application: the runtime does not say which address a request came from',
    ],
    [{}, 'Cannot set trustProxy to "[object Object]": it must be true or false'],
  ])('refuses %j where the runtime gives no peer address, offering true', (value, first) => {
    let message = ''
    try {
      compileTrustProxy(value, { name: 'fetch application', peerAddress: false })
    } catch (err) {
      message = (err as Error).message
    }

    expect(message.split('\n')[0]).toBe(first)
    expect(message).toContain('Write trustProxy: true when only trusted proxies can reach the application')
    expect(message.includes("Name the proxy's addresses")).toBe(false)
  })
})

describe('clientAddress', () => {
  function client(trustProxy: unknown, peer: string | undefined, header: string | undefined): string | undefined {
    return clientAddress(peer, header, compileTrustProxy(trustProxy, ADDRESSED))
  }

  it('gives the peer when no proxy is trusted', () => {
    expect(client(undefined, '10.0.0.1', '203.0.113.7')).toBe('10.0.0.1')
  })

  it('gives the peer when it is not a listed proxy, whatever it forwards', () => {
    expect(client('10.0.0.0/8', '198.51.100.9', '203.0.113.7')).toBe('198.51.100.9')
  })

  it('gives the nearest address that is not a listed proxy, not one the client wrote', () => {
    expect(client('10.0.0.0/8', '10.0.0.1', '6.6.6.6, 203.0.113.7, 10.0.0.2')).toBe('203.0.113.7')
  })

  it('gives the first entry when every address is a listed proxy', () => {
    expect(client('10.0.0.0/8', '10.0.0.1', '10.0.0.3, 10.0.0.2')).toBe('10.0.0.3')
  })

  it('gives the last entry under true, not one the client wrote', () => {
    expect(client(true, '10.0.0.1', '6.6.6.6, 10.0.0.2, 203.0.113.7')).toBe('203.0.113.7')
    expect(client(true, undefined, '6.6.6.6, 10.0.0.2, 203.0.113.7')).toBe('203.0.113.7')
  })

  it.each([undefined, '', ' , ', '6.6.6.6, '])(
    'gives the peer under true when the last entry is missing or empty: %j',
    header => {
      expect(client(true, '10.0.0.1', header)).toBe('10.0.0.1')
    },
  )

  // `[10.0.0.2]` read as the address inside would count as a listed proxy, and the walk would go on past it.
  it.each(['unknown', '_hidden', 'unknown:4711', '[10.0.0.2]', '[a:b]:80', '[10.0.0.2:80]', '999.1.1.1:80'])(
    'gives an entry that is no address as the proxy sent it: %s',
    entry => {
      expect(client('10.0.0.0/8', '10.0.0.1', `6.6.6.6, ${entry}`)).toBe(entry)
    },
  )

  it('trusts no header under a list when the peer is unknown', () => {
    expect(client('10.0.0.0/8', undefined, '203.0.113.7')).toBe(undefined)
  })

  it('skips an empty entry under a list', () => {
    expect(client('10.0.0.0/8', '10.0.0.1', '203.0.113.7, , 10.0.0.2')).toBe('203.0.113.7')
  })

  it('gives no address when neither the peer nor a header says', () => {
    expect(client(true, undefined, undefined)).toBe(undefined)
  })

  it.each([
    ['203.0.113.7:4711', '203.0.113.7'],
    ['[2001:db8::1]:4711', '2001:db8::1'],
    ['[2001:db8::1]', '2001:db8::1'],
    ['2001:db8::1', '2001:db8::1'],
  ])('gives the address of %s without its port', (entry, address) => {
    expect(client(true, '10.0.0.1', entry)).toBe(address)
  })

  it('recognizes a listed proxy written with a port', () => {
    expect(client('10.0.0.0/8', '10.0.0.1', '203.0.113.7:4711, 10.0.0.2:80')).toBe('203.0.113.7')
  })
})

describe('forwardedAddresses', () => {
  function chain(trustProxy: unknown, peer: string | undefined, header: string | undefined): string[] {
    return forwardedAddresses(peer, header, trusts(trustProxy))
  }

  it('lists the peer, then the addresses up to the first that is not a listed proxy', () => {
    expect(chain('10.0.0.0/8', '10.0.0.1', '6.6.6.6, 203.0.113.7, 10.0.0.2')).toEqual([
      '10.0.0.1',
      '10.0.0.2',
      '203.0.113.7',
    ])
  })

  it('lists the peer alone when it is not a listed proxy', () => {
    expect(chain('10.0.0.0/8', '198.51.100.9', '203.0.113.7')).toEqual(['198.51.100.9'])
  })

  it('lists every address under true, nearest first', () => {
    expect(chain(true, '10.0.0.1', '6.6.6.6, 203.0.113.7')).toEqual(['10.0.0.1', '203.0.113.7', '6.6.6.6'])
  })

  it('lists the peer alone without a header', () => {
    expect(chain(true, '10.0.0.1', undefined)).toEqual(['10.0.0.1'])
  })

  it('leaves out a peer nobody knows', () => {
    expect(chain(true, undefined, '203.0.113.7')).toEqual(['203.0.113.7'])
    expect(chain('10.0.0.0/8', undefined, '203.0.113.7')).toEqual([])
  })

  it('skips empty entries and removes ports', () => {
    expect(chain('10.0.0.0/8', '10.0.0.1', '203.0.113.7:4711, , 10.0.0.2:80')).toEqual([
      '10.0.0.1',
      '10.0.0.2',
      '203.0.113.7',
    ])
  })
})
