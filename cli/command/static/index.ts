import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

import { errMessage } from '../../err_message.gen.js'

const usage = [
  'Usage: caffeine static build --root DIR [--exclude GLOB]... [--cwd PROJECT]',
  '       caffeine static verify --root DIR [--cwd PROJECT]',
].join('\n')

export async function run(args: string[]): Promise<number> {
  let parsed
  try {
    parsed = parseArgs({
      args,
      options: { root: { type: 'string' }, cwd: { type: 'string' }, exclude: { type: 'string', multiple: true } },
      allowPositionals: true,
    })
  } catch {
    console.error(usage)
    return 2
  }

  const { positionals, values } = parsed
  const [command] = positionals
  if (
    positionals.length !== 1 ||
    (command !== 'build' && command !== 'verify') ||
    !values.root ||
    (command === 'verify' && values.exclude !== undefined)
  ) {
    console.error(usage)
    return 2
  }

  const cwd = resolve(values.cwd ?? '.')
  let entry: string
  try {
    entry = Bun.resolveSync('@caffeinejs/static/build', cwd)
  } catch {
    console.error(
      errMessage(`Cannot resolve "@caffeinejs/static/build" from "${cwd}"`)
        .solutions('Install @caffeinejs/static in this project')
        .build(),
    )
    return 1
  }

  try {
    const { buildStatic, verifyStatic } = await import(pathToFileURL(entry).href)
    const root = resolve(cwd, values.root)
    const { files, variants, bytes } =
      command === 'build' ? await buildStatic({ root, exclude: values.exclude }) : await verifyStatic({ root })
    console.log(`${files} files, ${variants} variants, ${bytes} bytes`)
    return 0
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    return 1
  }
}
