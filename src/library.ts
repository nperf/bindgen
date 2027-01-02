import { inputs } from './model.js'
import type { Options } from './model.js'
import type { FunctionDescription, Plugin } from './plugin.js'
import { dirname, resolve } from 'node:path'
import { declarations, declaration } from './headers.js'
import { bind } from './binding.js'
import { project } from './facade.js'
import { ownership } from './handles.js'
import { spans, constraints } from './checks.js'
import { defineLibrary } from './config.js'

export const mac = process.platform === 'darwin'
export const cc = process.env.CLANG || (mac ? '/usr/bin/clang' : 'clang')

export function prepare(config: Options) {
  defineLibrary(config)
  const { root = process.cwd(), plugins = [] } = config
  const options = [...plugins, config]
  const libraries = options.flatMap((o) => o.link ?? [])
  // Darwin's linker rescans archives automatically. Other linkers may need
  // repeated entries to resolve dependencies between static libraries.
  const wasm = config.backend === 'wasm'
  if (wasm && options.some((o) => o.frameworks?.length))
    throw Error('Wasm does not support frameworks')
  const linkOrder = mac && !wasm ? [...new Set(libraries)] : libraries
  const paths = config.headers.map((h) => resolve(root, h))
  const headers =
    paths.map((h) => '#include ' + JSON.stringify(h)).join('\n') + '\n'
  return {
    config,
    compiler: wasm ? process.env.EMCC || 'emcc' : cc,
    paths,
    headers: headers + plugins.map((p) => p.preamble ?? '').join('\n') + '\n',
    source: (config.sources ?? []).map((s) => resolve(root, s)),
    include: [
      ...options
        .flatMap((o) => o.includeDirs ?? [])
        .map((d) => '-I' + resolve(root, d)),
      ...options.flatMap((o) => o.defines ?? []).map((d) => '-D' + d),
      wasm
        ? '-msimd128'
        : '-I' +
          (process.env.NODE_INCLUDE ||
            resolve(dirname(process.execPath), '../include/node')),
    ],
    link: [
      ...options
        .flatMap((o) => o.libraryDirs ?? [])
        .map((d) => '-L' + resolve(root, d)),
      ...options
        .flatMap((o) => o.frameworks ?? [])
        .flatMap((f) => ['-framework', f]),
      ...linkOrder.map((l) => '-l' + l),
    ],
  }
}

function select(names: string[], patterns?: string[]) {
  if (!patterns?.length) return names
  return [
    ...new Set(
      patterns.flatMap((pattern) => {
        const matches = pattern.endsWith('*')
          ? names.filter((n) => n.startsWith(pattern.slice(0, -1)))
          : [pattern]
        if (!matches.length) throw Error('No matches for ' + pattern)
        return matches
      }),
    ),
  ]
}

/** Names visible to Clang after includes, defines and conditional compilation. */
export function probeSymbols(plan: ReturnType<typeof prepare>) {
  return [
    ...declarations(plan.compiler, plan.include, plan.headers).functions.keys(),
  ]
}

