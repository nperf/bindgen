import type { Callback } from './callbacks.js'
import type { Binding, Declarations } from './model.js'

const integers = [
  'int',
  'unsigned int',
  'long',
  'unsigned long',
  'long long',
  'unsigned long long',
]

function fits(value: number, type: string) {
  const unsigned = type.startsWith('unsigned')
  const wide = type.includes('long')
  return (
    Number.isSafeInteger(value) &&
    (!unsigned || value >= 0) &&
    (wide ||
      (unsigned
        ? value <= 4294967295
        : value >= -2147483648 && value <= 2147483647))
  )
}

export function validateAsync(fn: Binding, cb: Callback, ast: Declarations) {
  const { mode, reply, cancel, failure, capacity = 1024 } = cb.async!
  function fail(reason: string): never {
    throw Error(fn.name + ': ' + reason)
  }
  if (
    !['once', 'retained'].includes(mode) ||
    !cb.context ||
    cb.nullable ||
    cb.arrays
  )
    fail(
      'async callbacks require a non-null function, void * context and scalar or string arguments',
    )
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 2147483647)
    fail('invalid callback queue capacity')
  if (
    fn.args.some(
      (a) => a.output || a.handle || a.array || a.role === 'string',
    ) ||
    !['Int32', 'Uint32', 'void'].includes(fn.result)
  )
    fail(
      'async registration requires scalar inputs and a 32-bit integer or void result',
    )
  if (cb.result === 'void') {
    if (reply !== undefined) fail('void callback cannot return a reply')
  } else if (
    !integers.includes(cb.result) ||
    reply === undefined ||
    (typeof reply === 'number'
      ? !fits(reply, cb.result)
      : !Number.isInteger(reply?.argument) ||
        cb.types[reply.argument] !== cb.result)
  ) {
    fail('expected a native integer reply or matching callback argument')
  }
  if (
    failure !== undefined &&
    (fn.result === 'void' ||
      !fits(failure, fn.result === 'Int32' ? 'int' : 'unsigned int'))
  )
    fail('invalid registration failure value')
  if (mode === 'retained' && !cancel)
    fail('retained callbacks require cancellation')
  if (cancel !== undefined) {
    const decl = ast.functions.get(cancel)
    const params = decl?.inner?.filter((p) => p.kind === 'ParmVarDecl') ?? []
    const param = params[0]?.type.qualType
    const type = ast.aliases.get(param) ?? param
    if (
      !decl ||
      decl.variadic ||
      params.length !== 1 ||
      fn.result === 'void' ||
      type !== (fn.result === 'Int32' ? 'int' : 'unsigned int')
    )
      fail('cancel must accept the registration result')
  }
}

// Only owned data crosses the thread boundary. The TSFN delivery routine
// also runs with env == NULL when Node drains queued packets at shutdown.
export function asyncTrampoline(fn: Binding, cb: Callback) {
  const { types, result } = cb
  const { cancel, reply } = cb.async!
  const name = fn.name
  const context = types.indexOf('void *')
  const fields: string[] = [],
    copy: string[] = [],
    convert: string[] = [],
    dispose: string[] = []
  types.forEach((type, i) => {
    if (i === context) return
    const dest = '&args[' + convert.length + ']'
    const field = 'event->v' + i
    if (type.endsWith('*')) {
      fields.push('char *v' + i + ';')
      copy.push(`if(p${i}){
        size_t len=strlen(p${i})+1;
        ${field}=malloc(len);
        if(!${field}) { bg_send(p${context},NULL); goto discard; }
        memcpy(${field},p${i},len);
      }`)
      dispose.push('free(' + field + ');')
      convert.push(`if(!bindgen_string(env,${field},${dest})) goto failed;`)
    } else {
      fields.push(type + ' v' + i + ';')
      copy.push(field + '=p' + i + ';')
      const kind = type.includes('long')
        ? type.startsWith('unsigned')
          ? 'bigint_uint64'
          : 'bigint_int64'
        : 'double'
      convert.push(
        `if(napi_create_${kind}(env,${field},${dest})!=napi_ok) goto failed;`,
      )
    }
  })
  const response =
    reply === undefined
      ? 'return;'
      : 'return ' +
        (typeof reply === 'number' ? reply : 'p' + reply.argument) +
        ';'
  return `
${
  cancel
    ? 'static void bg_unregister_' +
      name +
      '(int64_t id){ (void)' +
      cancel +
      '(id); }'
    : ''
}
typedef struct { ${fields.join(' ') || 'char empty;'} } bg_event_${name};
static void bg_dispose_${name}(bg_event_${name} *event){
  ${dispose.join('\n  ')}
  free(event);
}
static void bg_deliver_${name}(napi_env env,napi_value fn,void *token,void *data){
  bg_event_${name} *event=data;
  if(!env || !fn || !bg_begin_delivery(token)) goto done;
  if(!event) goto failed;
  napi_value args[${convert.length || 1}],receiver;
  ${convert.join('\n  ')}
  if(napi_get_undefined(env,&receiver)!=napi_ok ||
     napi_call_function(env,receiver,fn,${
       convert.length
     },args,NULL)!=napi_ok) goto failed;
  goto done;
failed:
  bg_async_error(env,token);
done:
  if(event) bg_dispose_${name}(event);
}
static ${result} bindgen_cb_${name}(${types
    .map((t, i) => t + ' p' + i)
    .join(', ')}){
  bg_event_${name} *event=calloc(1,sizeof *event);
  if(!event){ bg_send(p${context},NULL); ${response} }
  ${copy.join('\n  ')}
  if(bg_send(p${context},event)){ ${response} }
  ${dispose.length ? 'discard:' : ''}
  bg_dispose_${name}(event);
  ${response}
}
`
}
