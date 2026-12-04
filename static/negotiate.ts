import { posix } from 'node:path'

import {
  appendVary,
  ErrConfiguration,
  ErrHTTPNotAcceptable,
  mediaTypeEssence,
  selectMediaType,
  type IContext,
} from '@caffeinejs/http'
import { errMessage } from '@caffeinejs/std/err'

import { pathServed, type DotfilePolicy } from './manifest/manifest.js'
import { FileResponder, type PreparedFile } from './serve.js'

/** How a mount serves several representations of one resource at one URL, chosen by `Accept`. */
export interface Negotiation {
  /** Extensions of a resource's representations, preferred first, such as `['.html', '.md']`. At least two. */
  readonly extensions: readonly string[]
  /**
   * What a request whose `Accept` names none of them gets: the first representation, or `406` through the
   * application's error handler. Default `'preferred'`.
   */
  readonly unmatched?: 'preferred' | 'not-acceptable'
}

/** One resource's representations, at its path under the mount without the extension, such as `'docs/guide'`. */
export interface NegotiatedGroup {
  readonly path: string
  /** Whether `path` gets a URL of its own: the mount's rules serve it and it does not end in `.` or `..`. */
  readonly routed: boolean
  /** One per extension present, in `extensions` order: the first is preferred. */
  readonly representations: readonly { readonly type: string; readonly responder: FileResponder }[]
  readonly unmatched: 'preferred' | 'not-acceptable'
}

// A file extension: a leading dot, then no other dot and no separator.
const EXTENSION = /^\.[^./\\]+$/

/**
 * `negotiate` checked, its extensions lower-cased, or `undefined` when the mount does not negotiate.
 *
 * @throws ErrConfiguration for fewer than two extensions, an entry that is not a file extension, or one listed twice
 */
export function negotiationOf(root: string, negotiate: Negotiation | undefined): Required<Negotiation> | undefined {
  if (negotiate === undefined) {
    return undefined
  }

  const { extensions } = negotiate

  if (extensions.length < 2) {
    throw refusal(
      root,
      'negotiate.extensions lists fewer than two extensions',
      "List at least two extensions, preferred first, such as ['.html', '.md']",
    )
  }

  const lowered: string[] = []

  for (const entry of extensions) {
    if (!EXTENSION.test(entry)) {
      throw refusal(
        root,
        `negotiate.extensions holds "${entry}", which is not a file extension`,
        "Write each extension with its leading dot and no other dot, such as '.md'",
      )
    }

    const extension = entry.toLowerCase()

    if (lowered.includes(extension)) {
      throw refusal(root, `negotiate.extensions lists "${entry}" twice`, 'Remove the repeated extension')
    }

    lowered.push(extension)
  }

  return { extensions: lowered, unmatched: negotiate.unmatched ?? 'preferred' }
}

/**
 * The groups of at least two of `routed` that share a path but for one of the negotiated extensions, by that path.
 *
 * @throws ErrConfiguration when two files stand for one extension, or two of a group are served as one media type
 */
export function negotiatedGroups(
  root: string,
  routed: readonly PreparedFile[],
  negotiation: Required<Negotiation>,
  rules: { readonly dotfiles: DotfilePolicy; readonly exclude: readonly string[] },
): Map<string, NegotiatedGroup> {
  const { extensions } = negotiation
  const slots = new Map<string, Array<PreparedFile | undefined>>()

  for (const file of routed) {
    const ext = posix.extname(file.path)
    const slot = extensions.indexOf(ext.toLowerCase())

    if (ext === '' || slot === -1) {
      continue
    }

    // Cut by the extension as written: lower-casing can change its length.
    const stem = file.path.slice(0, file.path.length - ext.length)
    let held = slots.get(stem)

    if (held === undefined) {
      held = []
      slots.set(stem, held)
    }

    const first = held[slot]
    if (first !== undefined) {
      throw refusal(
        root,
        `"${first.path}" and "${file.path}" both stand for "${extensions[slot]}" in negotiate.extensions`,
        'Rename or exclude one of the two files',
      )
    }

    held[slot] = file
  }

  const groups = new Map<string, NegotiatedGroup>()

  for (const [stem, held] of slots) {
    const files = held.filter(file => file !== undefined)

    if (files.length < 2) {
      continue
    }

    const representations = files.map(file => ({
      type: mediaTypeEssence(file.identity.headers['content-type']!),
      responder: new FileResponder(file, 'route'),
    }))

    for (const [i, { type }] of representations.entries()) {
      const other = representations.findIndex(representation => representation.type === type)

      if (other !== i) {
        throw refusal(
          root,
          `"${files[other]!.path}" and "${files[i]!.path}" are both served as "${type}", which Accept cannot tell apart`,
          'Remove one of their extensions from negotiate.extensions',
          'Rename or exclude one of the two files',
        )
      }
    }

    groups.set(stem, {
      path: stem,
      routed: !['', '.', '..'].includes(posix.basename(stem)) && pathServed(stem, rules) === 'serve',
      representations,
      unmatched: negotiation.unmatched,
    })
  }

  return groups
}

/** The group `file` is a representation of, if any. */
export function groupOf(groups: ReadonlyMap<string, NegotiatedGroup>, file: PreparedFile): NegotiatedGroup | undefined {
  const ext = posix.extname(file.path)
  const group = groups.get(file.path.slice(0, file.path.length - ext.length))

  return group?.representations.some(({ responder }) => responder.file === file) === true ? group : undefined
}

/**
 * The responder of the representation the request's `Accept` prefers, `Accept` named in `Vary` first.
 *
 * @throws ErrHTTPNotAcceptable when `Accept` names none of them and the group answers that with `406`
 */
export function negotiated(ctx: IContext, group: NegotiatedGroup): FileResponder {
  appendVary(ctx, ['Accept'])

  const { representations } = group
  const type = selectMediaType(
    ctx.req.header('accept'),
    representations.map(representation => representation.type),
  )

  if (type === undefined) {
    if (group.unmatched === 'preferred') {
      return representations[0]!.responder
    }

    throw new ErrHTTPNotAcceptable()
  }

  return representations.find(representation => representation.type === type)!.responder
}

function refusal(root: string, problem: string, ...solutions: string[]): ErrConfiguration {
  return new ErrConfiguration(
    errMessage(`Cannot serve "${root}": ${problem}`)
      .solutions(...solutions)
      .reference('@caffeinejs/http', ErrConfiguration)
      .build(),
  )
}
