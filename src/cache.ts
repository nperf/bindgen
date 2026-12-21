import type { Options } from './model.js'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
} from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from './generate.js'
import { cc, prepare, analyze } from './library.js'

export function cachedModule(config: Options) {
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
