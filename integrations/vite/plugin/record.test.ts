import type { Manifest } from 'vite'
import { describe, expect, it } from 'vitest'

import { recordOf } from './record.js'

const entries = { client: 'web/entry.js', styles: ['web/styles.css'] }

const manifest: Manifest = {
  'web/styles.css': { file: 'assets/styles.css', src: 'web/styles.css' },
  'web/entry.js': {
    file: 'assets/entry.js',
    src: 'web/entry.js',
    isEntry: true,
    imports: ['_form.js', '_button.js'],
    css: ['assets/entry.css'],
  },
  '_form.js': { file: 'assets/form.js', imports: ['_button.js'], css: ['assets/form.css'] },
  '_button.js': { file: 'assets/button.js', css: ['assets/button.css'] },
}

describe('recordOf', () => {
  it('lists the shared scripts to preload, a script after those it imports', () => {
    const record = recordOf(manifest, entries, '/')

    expect(record.scripts).toEqual(['/assets/entry.js'])
    expect(record.preloads).toEqual(['/assets/button.js', '/assets/form.js'])
  })

  it("lists the CSS components import, each once, after the application's", () => {
    const { styles } = recordOf(manifest, entries, '/')

    expect(styles).toEqual(['/assets/styles.css', '/assets/button.css', '/assets/form.css', '/assets/entry.css'])
  })

  it('lists a stylesheet two chunks share once, where the first needs it', () => {
    const shared: Manifest = {
      ...manifest,
      '_form.js': { file: 'assets/form.js', imports: ['_button.js'], css: ['assets/button.css', 'assets/form.css'] },
    }

    const { styles } = recordOf(shared, entries, '/')

    expect(styles).toEqual(['/assets/styles.css', '/assets/button.css', '/assets/form.css', '/assets/entry.css'])
  })

  it('leaves out what a page loads later', () => {
    const later: Manifest = {
      ...manifest,
      'web/entry.js': { ...manifest['web/entry.js']!, dynamicImports: ['web/later.js'] },
      'web/later.js': { file: 'assets/later.js', isDynamicEntry: true, css: ['assets/later.css'] },
    }

    const record = recordOf(later, entries, '/')

    expect(record.scripts).toEqual(['/assets/entry.js'])
    expect(record.preloads).toEqual(['/assets/button.js', '/assets/form.js'])
    expect(record.styles).toEqual(['/assets/styles.css', '/assets/button.css', '/assets/form.css', '/assets/entry.css'])
  })

  it('ends on chunks that import each other', () => {
    const cyclic: Manifest = {
      'web/entry.js': { file: 'assets/entry.js', isEntry: true, imports: ['_a.js'] },
      '_a.js': { file: 'assets/a.js', imports: ['_b.js'], css: ['assets/a.css'] },
      '_b.js': { file: 'assets/b.js', imports: ['_a.js'], css: ['assets/b.css'] },
    }

    const record = recordOf(cyclic, { client: 'web/entry.js', styles: [] }, '/')

    expect(record.preloads).toEqual(['/assets/b.js', '/assets/a.js'])
    expect(record.styles).toEqual(['/assets/b.css', '/assets/a.css'])
  })

  it('puts the base before every file', () => {
    expect(recordOf(manifest, entries, '/shop/')).toEqual({
      base: '/shop/',
      scripts: ['/shop/assets/entry.js'],
      preloads: ['/shop/assets/button.js', '/shop/assets/form.js'],
      styles: ['/shop/assets/styles.css', '/shop/assets/button.css', '/shop/assets/form.css', '/shop/assets/entry.css'],
    })
    expect(recordOf(manifest, entries, 'https://cdn.test/app/')).toEqual({
      base: 'https://cdn.test/app/',
      scripts: ['https://cdn.test/app/assets/entry.js'],
      preloads: ['https://cdn.test/app/assets/button.js', 'https://cdn.test/app/assets/form.js'],
      styles: [
        'https://cdn.test/app/assets/styles.css',
        'https://cdn.test/app/assets/button.css',
        'https://cdn.test/app/assets/form.css',
        'https://cdn.test/app/assets/entry.css',
      ],
    })
  })
})