export function analyze(
  plan: ReturnType<typeof prepare>,
  editor?: { content: string; fileName: string },
) {
  const { config, headers, include, paths } = plan
  // Put the editor buffer first so its Clang byte offsets stay relative to the file.
  const main = editor && paths.includes(editor.fileName)
  const others = main
    ? paths
        .filter((h) => h !== editor.fileName)
        .map((h) => '#include ' + JSON.stringify(h))
        .join('\n')
    : ''
  const ast = declarations(
    plan.compiler,
    main ? [...include, '-iquote', dirname(editor.fileName)] : include,
    main ? editor.content + '\n' + others + '\n' : headers,
  )

  ownership(ast, config.handles)
  const plugins = config.plugins ?? []
  const owners = new Map<string, Plugin>()
  const optional = new Set<string>()
  for (const plugin of plugins) {
    for (const symbol of plugin.optionalSymbols ?? []) optional.add(symbol)
    for (const symbol of [
      ...plugin.symbols,
      ...(plugin.optionalSymbols ?? []),
    ]) {
      if (owners.has(symbol)) throw Error('Multiple plugins claim ' + symbol)
      owners.set(symbol, plugin)
    }
  }
  const direct = [...ast.functions.values()]
    .filter(({ loc, storageClass, inline }) => {
      const from = (loc.expansionLoc ?? loc).includedFrom
      return (
        (main ? !from || from.file === '<stdin>' : from?.file === '<stdin>') &&
        (storageClass !== 'static' || inline)
      )
    })
    .map((f) => f.name)
  const names = select(
    owners.size ? [...owners.keys()] : direct,
    config.include,
  )
  const availability = { available: [] as string[], missing: [] as string[] }
  const descriptions: FunctionDescription[] = []
  for (const name of names) {
    if (optional.has(name) && !ast.functions.has(name)) {
      availability.missing.push(name)
      continue
    }
    const fn = declaration(ast, name)
    const rule = owners.get(name)?.describe?.(fn) ?? {}
    const binding = bind(fn, ast, rule, config.backend === 'wasm')
    availability.available.push(name)
    descriptions.push({ declaration: fn, rule, binding })
  }
  const api = descriptions.map((d) => d.binding)
  if (!api.length && !availability.missing.length)
    throw Error('No matching function declarations')
  spans(api, config.spans ?? [])
  // Validate symbolic references even for type-only consumers.
  for (const fn of api) constraints(fn)
  const extra = { js: '', types: '' }
  const facades: Record<string, typeof api> = {}
  const exports = new Set(api.map((f) => f.name))
  for (const plugin of plugins) {
    const selected = api.filter((f) => owners.get(f.name) === plugin)
    if (!selected.length) continue
    if (plugin.facade) {
      const { factory } = plugin.facade
      if (exports.has(factory) || factory === 'createRequire')
        throw Error('Duplicate factory ' + factory)
      exports.add(factory)
      const code = project(plugin.facade, selected)
      Object.assign(facades, code.abi)
      extra.js += code.js
      extra.types += code.types
    }
    if (!plugin.emit || config.generate?.convenience === false) continue
    const code = plugin.emit(selected)
    extra.js += code.js + '\n'
    extra.types += code.types + '\n'
  }
  return {
    api,
    descriptions,
    availability,
    facades,
    extra,
    handles: [...(ast.handles?.values() ?? [])],
  }
}

export function typescript(
  { api, extra, handles }: ReturnType<typeof analyze>,
  content?: string,
) {
  let text = handles
    .map(
      (h) =>
        'export interface Bindgen_' +
        h.type +
        ' { readonly __native: unique symbol }\n',
    )
    .join('')
  const mappings = []
  const bytes = Buffer.from(content ?? '')
  for (const fn of api) {
    const { name, args, result, location } = fn
    text +=
      '/** ' +
      (fn.documentation ? fn.documentation + '\n * ' : '') +
      fn.signature +
      ' */\nexport declare function '
    if (content && location?.offset != null && !location.includedFrom) {
      const start = bytes.subarray(0, location.offset).toString().length
      if (content.slice(start, start + name.length) === name)
        mappings.push([text.length, name.length, start, name.length, 0])
    }
    const outputs = args.filter((a) => a.output && a.output !== 'handle')
    const resultType = fn.owner
      ? 'Bindgen_' + fn.owner.type
      : result === 'void'
        ? 'void'
        : result === 'string'
          ? 'string | null'
          : result.startsWith('Big')
            ? 'bigint'
            : 'number'
    text +=
      name +
      '(' +
      inputs(fn)
        .map((a) => a.param + ': ' + a.ts)
        .join(', ') +
      '): ' +
      (args.some((a) => a.callback?.async)
        ? '{ readonly result: ' + resultType + '; cancel(): boolean }'
        : outputs.length
          ? '{ result: ' +
            resultType +
            '; ' +
            outputs.map((a) => a.id + ': ' + a.ts).join('; ') +
            ' }'
          : resultType) +
      ';\n'
  }
  return {
    text: text + extra.types || 'export {}\n',
    extension: '.ts',
    mappings,
  }
}
