#!/usr/bin/env node
import type { Options } from './model.js'
import { parseArgs } from 'node:util'
import { resolve } from 'node:path'
import { readConfig } from './config.js'
import { prepare } from './library.js'
import { build } from './generate.js'

const repeated = {
  type: 'string',
  multiple: true,
  default: [] as string[],
} as const
const {
  positionals,
  values: { backend, header, config, source, link, span, include },
} = parseArgs({
  allowPositionals: true,
  options: {
    backend: { type: 'string' },
    header: { type: 'string' },
    config: { type: 'string' },
    source: repeated,
    link: repeated,
    span: repeated,
    include: repeated,
  },
})
if (!header && (source.length || span.length || link.length || include.length))
  throw Error('Custom build options require --header')
const [dir, ...names] = positionals
if (header && !dir) throw Error('Specify an output directory for --header')
const selected = names.length ? [...new Set(names)] : undefined
let libraries: Options[]
if (header) {
  if (config || dir === 'generate')
    throw Error('Use either --header or a configuration')
  libraries = [
    {
      headers: [header],
      sources: source,
      link,
      spans: span,
      includeDirs: include,
      include: selected,
    },
  ]
} else {
  if (names.length > (dir === 'generate' ? 1 : 0))
    throw Error('Symbol selection requires --header')
  libraries = readConfig(process.cwd(), config)
  if (!libraries.length)
    throw Error('Expected bindgen.config.ts or --header <file>')
}
for (const library of libraries) {
  const base = resolve(
    dir === 'generate' ? (names[0] ?? 'build') : (dir ?? 'build'),
  )
  const out = libraries.length > 1 ? resolve(base, library.name!) : base
  if (backend !== undefined) {
    if (backend !== 'node-api' && backend !== 'wasm')
      throw Error('Unsupported backend')
    library.backend = backend
  }
  const count = build(prepare(library), out)
  console.log('Generated ' + count + ' bindings in ' + out)
}
