import { buildWasm } from './wasm.js'
import { inputs } from './model.js'
import { trampoline } from './callbacks.js'
import type { Binding, Numeric } from './model.js'
import type { prepare } from './library.js'
import { execFileSync } from 'node:child_process'
import {
  readdirSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { mac, analyze, typescript } from './library.js'

import { handleCode } from './handles.js'

import { constraints } from './checks.js'

const width = (array: Numeric) =>
  array === 'Uint8' ? 1 : array.endsWith('64') ? 8 : 4

function wrapper(fn: Binding) {
  const { name, result, owner, args } = fn
  const visible = inputs(fn)
  const cb = args.find((a) => a.callback)?.callback
  const deferred = cb?.async
  const borrowed =
    cb && !deferred ? args.filter((a) => a.role === 'handle') : []
  const owned = args.find((a) => a.output === 'handle')
  const outputs = args.filter((a) => a.output && a.output !== 'handle')
  const lines: string[] = []
  const emit = (code: string) => lines.push('  ' + code)
  const check = (cond: string, msg: string) =>
    emit(`REQUIRE(${cond}, "${name}: ${msg}");`)
  emit(
    `size_t count=${visible.length + 1}; napi_value argv[${
      visible.length + 1
    }], ret;`,
  )
  check(
    `napi_get_cb_info(env,info,&count,argv,NULL,NULL)==napi_ok && count==${visible.length}`,
    'wrong arity',
  )
  const buffers = []
  // Struct field getters may run JS, so finish them before borrowing any storage.
  const ordered = [...visible.entries()].sort(
    ([, a], [, b]) => Number(b.role === 'struct') - Number(a.role === 'struct'),
  )
  for (const [i, arg] of ordered) {
    const { local: id, role, array, ts } = arg
    if (role === 'callback') {
      emit(`napi_valuetype cbType; bindgen_context ctx={env,argv[${i}],false};`)
      check(
        `napi_typeof(env,ctx.fn,&cbType)==napi_ok && (cbType==napi_function${
          cb!.nullable ? ' || cbType==napi_null' : ''
        })`,
        'expected callback',
      )
    } else if (role === 'struct') {
      emit(`${arg.c} ${id}; napi_value ${id}Field;`)
      for (const field of arg.fields!) {
        const local = id + '_' + field.name
        const int = field.type === 'int'
        emit(`${int ? 'int' : 'double'} ${local};`)
        check(
          `napi_get_named_property(env,argv[${i}],"${field.name}",&${id}Field)==napi_ok && ` +
            (int
              ? `integer(env,${id}Field,&${local})`
              : `napi_get_value_double(env,${id}Field,&${local})==napi_ok`),
          'invalid field ' + field.name,
        )
        emit(`${id}.${field.name}=${local};`)
      }
    } else if (role === 'handle') {
      emit(`void *${id}; bool ${id}Valid=false;`)
      check(
        `napi_check_object_type_tag(env,argv[${i}],&tag_${
          arg.handle!.type
        },&${id}Valid)==napi_ok && ${id}Valid && napi_unwrap(env,argv[${i}],&${id})==napi_ok && ${id}`,
        'invalid or released handle',
      )
      if (arg.handle!.destroy === name) {
        check(`!bindgen_busy(${id})`, 'handle is in use')
        check(
          `napi_remove_wrap(env,argv[${i}],&${id})==napi_ok`,
          'cannot release handle',
        )
      }
    } else if (array) {
      emit(`void *${id}; size_t ${id}Len;`)
      check(
        `view(env,argv[${i}],napi_${array.toLowerCase()}_array,&${id},&${id}Len)`,
        arg.id + ' expected ' + ts,
      )
      // C receives a copy of a complex scalar, so it cannot alias an output.
      if (arg.complex) continue
      const bytes = width(array)
      for (const prev of buffers) {
        if (role === 'v' && prev.role === 'v') continue
        check(
          `disjoint(${id},${id}Len*${bytes},${prev.id},${prev.id}Len*${prev.bytes})`,
          'overlapping buffers',
        )
      }
      buffers.push({ id, role, bytes })
    } else if (role === 'r') {
      emit(`double ${id};`)
      check(
        `napi_get_value_double(env,argv[${i}],&${id})==napi_ok`,
        arg.id + ' expected number',
      )
    } else if (role === 'string') {
      emit(`char ${id}[4096]; size_t ${id}Bytes;`)
      check(
        `napi_get_value_string_utf8(env,argv[${i}],NULL,0,&${id}Bytes)==napi_ok && ${id}Bytes<sizeof ${id} && napi_get_value_string_utf8(env,argv[${i}],${id},sizeof ${id},NULL)==napi_ok && strlen(${id})==${id}Bytes`,
        arg.id + ' expected UTF-8 string up to 4095 bytes without embedded NUL',
      )
    } else if (role === 'c') {
      emit(`char ${id}Str[3]; size_t ${id}Size;`)
      check(
        `napi_get_value_string_utf8(env,argv[${i}],${id}Str,3,&${id}Size)==napi_ok && ${id}Size==1`,
        'invalid character',
      )
      emit(`char ${id}=${id}Str[0];`)
      check(
        arg
          .values!.map((v) => id + '==' + String(v).charCodeAt(0))
          .join(' || '),
        'invalid ' + id,
      )
    } else if (role === 'big' || role === 'ubig') {
      const t = role === 'big' ? 'int64' : 'uint64'
      emit(`${t}_t ${id}; bool ${id}Exact;`)
      check(
        `napi_get_value_bigint_${t}(env,argv[${i}],&${id},&${id}Exact)==napi_ok && ${id}Exact`,
        arg.id + ' expected ' + t,
      )
    } else if (role === 'u') {
      emit(`uint32_t ${id};`)
      check(`uint_value(env,argv[${i}],&${id})`, arg.id + ' expected uint32')
    } else {
      emit(`int ${id};`)
      check(`integer(env,argv[${i}],&${id})`, arg.id + ' expected int32')
      if (arg.minimum !== undefined)
        check(id + '>=' + arg.minimum, arg.id + ' below minimum')
      if (arg.values)
        check(
          arg.values.map((v) => id + '==' + v).join(' || '),
          'invalid ' + arg.id,
        )
    }
  }
  const selector = args.find((a) => a.callback)
  if (selector && fn.predicates?.some((p) => p.args.includes(selector.id)))
    emit(`bool ${selector.local}=cbType!=napi_null;`)
  for (const cond of constraints(fn))
    check(cond, 'invalid dimensions, stride or buffer length')
  const big =
    result === 'BigInt64' ? 'int64' : result === 'BigUint64' ? 'uint64' : null
  for (const a of args) if (a.output) emit(`${a.c.slice(0, -1)} ${a.local}=0;`)
  const params = args.map((a) => {
    if (a.output) return '&' + a.local
    if (a.role === 'fixed') return a.fixed === null ? 'NULL' : String(a.fixed)
    if (deferred && a.role === 'context') return 'registration->token'
    if (deferred && a.callback) return 'bindgen_cb_' + name
    if (a.role === 'context') return 'cbType==napi_null?NULL:&ctx'
    if (a.callback) return 'cbType==napi_null?NULL:bindgen_cb_' + name
    if (a.complex) return `*(const ${a.complex} *)${a.local}`
    return a.local
  })
  // JS may detach or resize a buffer during the callback, so C works on copies.
  const copies =
    cb && !deferred ? args.filter((a) => a.array && !a.complex) : []
  const bytes = (a: (typeof args)[number]) => `${a.local}Len*${width(a.array!)}`
  if (copies.length) {
    const round = (a: (typeof args)[number]) => `((${bytes(a)}+15)&~(size_t)15)`
    emit(`unsigned char *copy=malloc(${copies.map(round).join('+')});`)
    check('copy', 'out of memory')
    copies.forEach((a, i) => {
      const at = ['copy', ...copies.slice(0, i).map(round)].join('+')
      emit(
        `void *${a.local}View=${a.local}; ${a.local}=memcpy(${at},${a.local}View,${bytes(a)});`,
      )
    })
  }
  for (const a of borrowed)
    emit(
      `bindgen_borrow borrow_${a.local}={${a.local},bindgen_active}; bindgen_active=&borrow_${a.local};`,
    )
  // Keep the active callback local to this thread and restore it on nested calls.
  if (deferred) {
    emit(
      `bg_registration *registration=bg_start(env,ctx.fn,"${name}",bg_deliver_${name},${
        deferred.capacity ?? 1024
      },${deferred.mode === 'once'},${
        deferred.cancel ? 'bg_unregister_' + name : 'NULL'
      });`,
    )
    check('registration', 'cannot create callback registration')
  } else if (cb)
    emit(
      `bindgen_context *previous=bindgen_slot_${name}; bindgen_slot_${name}=&ctx;`,
    )
  const call = 'bindgen_call_' + name + '(' + params.join(', ') + ');'
  const valueType = owned
    ? 'int'
    : owner
      ? owner.type + ' *'
      : result === 'string'
        ? 'const char *'
        : big
          ? big + '_t'
          : 'double'
  emit((result === 'void' ? '' : valueType + ' value=') + call)
  if (deferred) {
    if (result !== 'void') emit('registration->result=(int64_t)value;')
    if (deferred.failure !== undefined)
      emit(`if(value==${deferred.failure}){
      bg_stop(registration->token,false,false);
      napi_throw_error(env,NULL,"${name}: native registration failed");
      return NULL;
    }`)
    const set =
      result === 'void'
        ? 'napi_get_undefined(env,&ret)'
        : 'napi_create_double(env,value,&ret)'
    emit(`if(${set}!=napi_ok){
      bg_stop(registration->token,true,false);
      napi_throw_error(env,NULL,"cannot convert registration result");
      return NULL;
    }
    ret=bg_subscription(env,registration,ret);`)
  } else if (cb) emit(`bindgen_slot_${name}=previous;`)
  if (borrowed.length)
    emit(`bindgen_active=borrow_${borrowed[0].local}.previous;`)
  if (cb && !deferred)
    emit(`if(ctx.failed){${copies.length ? '\n    free(copy);' : ''}
    bool pending=false;
    napi_is_exception_pending(env,&pending);
    if(!pending) napi_throw_type_error(env,NULL,"${name}: callback failed${
      cb.logical
        ? ' or returned a non-boolean value'
        : cb.result === 'int'
          ? ' or returned a non-int32 value'
          : ''
    }");
    return NULL;
  }`)
  if (copies.length) {
    const written = copies.filter((a) => a.role === 'w')
    emit('bool intact=true;')
    for (const a of written)
      emit(
        `{ void *now; size_t len; intact=intact && view(env,argv[${visible.indexOf(a)}],napi_${a.array!.toLowerCase()}_array,&now,&len) && now==${a.local}View && len==${a.local}Len; }`,
      )
    for (const a of written)
      emit(`if(intact) memcpy(${a.local}View,${a.local},${bytes(a)});`)
    emit('free(copy);')
    check('intact', 'callback detached or resized an output buffer')
  }
  if (owned && owner) {
    emit(`if(value!=${owner.success ?? 0}){
      if(${owned.local}) ${owner.destroy}(${owned.local});
      napi_throw_type_error(env,NULL,"${name}: native handle creation failed");
      return NULL;
    }`)
  }
  function convert(type: string, v: string, dest: string) {
    if (type === 'string')
      check(`bindgen_string(env,${v},&${dest})`, 'cannot copy string')
    else if (type === 'void') emit(`napi_get_undefined(env,&${dest});`)
    else {
      const kind =
        type === 'BigInt64'
          ? 'bigint_int64'
          : type === 'BigUint64'
            ? 'bigint_uint64'
            : 'double'
      check(
        `napi_create_${kind}(env,${v},&${dest})==napi_ok`,
        'cannot convert result',
      )
    }
  }
  if (!deferred && owner)
    emit(`ret=own_${owner.type}(env,${owned?.local ?? 'value'});`)
  else if (!deferred) convert(result, 'value', 'ret')
  if (outputs.length) {
    emit('napi_value field=ret;')
    check(
      'napi_create_object(env,&ret)==napi_ok && napi_set_named_property(env,ret,"result",field)==napi_ok',
      'cannot create result',
    )
    for (const a of outputs) {
      convert(a.output!, a.local, 'field')
      check(
        `napi_set_named_property(env,ret,"${a.id}",field)==napi_ok`,
        'cannot set output',
      )
    }
  }
  // Resolve custom symbols when the addon loads, even on lazy-linking platforms.
  // This also keeps C names like count and value outside the wrapper's scope.
  const target = `static __typeof__(&${name}) volatile bindgen_call_${name} = &${name};\n`
  return (
    (cb ? trampoline(fn, cb) : '') +
    target +
    `static napi_value wrap_${name}(napi_env env,napi_callback_info info) {\n${lines.join(
      '\n',
    )}\n  return ret;\n}`
  )
}

function buildNative(
  plan: ReturnType<typeof prepare>,
  file: (name: string) => string,
  ir: ReturnType<typeof analyze>,
) {
  const { headers, include, source, link } = plan
  const { api } = ir
  const names = api.map((f) => f.name)
  const native =
    headers +
    readFileSync(new URL('./native.h', import.meta.url), 'utf8') +
    (api.some((f) => f.args.some((a) => a.callback?.async))
      ? readFileSync(new URL('./async.h', import.meta.url), 'utf8')
      : '') +
    ir.handles.map(handleCode).join('\n') +
    api.map(wrapper).join('\n\n') +
    `
NAPI_MODULE_INIT() {
  napi_property_descriptor props[] = {
${names
  .map(
    (n) =>
      `    {.utf8name="${n}",.method=wrap_${n},.attributes=napi_default_method},`,
  )
  .join('\n')}
  };
  REQUIRE(napi_define_properties(env,exports,${
    api.length
  },props)==napi_ok,"registration failed");
  return exports;
}
`
  writeFileSync(file('bindings.c'), native)
  execFileSync(
    plan.compiler,
    [
      '-std=c11',
      '-O3',
      '-Wall',
      '-Wno-unused-function',
      '-Werror=incompatible-pointer-types',
      ...include,
      ...(mac
        ? ['-bundle', '-undefined', 'dynamic_lookup']
        : ['-shared', '-fPIC']),
      file('bindings.c'),
      ...source,
      ...link,
      '-o',
      file('bindings.node'),
    ],
    { stdio: 'inherit' },
  )
  return `import {createRequire} from 'node:module'
export const { ${names.join(
    ', ',
  )} } = createRequire(import.meta.url)('./bindings.node')
`
}

export function build(
  plan: ReturnType<typeof prepare>,
  out: string,
  ir = analyze(plan),
) {
  const file = (name: string) => join(out, name)
  if (
    existsSync(out) &&
    readdirSync(out).length &&
    !existsSync(file('.nperf-generated'))
  ) {
    throw Error(
      'Choose an empty output directory. Refusing to overwrite ' + out,
    )
  }

  const { api, extra } = ir
  mkdirSync(out, { recursive: true })
  writeFileSync(file('.nperf-generated'), '@nperf/bindgen\n')
  const wasm = plan.config.backend === 'wasm'
  const js = !api.length
    ? 'export {}\n'
    : wasm
      ? buildWasm(plan, file, api)
      : buildNative(plan, file, ir)
  writeFileSync(file('abi.json'), JSON.stringify(api, null, 2))
  for (const [name, functions] of Object.entries(ir.facades))
    writeFileSync(file(name), JSON.stringify(functions, null, 2))
  if (plan.config.plugins?.some((p) => p.optionalSymbols?.length))
    writeFileSync(
      file('availability.json'),
      JSON.stringify(ir.availability, null, 2),
    )
  const pkg = {
    ...(plan.config.name && {
      name: plan.config.name,
      version: '0.1.0',
    }),
    private: true,
    type: 'module',
    main: './index.js',
    types: './index.d.ts',
    exports: { '.': { types: './index.d.ts', default: './index.js' } },
    ...(wasm ? {} : { os: [process.platform], cpu: [process.arch] }),
    files: [
      ...(wasm ? ['module.mjs', 'runtime.js'] : ['bindings.node']),
      'index.js',
      'index.d.ts',
    ],
  }
  writeFileSync(file('package.json'), JSON.stringify(pkg, null, 2) + '\n')
  writeFileSync(file('index.js'), js + extra.js)
  writeFileSync(file('index.d.ts'), typescript(ir).text)
  return api.length
}
