import { execFileSync } from 'node:child_process'
import { copyFileSync, writeFileSync } from 'node:fs'
import type { prepare } from './library.js'
import type { Binding, Numeric } from './model.js'
import type { Size } from './plugin.js'
import { inputs } from './model.js'
import { constraints } from './checks.js'

const storage: Record<Numeric, string> = {
  Float32: 'float',
  Float64: 'double',
  Int32: 'int32_t',
  Uint32: 'uint32_t',
  BigInt64: 'int64_t',
  BigUint64: 'uint64_t',
  Uint8: 'uint8_t',
}

// Keep validation in C so both backends enforce the same symbolic spans.
function wrapper(fn: Binding) {
  const { name, result, args } = fn
  if (
    result === 'string' ||
    fn.owner?.out !== undefined ||
    args.some(
      (a) =>
        ['context', 'struct', 'string', 'callback'].includes(a.role) ||
        a.output === 'handle' ||
        a.output === 'string',
    )
  )
    throw Error(name + ': unsupported Wasm signature')
  const params = ['void *destination']
  for (const a of args) {
    params.push(
      (a.complex ? `const ${a.complex} *` : a.c + ' ') + a.local,
    )
    if (a.array) params.push('size_t ' + a.local + 'Len')
  }
  const values = args.map((a) => (a.complex ? '*' : '') + a.local)
  const call = name + '(' + values.join(',') + ')'
  const target =
    result === 'void'
      ? ''
      : result === 'handle'
        ? '*(void **)destination = '
        : '*(' + storage[result] + '*)destination = '
  const release = fn.owner
    ? `EMSCRIPTEN_KEEPALIVE void bg_release_${name}(void *p){ ${fn.owner.destroy}(p); }`
    : ''
  return `${release}
EMSCRIPTEN_KEEPALIVE int bg_${name}(${params.join(',')}) {
 ${constraints(fn)
   .map((c) => 'if (!(' + c + ')) return 0;')
   .join('\n')}
 ${target}${call};
 return 1;
}`
}

// Emit transfer sizes from the same validated rules as the C guards.
// A smaller length is also passed to C, so its checks remain authoritative.
function transfers(fn: Binding) {
  const visible = inputs(fn)
  function slot(id: string) {
    const i = visible.findIndex((a) => a.id === id)
    if (i < 0) throw Error(fn.name + ': unknown input ' + id)
    const expr = `v[${i}]`
    return visible[i].ts === 'bigint' ? `Number(${expr})` : expr
  }
  function size(s: Size): string {
    if (typeof s === 'number') return String(s)
    if (typeof s === 'string') return slot(s)
    if ('read' in s) {
      const source = visible.find((a) => a.id === s.read)
      if (source?.extent?.overwrite)
        throw Error(fn.name + ': size pointer must be readable')
      return `Number(${slot(s.read)}?.[0])`
    }
    if ('when' in s)
      return `(${slot(s.when)}===${JSON.stringify(s.equals)}?${size(s.then)}:${size(s.otherwise)})`
    if ('divide' in s) return `Math.floor(${size(s.divide[0])}/${s.divide[1]})`
    if ('max' in s) return `Math.max(${s.max.map(size).join(',')})`
    if ('min' in s) return `Math.min(${s.min.map(size).join(',')})`
    return (
      '(' +
      ('add' in s
        ? s.add.map(size).join('+')
        : s.multiply.map(size).join('*')) +
      ')'
    )
  }
  const rules = fn.args
    .filter((a) => a.array)
    .map((a) => {
      const {
        count,
        width = 1,
        stride = width,
        components = 1,
        overwrite,
        values,
      } = a.extent!
      const n = size(count),
        w = size(width),
        step = size(stride)
      const span = step === w ? `${n}*${w}` : `((${n}-1)*${step}+${w})`
      const length = `length:v=>${span}*${components}`
      if (!overwrite) return `{${length}}`
      if (a.role !== 'w' || values)
        throw Error(fn.name + ': invalid overwrite rule for ' + a.id)
      // Keep the original contents of gaps between blocks.
      let omit = step === w ? 'true' : `(${n}===1||${step}===${w})`
      if (overwrite === 'onSuccess') {
        if (fn.result !== 'Int32')
          throw Error(fn.name + ': expected int status')
      } else if (overwrite !== true) {
        if (
          !visible.some(
            (x) => x.id === overwrite.zero && ['r', 'i', 'u'].includes(x.role),
          )
        )
          throw Error(fn.name + ': expected a numeric overwrite condition')
        omit += `&&${slot(overwrite.zero)}===0`
      }
      return `{${length},omit:v=>${omit},onSuccess:${overwrite === 'onSuccess'}}`
    })
  return '[' + rules.join(',') + ']'
}

export function buildWasm(
  plan: ReturnType<typeof prepare>,
  file: (name: string) => string,
  api: Binding[],
) {
  const c =
    plan.headers +
    `
#include <emscripten/emscripten.h>
#include <limits.h>
#include <stdint.h>
static int in_range(const int *data, size_t count, int min, int max) {
  for (size_t i=0; i<count; ++i) if(data[i]<min || data[i]>max) return 0;
  return 1;
}
` +
    api.map(wrapper).join('\n')
  writeFileSync(file('bindings.c'), c)
  execFileSync(
    plan.compiler,
    [
      '-std=c11',
      '-O3',
      '-Werror=incompatible-pointer-types',
      ...plan.include,
      file('bindings.c'),
      ...plan.source,
      ...plan.link,
      '--no-entry',
      '-sMODULARIZE',
      '-sEXPORT_ES6',
      '-sSINGLE_FILE',
      '-sALLOW_MEMORY_GROWTH',
      '-sSTACK_SIZE=2097152',
      '-sEXPORTED_FUNCTIONS=_malloc,_free',
      '-sEXPORTED_RUNTIME_METHODS=HEAPU8',
      '-sENVIRONMENT=web,worker',
      '-o',
      file('module.mjs'),
    ],
    { stdio: 'inherit' },
  )
  copyFileSync(
    new URL('./wasm-runtime.js', import.meta.url),
    file('runtime.js'),
  )
  return (
    `import $init from './module.mjs'
import {bind as $bind} from './runtime.js'
const $wasm=await $init()
` +
    api
      .map((fn) => {
        const { name, args, result, owner } = fn
        const params = args.map(
          ({
            id,
            role,
            array,
            complex,
            fixed,
            output,
            values,
            minimum,
            handle,
          }) => ({
            id,
            role,
            array,
            complex,
            fixed,
            output,
            values,
            minimum,
            handle,
          }),
        )
        return (
          'export const ' +
          name +
          '=$bind($wasm,' +
          JSON.stringify({ name, args: params, result, owner }) +
          ',' +
          transfers(fn) +
          ')\n'
        )
      })
      .join('')
  )
}
