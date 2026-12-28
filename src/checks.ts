import type { Binding } from './model.js'
import type { Size } from './plugin.js'

export function spans(api: Binding[], specs: string[]) {
  const remaining = new Set(specs)
  function term(s: string) {
    return /^[1-9]\d*$/.test(s) ? Number(s) : s
  }
  for (const fn of api)
    for (const arg of fn.args) {
      if (!arg.array || arg.extent) continue
      const key = fn.name + '.' + arg.id + '='
      const spec = [...remaining].find((s) => s.startsWith(key))
      if (!spec) throw Error('Missing --span ' + key + 'count[,stride]')
      remaining.delete(spec)
      const parts = spec.slice(key.length).split(',')
      if (parts.length > 2) throw Error('Invalid span: ' + spec)
      arg.extent = { count: term(parts[0]), stride: term(parts[1] ?? '1') }
    }
  if (remaining.size) throw Error('Unused span: ' + [...remaining].join(', '))
}

// Emit only validated literals and generated locals. Limit each intermediate
// dimension to int32 so a product of two dimensions fits even on wasm32 using 64-bit arithmetic.
export function constraints(fn: Binding): string[] {
  const guards = new Set<string>()
  const checks: string[] = []
  function scalar(name: string) {
    const arg = fn.args.find(
      (a) => a.id === name && ['i', 'u', 'big', 'ubig', 'e'].includes(a.role),
    )
    if (!arg) throw Error(fn.name + ': expected int parameter for ' + name)
    return arg.local
  }
  function literal(n: number) {
    if (!Number.isInteger(n) || n < 0 || n > 2147483647)
      throw Error(fn.name + ': invalid dimension ' + n)
    return n + 'ULL'
  }
  function size(expr: Size): string {
    if (typeof expr === 'number') return literal(expr)
    if (typeof expr === 'string') {
      const id = scalar(expr)
      guards.add(id + '>=0 && ' + id + '<=INT_MAX')
      return '(unsigned long long)' + id
    }
    if ('read' in expr) {
      const a = fn.args.find(
        (a) =>
          a.id === expr.read &&
          a.array &&
          ['Int32', 'Uint32', 'BigUint64', 'BigInt64'].includes(a.array),
      )
      if (!a) throw Error(fn.name + ': invalid size pointer ' + expr.read)
      // view() already established at least one element.
      const v = '*((' + a.c + ')' + a.local + ')'
      guards.add(v + '>=0 && ' + v + '<=INT_MAX')
      return '(unsigned long long)' + v
    }
    if ('when' in expr) {
      let key: string, value: number
      if (typeof expr.equals === 'string') {
        const flag = fn.args.find((a) => a.id === expr.when && a.role === 'c')
        if (!flag || !(flag.values as string[]).includes(expr.equals))
          throw Error(
            fn.name + ': invalid character condition for ' + expr.when,
          )
        key = flag.local
        value = expr.equals.charCodeAt(0)
      } else {
        key = scalar(expr.when)
        value = expr.equals
      }
      return (
        '(' +
        key +
        '==' +
        literal(value) +
        '?' +
        size(expr.then) +
        ':' +
        size(expr.otherwise) +
        ')'
      )
    }
    if ('divide' in expr) {
      if (!expr.divide[1]) throw Error('Division by zero')
      const [x, y] = expr.divide.map(size)
      if (typeof expr.divide[1] !== 'number') guards.add(y + '>0')
      return '(' + x + '/' + y + ')'
    }
    if ('subtract' in expr) {
      const [x, y] = expr.subtract.map(size)
      guards.add(x + '>=' + y)
      return '(' + x + '-' + y + ')'
    }
    const [x, y] = (
      'min' in expr
        ? expr.min
        : 'max' in expr
          ? expr.max
          : 'add' in expr
            ? expr.add
            : expr.multiply
    ).map(size)
    if ('min' in expr) return '(' + x + '<' + y + '?' + x + ':' + y + ')'
    if ('max' in expr) return '(' + x + '>' + y + '?' + x + ':' + y + ')'
    const result = '(' + x + ('add' in expr ? '+' : '*') + y + ')'
    guards.add(result + '<=INT_MAX')
    return result
  }
  for (const [x, op, y] of fn.comparisons ?? []) {
    if (op !== '<' && op !== '<=') throw Error('Unsupported comparison')
    checks.push(size(x) + op + size(y))
  }
  for (const a of fn.args) {
    if (!a.extent) continue
    const {
      count,
      width = 1,
      stride = width,
      components = 1,
      values,
    } = a.extent
    const n = size(count),
      w = size(width),
      s = size(stride)
    if (!components) throw Error('Invalid component count')
    checks.push(
      `${n}>0 && ${w}>0 && ${s}>=${w} && ${a.local}Len/${literal(
        components,
      )}>=(${n}-1)*${s}+${w}`,
    )
    if (values) {
      if (
        a.array !== 'Int32' ||
        stride !== 1 ||
        width !== 1 ||
        components !== 1
      )
        throw Error('Expected contiguous int32 values')
      checks.push(
        `in_range(${a.local},${n},${literal(values.min)},${size(values.max)})`,
      )
    }
  }
  for (const { name, args } of fn.predicates ?? []) {
    if (!/^[a-zA-Z_]\w*$/.test(name))
      throw Error(fn.name + ': invalid predicate ' + name)
    const locals = args.map((id) => {
      const arg = fn.args.find((a) => a.id === id)
      if (arg?.callback) return '(' + arg.local + '?1:0)'
      if (!arg || !(arg.extent || ['c', 'e', 'i', 'r', 'u'].includes(arg.role)))
        throw Error(fn.name + ': invalid predicate argument ' + id)
      return arg.local
    })
    checks.push(name + '(' + locals.join(',') + ')')
  }
  return [...guards, ...checks]
}
