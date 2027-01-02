import { reserved } from './binding.js'
import { inputs, type Binding } from './model.js'
import type { Facade } from './plugin.js'

function identifier(name: string) {
  if (
    !/^[A-Za-z_]\w*$/.test(name) ||
    name === '__proto__' ||
    reserved.has(name)
  )
    throw Error('Invalid facade identifier ' + name)
  return name
}

// Generate all three views from one projection. The underlying native bindings
// keep their original ABI, including validation and ownership checks.
export function project(facade: Facade, functions: Binding[]) {
  const factory = identifier(facade.factory)
  const groups = new Map<
    string,
    { api: Binding[]; js: string[]; types: string[] }
  >()
  let context: string | undefined
  let check = false
  for (const fn of functions) {
    const spec = facade.map(fn)
    const group = identifier(spec.group)
    const name = identifier(spec.name)
    if (!groups.has(group)) groups.set(group, { api: [], js: [], types: [] })
    const target = groups.get(group)!
    function fail(message: string): never {
      throw Error(fn.name + ': ' + message)
    }
    if (target.api.some((f) => f.name === name))
      fail('duplicate public name ' + group + '.' + name)
    if (fn.owner || fn.args.some((a) => a.callback?.async))
      fail('cannot project ownership or async results')
    const visible = inputs(fn)
    const hidden = visible.find((a) => a.id === spec.context)
    if (spec.context !== undefined) {
      if (
        !hidden?.handle ||
        hidden.role !== 'handle' ||
        fn.name === hidden.handle.destroy
      )
        fail('expected a borrowed context handle')
      if (context && context !== hidden.ts) fail('incompatible context types')
      context = hidden.ts
    }
    const args = visible.filter((a) => a !== hidden)
    const outputs = fn.args.filter((a) => a.output)
    const returns = spec.returns ?? 'result'
    if (
      returns !== 'result' &&
      returns !== 'void' &&
      (typeof returns !== 'object' || !returns)
    )
      fail('invalid return mapping')
    const out =
      typeof returns === 'object'
        ? outputs.find((a) => a.id === returns.out)
        : undefined
    if (
      outputs.length !== (out ? 1 : 0) ||
      (typeof returns === 'object' && !out)
    )
      fail('expected exactly the mapped scalar output')
    const result = out ? out.output! : returns === 'void' ? 'void' : fn.result
    const ret =
      result === 'void'
        ? 'void'
        : result === 'string'
          ? 'string | null'
          : result.startsWith('Big')
            ? 'bigint'
            : 'number'
    const params = args.map((a) => a.param + ': ' + a.ts).join(', ')
    const signature = name + '(' + params + '): ' + ret
    target.api.push({ ...fn, name, args, result, signature })
    target.types.push(signature + ';')
    // Keep hot paths fixed-arity and independent of user parameter names.
    const parameters = args.map((_, i) => '$' + i)
    const call = [...parameters]
    if (hidden) call.splice(visible.indexOf(hidden), 0, '$context()')
    const body = [
      'if (arguments.length !== ' +
        args.length +
        ') throw new TypeError("Wrong arity")',
      'const $value = ' + fn.name + '(' + call.join(', ') + ')',
    ]
    const code = out ? '$value.result' : '$value'
    if (spec.error !== undefined) {
      if (!['Int32', 'Uint32'].includes(fn.result))
        fail('expected integer status')
      let test = ' !== 0'
      if (spec.error !== 'nonzero') {
        if (!Number.isSafeInteger(spec.error.atMost))
          fail('invalid status limit')
        test = ' <= ' + spec.error.atMost
      }
      check = true
      body.push('if (' + code + test + ') $check(' + code + ')')
    }
    if (result !== 'void')
      body.push('return $value' + (out ? '.' + out.id : ''))
    target.js.push(
      name + '(' + parameters.join(', ') + ') { ' + body.join('; ') + ' }',
    )
  }
  const params = [
    ...(context ? [['$context', '() => ' + context]] : []),
    ...(check ? [['$check', '(status: number) => void']] : []),
  ]
  const js = [],
    types = []
  const abi: Record<string, Binding[]> = {}
  for (const [group, data] of groups) {
    js.push(group + ': {\n' + data.js.join(',\n') + '\n}')
    types.push(group + ': {\n' + data.types.join('\n') + '\n};')
    abi[factory + '.' + group + '.json'] = data.api
  }
  return {
    abi,
    js:
      'export function ' +
      factory +
      '(' +
      params.map((p) => p[0]).join(', ') +
      ') { return {\n' +
      js.join(',\n') +
      '\n} }\n',
    types:
      'export declare function ' +
      factory +
      '(' +
      params.map((p) => p.join(': ')).join(', ') +
      '): {\n' +
      types.join('\n') +
      '\n};\n',
  }
}
