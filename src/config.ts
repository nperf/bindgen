import type { BuildOptions, Plugin } from './plugin.js'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { createRequire } from 'node:module'

export interface Library extends BuildOptions {
  name?: string
  headers: string[]
  sources?: string[]
  include?: string[]
  handles?: {
    type: string
    create: string
    destroy: string
    out?: string
    success?: number
  }[]
  spans?: string[]
  plugins?: Plugin[]
  backend?: 'node-api' | 'wasm'
  generate?: { convenience?: boolean }
}

export function defineLibrary(options: Library): Library {
  if (!Array.isArray(options?.headers) || !options.headers.length)
    throw Error('Expected at least one header')
  if (
    options.backend &&
    options.backend !== 'node-api' &&
    options.backend !== 'wasm'
  )
    throw Error('Unsupported backend')
  if (
    options.name &&
    !/^(?:@[a-z0-9_-]+\/)?[a-z0-9][a-z0-9_-]*$/.test(options.name)
  )
    throw Error('Invalid library name')
  return options
}

export function readConfig(root: string, file?: string) {
  const path = file
    ? resolve(file)
    : ['bindgen.config.ts', 'bindgen.config.js', 'bindgen.config.mjs']
        .map((name) => resolve(root, name))
        .find(existsSync)
  if (!path) return []
  const config = createRequire(import.meta.url)(path)
  const entries = [config.default ?? config].flat().map((entry) => ({
    ...defineLibrary(entry),
    root: dirname(path),
  }))
  if (
    entries.length > 1 &&
    (entries.some((e) => !e.name) ||
      new Set(entries.map((e) => e.name)).size !== entries.length)
  )
    throw Error('Expected a unique name for each library')
  return entries
}

export function forHeader(path: string, root: string) {
  const config = readConfig(root).find((entry) =>
    entry.headers.some((h) => resolve(entry.root, h) === path),
  )
  return config ?? { root: dirname(path), headers: [path] }
}
