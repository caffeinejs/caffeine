import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { watch } from 'node:fs'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

// The dev loop: build the site, serve it with Caffeine, and on every change under `site/` stop the server, build
// again and start it again. The build runs with BLOG_DEV=1, so each page polls `/build-id.txt` and reloads itself
// once the new build is up. Caffeine serves exactly what it serves in production: the negotiated `.html`/`.md`
// pairs and the precompressed variants.

async function main(): Promise<void> {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const site = join(root, 'site')

  let server: ChildProcess | undefined
  let builder: ChildProcess | undefined
  let debounce: NodeJS.Timeout | undefined
  let building = false
  let changedWhileBuilding = false
  let stopping = false

  // `signal` undefined: the child may already have received one, as Ctrl+C reaches the whole terminal group. It gets
  // three seconds to exit on its own before SIGTERM, which also covers a SIGINT sent to this process alone.
  async function stop(child: ChildProcess | undefined, signal: NodeJS.Signals | undefined): Promise<void> {
    if (child === undefined || child.exitCode !== null || child.signalCode !== null) {
      return
    }
    const exited = once(child, 'exit')
    if (signal !== undefined) {
      child.kill(signal)
    } else {
      const grace = setTimeout(() => child.kill('SIGTERM'), 3000)
      void exited.finally(() => clearTimeout(grace))
    }
    await exited
  }

  // In a process group of its own (`detached`), so a stop reaches npm, its shell, VitePress and the CLI at once:
  // npm alone would leave a running VitePress writing after this process exits.
  async function build(): Promise<boolean> {
    builder = spawn('npm', ['run', 'build:site'], {
      cwd: root,
      stdio: 'inherit',
      env: { ...process.env, BLOG_DEV: '1' },
      detached: true,
    })
    const [code] = (await once(builder, 'exit')) as [number | null]
    builder = undefined
    return code === 0
  }

  async function stopBuild(): Promise<void> {
    const child = builder
    if (child?.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
      return
    }
    const exited = once(child, 'exit')
    process.kill(-child.pid, 'SIGTERM')
    await exited
  }

  async function rebuild(): Promise<void> {
    if (building) {
      changedWhileBuilding = true
      return
    }
    building = true
    do {
      changedWhileBuilding = false
      // Stopped first: the build empties the output directory the running server reads from.
      await stop(server, 'SIGTERM')
      server = undefined
      if (stopping) {
        break
      }
      const built = await build()
      if (stopping) {
        break
      }
      if (built) {
        server = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], { cwd: root, stdio: 'inherit' })
      } else {
        console.error('[dev] the build failed: fix the error and save again')
      }
    } while (changedWhileBuilding && !stopping)
    building = false
  }

  const watcher = watch(site, { recursive: true }, (_event, file) => {
    const path = file?.split(sep).join('/')
    // The build writes its output, its cache, `.temp/` and the bundled config (`config.ts.timestamp-*.mjs`) under
    // `.vitepress/`: reacting to those would rebuild forever. The config and a theme there are source.
    if (
      stopping ||
      path === undefined ||
      /^\.vitepress\/(dist|cache|\.temp)(\/|$)/.test(path) ||
      /\.timestamp-[^/]*\.mjs$/.test(path)
    ) {
      return
    }
    clearTimeout(debounce)
    debounce = setTimeout(() => void rebuild(), 200)
  })

  async function shutdown(signal: NodeJS.Signals): Promise<void> {
    if (stopping) {
      return
    }
    stopping = true
    watcher.close()
    clearTimeout(debounce)
    // Ctrl+C sends SIGINT to every process in the terminal's group, the server included. A second signal is an order
    // to exit at once, so on SIGINT this first waits for it (see `stop`). The build is in a group of its own, which
    // the terminal's signal never reaches.
    const forward = signal === 'SIGINT' ? undefined : signal
    await Promise.all([stop(server, forward), stopBuild()])
  }

  // `on`, not `once`: `npm run dev` forwards Ctrl+C a second time, and a second SIGINT without a listener would
  // kill this process before the server has stopped.
  process.on('SIGINT', signal => void shutdown(signal))
  process.on('SIGTERM', signal => void shutdown(signal))

  await rebuild()
}

await main()
