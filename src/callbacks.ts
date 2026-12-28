import { asyncTrampoline } from './async.js'
import type { CallbackRule } from './plugin.js'
import type { Binding, Declarations } from './model.js'

export interface Callback extends CallbackRule {
  types: string[]
  /** Numeric type behind each argument listed in scalars. */
  pointees: Record<number, string>
  result: string
  ts: string
}

export function callback(
  c: string,
  rule: CallbackRule,
  ast: Declarations,
): Callback {
  const match = /^([\w ]+) \(\*\)\(([^()]*)\)$/.exec(ast.aliases.get(c) ?? c)
  if (!match) throw Error('Unsupported callback signature ' + c)
  const [, raw, params] = match
  const result = ast.aliases.get(raw) ?? raw
  if (!rule.async && !['int', 'void'].includes(result))
    throw Error('Unsupported callback return type ' + result)
  if (rule.async && rule.abort !== undefined)
    throw Error('An async callback cannot use a synchronous abort code')
  const types =
    params === 'void'
      ? []
      : params.split(', ').map((t) => ast.aliases.get(t) ?? t)
  const abort = rule.abort ?? 1
  if (
    types.filter((t) => t === 'void *').length !==
      (rule.context === undefined ? 0 : 1) ||
    !Number.isInteger(abort) ||
    abort < -2147483648 ||
    abort > 2147483647
  )
    throw Error('Expected matching callback context and int32 abort code')
  for (const [index, length] of Object.entries(rule.arrays ?? {})) {
    if (
      String(Number(index)) !== index ||
      !Number.isInteger(length) ||
      !['char **', 'const char **'].includes(types[Number(index)]) ||
      types[length] !== 'int'
    )
      throw Error('Invalid callback array length rule')
  }
  if (rule.async && (rule.scalars || rule.logical))
    throw Error('Async callbacks support neither scalars nor logical')
  if (rule.logical && result !== 'int')
    throw Error('Expected an int result for a logical callback')
  const pointees: Record<number, string> = {}
  for (const i of rule.scalars ?? []) {
    const match = /^([^*]+)\*$/.exec(types[i] ?? '')
    const base = match?.[1].replace(/\bconst\b/g, '').trim() ?? ''
    const type = ast.aliases.get(base) ?? base
    if (
      pointees[i] ||
      rule.arrays?.[i] !== undefined ||
      !/^(int|unsigned int|(_Complex )?(float|double))$/.test(type)
    )
      throw Error('Invalid callback scalar pointer ' + i)
    pointees[i] = type
  }
  const args = types.flatMap((type, i) => {
    if (type === 'void *') return []
    if (pointees[i]?.startsWith('_Complex'))
      return ['arg' + i + 'Re: number', 'arg' + i + 'Im: number']
    if (pointees[i]) return ['arg' + i + ': number']
    const ts =
      rule.arrays?.[i] !== undefined
        ? '(string | null)[]'
        : type === 'const char *' || type === 'char *'
        ? 'string | null'
        : ['int', 'unsigned int', 'float', 'double'].includes(type)
        ? 'number'
        : rule.async &&
          ['long', 'unsigned long', 'long long', 'unsigned long long'].includes(
            type,
          )
        ? 'bigint'
        : null
    if (!ts) throw Error('Unsupported callback argument ' + type)
    return ['arg' + i + ': ' + ts]
  })
  return {
    ...rule,
    types,
    pointees,
    result,
    abort,
    ts:
      '((' +
      args.join(', ') +
      ') => ' +
      (rule.async || result === 'void'
        ? 'void'
        : rule.logical
          ? 'boolean'
          : 'number') +
      ')' +
      (rule.nullable ? ' | null' : ''),
  }
}

// C expressions for the numbers passed to JS for one callback argument.
export function numbers(cb: Callback, i: number): string[] {
  const type = cb.pointees[i]
  if (!type) return ['p' + i]
  if (!type.startsWith('_Complex')) return ['*p' + i]
  const parts = '((const ' + type.slice(9) + ' *)p' + i + ')'
  return [parts + '[0]', parts + '[1]']
}

// Each invocation has a fresh handle scope, even for long sequences of rows.
export function trampoline(fn: Binding, cb: Callback) {
  if (cb.async) return asyncTrampoline(fn, cb)
  const { types, result, arrays, abort } = cb
  const context = types.indexOf('void *')
  const stop = result === 'void' ? 'return;' : 'return ' + abort + ';'
  let n = 0
  const convert = types
    .map((type, i) => {
      if (i === context) return ''
      const dest = 'args[' + n++ + ']'
      const length = arrays?.[i]
      if (length !== undefined)
        return `
      if(p${length}<0 || (p${length} && !p${i}) ||
         napi_create_array_with_length(env,p${length},&${dest})!=napi_ok) goto fail;
      for(int j=0;j<p${length};j++){
        napi_value item;
        if(!bindgen_string(env,p${i}[j],&item) ||
           napi_set_element(env,${dest},j,item)!=napi_ok) goto fail;
      }`
      if (type.endsWith('*') && !cb.pointees[i])
        return `if(!bindgen_string(env,p${i},&${dest})) goto fail;`
      n--
      return numbers(cb, i)
        .map(
          (value) =>
            `if(napi_create_double(env,${value},&args[${n++}])!=napi_ok) goto fail;`,
        )
        .join('\n')
    })
    .join('\n')
  return `
static _Thread_local bindgen_context *bindgen_slot_${fn.name};
static ${result} bindgen_cb_${fn.name}(${
    types.map((t, i) => t + ' p' + i).join(', ') || 'void'
  }) {
  bindgen_context *ctx=bindgen_slot_${fn.name};
  if(!ctx || ctx->failed${
    context < 0 ? '' : ' || ctx!=p' + context
  }) { ${stop} }
  napi_env env=ctx->env;
  napi_handle_scope scope=NULL;
  napi_value args[${n || 1}], receiver, value;
  ${result === 'int' ? 'int code;' : ''}
  if(napi_open_handle_scope(env,&scope)!=napi_ok) goto fail;
  ${convert}
  if(napi_get_undefined(env,&receiver)!=napi_ok ||
     napi_call_function(env,receiver,ctx->fn,${n},args,&value)!=napi_ok) goto fail;
  ${
    cb.logical
      ? 'bool truth; if(napi_get_value_bool(env,value,&truth)!=napi_ok) goto fail; code=truth;'
      : result === 'int'
        ? 'if(!integer(env,value,&code)) goto fail;'
        : ''
  }
  napi_close_handle_scope(env,scope);
  ${result === 'int' ? 'return code;' : 'return;'}
fail:
  ctx->failed=true;
  if(scope) napi_close_handle_scope(env,scope);
  ${stop}
}
`
}
