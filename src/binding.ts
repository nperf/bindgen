import { validateAsync } from './async.js'
import { callback } from './callbacks.js'
import type { Binding, Argument, Role, Numeric, Declarations } from './model.js'
import type { CFunction, FunctionRule } from './plugin.js'
// C permits names that cannot be bindings in an ES module.
const reserved = new Set(
  (
    'arguments await break case catch class const continue debugger default delete do ' +
    'else enum eval export extends false finally for function if implements import in ' +
    'instanceof interface let new null package private protected public return static ' +
    'super switch this throw true try typeof var void while with yield'
  ).split(' '),
)

function numericType(
  c: string,
  aliases: Map<string, string>,
  wasm32: boolean,
): Numeric | undefined {
  const base = c
    .replace(/\b(const|restrict|__restrict)\b/g, '')
    .trim()
    .replace(/\s*\*$/, '')
  const type = aliases.get(base) ?? base
  if (type === 'unsigned char' && c.includes('*')) return 'Uint8'
  if (type === 'float') return 'Float32'
  if (type === 'double') return 'Float64'
  if (type === 'int') return 'Int32'
  if (type === 'unsigned int') return 'Uint32'
  if (wasm32 && type === 'long') return 'Int32'
  if (wasm32 && type === 'unsigned long') return 'Uint32'
  if (type === 'long' || type === 'long long') return 'BigInt64'
  if (type === 'unsigned long' || type === 'unsigned long long')
    return 'BigUint64'
}

// C stores a complex number as its real part followed by its imaginary part.
function complexType(
  c: string,
  aliases: Map<string, string>,
): { c: string; element: Numeric } | undefined {
  const base = c.replace(/\bconst\b/g, '').trim()
  const type = (aliases.get(base) ?? base).replace(/\bconst\b/g, '').trim()
  if (type === '_Complex float') return { c: base, element: 'Float32' }
  if (type === '_Complex double') return { c: base, element: 'Float64' }
}

const roles: Partial<Record<Numeric, Role>> = {
  Int32: 'i',
  Uint32: 'u',
  BigInt64: 'big',
  BigUint64: 'ubig',
}

