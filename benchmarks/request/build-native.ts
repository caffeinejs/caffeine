import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'

import { nativeServers } from './native.js'

for (const { name, toolchain, source, versionArgs, buildArgs, builtPath } of nativeServers) {
  // A failed or skipped build must never leave an old binary to measure.
  await rm(builtPath, { force: true })

  const version = spawnSync(toolchain, versionArgs, { cwd: source, stdio: 'inherit' })
  if ((version.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
    if (process.env.CI === 'true') {
      throw new Error(`Cannot build "${name}": "${toolchain}" is not on PATH`)
    }
    console.log(`Skipping ${name}: "${toolchain}" is not on PATH`)
    continue
  }

  const build = spawnSync(toolchain, buildArgs, { cwd: source, stdio: 'inherit' })
  if (build.error) {
    throw new Error(`Cannot build "${name}": ${build.error.message}`, { cause: build.error })
  }
  if (build.status !== 0) {
    const outcome = build.signal ? `was stopped by ${build.signal}` : `exited with code ${build.status}`
    throw new Error(`Cannot build "${name}": "${toolchain}" ${outcome}`)
  }
  // The benchmark takes a missing binary for a missing toolchain and skips the server, on CI too.
  if (!existsSync(builtPath)) {
    throw new Error(`Cannot build "${name}": "${toolchain}" did not write ${builtPath}`)
  }
}
