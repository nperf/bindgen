import type { Options } from './model.js'
import { createHash, type Hash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs'
import { delimiter, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from './generate.js'
import { cc, mac, prepare, analyze } from './library.js'

// Static library code becomes part of the addon. A stable -l name says
// nothing about the bytes linked, or which -L directory supplied them.
function hashLibraries(hash: Hash, link: string[]) {
  const names = new Set(
    link.filter((s) => s.startsWith('-l')).map((s) => s.slice(2)),
  )
  if (!names.size) return
  const dirs = link.filter((s) => s.startsWith('-L')).map((s) => s.slice(2))
  const env = process.env.LIBRARY_PATH
  if (env) dirs.push(...env.split(delimiter))
  let defaults: string[] | undefined
  function compilerDirs() {
    if (!defaults) {
      const paths = execFileSync(cc, ['-print-search-dirs'], {
        encoding: 'utf8',
      }).match(/^libraries: =(.+)$/m)?.[1]
      defaults = paths?.split(delimiter) ?? []
      if (mac) defaults.push('/usr/local/lib', '/usr/lib')
    }
    return defaults
  }

  for (const name of names) {
    const files = name.startsWith(':')
      ? [name.slice(1)]
      : (mac ? ['.tbd', '.dylib', '.a'] : ['.so', '.a']).map(
          (suffix) => 'lib' + name + suffix,
        )
    const find = (paths: string[]) =>
      paths
        .flatMap((dir) => files.map((file) => join(dir, file)))
        .find(existsSync)
    const path = find(dirs) ?? find(compilerDirs())
    if (!path) continue
    hash.update(JSON.stringify([name, realpathSync(path)]))
    if (!path.endsWith('.a')) continue
    // Keep peak memory bounded even for large numerical libraries.
    const fd = openSync(path, 'r')
    try {
      const buffer = Buffer.allocUnsafe(64 * 1024)
      const archive = createHash('sha256')
      let n
      while ((n = readSync(fd, buffer)) > 0)
        archive.update(buffer.subarray(0, n))
      hash.update(archive.digest())
    } finally {
      closeSync(fd)
    }
  }
}

export function cachedModule(config: Options) {
  if (config.backend === 'wasm')
    throw Error('Use bindgen generate for Wasm bindings')
  const plan = prepare(config)
  // Functions in configuration objects are not JSON-serializable. Hash the
  // resolved plugin output, including helper source and binding constraints.
  const ir = config.plugins?.length ? analyze(plan) : undefined
  const hash = createHash('sha256')
  hash.update(
    JSON.stringify([
      plan,
      ir,
      process.platform,
      process.arch,
      process.versions.modules,
      cc,
    ]),
  )
  hash.update(execFileSync(cc, ['--version']))
  hashLibraries(hash, plan.link)
  const src = new URL('./', import.meta.url)
  for (const name of readdirSync(src).sort())
    if (/\.(js|h)$/.test(name)) hash.update(readFileSync(new URL(name, src)))
  // Preprocessing tracks transitive includes and changes in include resolution.
  hash.update(
    execFileSync(
      cc,
      ['-std=c11', ...plan.include, '-E', '-x', 'c', '-', ...plan.source],
      {
        input: plan.headers + readFileSync(new URL('native.h', src), 'utf8'),
        maxBuffer: 128 * 1024 * 1024,
      },
    ),
  )
  const root =
    process.env.BINDGEN_CACHE ??
    join(process.cwd(), 'node_modules/.cache/bindgen')
  const dir = join(root, hash.digest('hex'))
  const entry = join(dir, 'index.js')
  if (!existsSync(entry)) {
    mkdirSync(root, { recursive: true })
    const temp = mkdtempSync(join(root, '.build-'))
    try {
      build(plan, temp, ir)
      try {
        renameSync(temp, dir)
      } catch (error) {
        if (!existsSync(entry)) throw error
      }
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  }
  return pathToFileURL(entry).href
}