export function bind(
  fn: CFunction,
  ast: Declarations,
  rule: FunctionRule = {},
  wasm32 = false,
): Binding {
  const { name, signature, returns, documentation, location } = fn
  function fail(reason: string): never {
    throw Error(name + ': ' + reason)
  }
  if (reserved.has(name) || name === 'createRequire')
    fail('cannot export this name as an ES module binding')
  const owner = [...(ast.handles?.values() ?? [])].find(
    (h) => h.create === name,
  )
  const nativeResult = ast.enums.has(returns)
    ? 'Int32'
    : numericType(returns, ast.aliases, wasm32)
  const result = owner
    ? 'handle'
    : returns === 'void'
      ? 'void'
      : returns === 'const char *'
        ? 'string'
        : rule.numberResult && nativeResult
          ? 'Float64'
          : nativeResult
  if (
    !result ||
    (!owner && returns.includes('*') && result !== 'string') ||
    signature.includes('(*(')
  )
    fail('unsupported return type ' + returns)
  const callbacks = Object.values(rule.parameters ?? {}).flatMap((p) =>
    p.callback ? [p.callback] : [],
  )
  if (callbacks.length > 1) fail('only one callback per function is supported')
  const context = callbacks[0]?.context
  if (
    context !== undefined &&
    !fn.parameters.some((p) => p.name === context && p.type === 'void *')
  )
    fail('missing void * callback context')
  const args = fn.parameters.map(({ name: original, type: c }, i): Argument => {
    const policy = Object.hasOwn(rule.parameters ?? {}, original)
      ? rule.parameters![original]
      : undefined
    const id = policy?.name ?? original
    if (!/^[a-zA-Z_$][\w$]*$/.test(id)) fail('invalid parameter name ' + id)
    const param = reserved.has(id) ? '_' + id : id
    const native = numericType(c, ast.aliases, wasm32)
    if (
      policy?.element &&
      (c.split('*').length !== 2 || (native && native !== policy.element))
    )
      fail('incompatible buffer element for ' + original)
    const type = policy?.element ?? native
    const complex = complexType(c, ast.aliases)
    const handle = ast.handles?.get(c)
    const fields = ast.records.get(c)
    const enumType = ast.enums.get(c.replace(/^const /, ''))
    const values = policy?.values ?? enumType
    if (
      values &&
      (c.includes('*') ||
        !(
          enumType ||
          type === 'Int32' ||
          c === 'char' ||
          /^(const )?enum /.test(c)
        ))
    )
      fail('invalid allowed values for ' + original)
    let role: Role,
      array: Numeric | null = null,
      ts = 'number'
    const cb = policy?.callback && callback(c, policy.callback, ast)
    const owned = owner?.out === original
    let output: Argument['output']
    if (
      [
        cb,
        policy?.out,
        policy?.fixed !== undefined,
        original === context,
        owned,
      ].filter(Boolean).length > 1
    )
      fail('conflicting parameter rules for ' + original)
    if (owned) {
      role = 'output'
      output = 'handle'
      ts = 'Bindgen_' + owner!.type
    } else if (policy?.out) {
      role = 'output'
      if (c === 'const char **') {
        output = 'string'
        ts = 'string | null'
      } else if (
        native &&
        c.endsWith('*') &&
        !c.includes('const') &&
        !policy.element
      ) {
        output = native
        ts = native.startsWith('Big') ? 'bigint' : 'number'
      } else fail('unsupported output pointer ' + c)
    } else if (policy?.fixed !== undefined) {
      const v = policy.fixed
      if (
        v === null
          ? !c.endsWith('*') || handle
          : native !== 'Int32' ||
            c.includes('*') ||
            !Number.isInteger(v) ||
            v < -2147483648 ||
            v > 2147483647
      )
        fail('invalid fixed argument ' + original)
      role = 'fixed'
    } else if (cb) {
      role = 'callback'
      ts = cb.ts
    } else if (original === context) {
      role = 'context'
    } else if (handle) {
      role = 'handle'
      ts = 'Bindgen_' + handle.type
    } else if (fields) {
      role = 'struct'
      ts = '{ ' + fields.map((f) => f.name + ': number').join(', ') + ' }'
    } else if (complex) {
      array = complex.element
      role = 'v'
      ts = array + 'Array'
    } else if (type && c.includes('*')) {
      array = type
      role = /\bconst\b/.test(c.split('*')[0]) ? 'v' : 'w'
      ts = array + 'Array'
    } else if (values) {
      const char = c === 'char'
      if (
        !values.length ||
        values.some((v) =>
          char
            ? typeof v !== 'string' || !/^[ -~]$/.test(v)
            : typeof v !== 'number' ||
              !Number.isInteger(v) ||
              v < -2147483648 ||
              v > 2147483647,
        )
      )
        fail('invalid allowed values for ' + id)
      role = char ? 'c' : 'e'
      ts = values.map((v) => JSON.stringify(v)).join(' | ')
    } else if (type) {
      role = roles[type] ?? 'r'
      if (type.startsWith('Big')) ts = 'bigint'
    } else if (c === 'const char *') {
      role = 'string'
      ts = 'string'
    } else fail('unsupported parameter ' + original + ' of type ' + c)
    const minimum = role === 'i' ? policy?.min : undefined
    if (minimum !== undefined && !Number.isSafeInteger(minimum))
      fail('invalid minimum')
    return {
      id,
      param,
      c,
      role,
      fields,
      handle,
      callback: cb,
      fixed: policy?.fixed,
      output,
      direction: output ? 'out' : role === 'w' ? 'inout' : 'in',
      array,
      complex: complex?.c,
      ts,
      local: 'arg' + i,
      minimum,
      values,
      extent: complex
        ? { count: 1, components: 2 }
        : array && Object.hasOwn(rule.buffers ?? {}, id)
          ? rule.buffers![id]
          : undefined,
    }
  })
  if (callbacks.length && (owner || args.some((a) => a.array)))
    fail('callbacks cannot borrow typed arrays or create handles')
  if (
    args.some(
      (a) =>
        a.output &&
        a.output !== 'handle' &&
        (owner || ['result', '__proto__'].includes(a.id)),
    )
  )
    fail('invalid output name or combination with owned handle')
  if (new Set(args.map((a) => a.param)).size !== args.length)
    fail('parameter name collision')
  for (const key of Object.keys(rule.parameters ?? {}))
    if (!fn.parameters.some((p) => p.name === key))
      fail('unknown parameter ' + key)
  for (const key of Object.keys(rule.buffers ?? {}))
    if (!args.some((a) => a.array && !a.complex && a.id === key))
      fail('unknown buffer ' + key)
  const binding: Binding = {
    name,
    family: rule.family,
    result,
    documentation,
    owner,
    args,
    signature,
    location,
    predicates: rule.predicates,
    comparisons: rule.comparisons,
  }
  const cb = args.find((a) => a.callback)?.callback
  if (cb?.async) validateAsync(binding, cb, ast)
  return binding
}
