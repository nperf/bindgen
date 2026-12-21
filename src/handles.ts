import type { Declarations, Handle } from './model.js'
// A destructor returning status must consume the handle even on failure.
export function ownership(ast: Declarations, specs: Handle[] = []) {
  const handles = new Map<string, Handle>()
  for (const spec of specs) {
    const { type, create, destroy, out, success = 0 } = spec
    if (!/^[a-zA-Z_]\w*$/.test(type) || handles.has(type + ' *'))
      throw Error('Invalid or duplicate handle type: ' + type)
    const pointer = type + ' *'
    const factory = ast.functions.get(create)
    const release = ast.functions.get(destroy)
    if (
      !factory ||
      !release ||
      (out === undefined
        ? !factory.type.qualType.startsWith(pointer + '(')
        : !factory.type.qualType.startsWith('int (') ||
          !factory.inner
            ?.filter((p) => p.kind === 'ParmVarDecl')
            .some(
              (p, i) =>
                (p.name ?? 'arg' + i) === out &&
                p.type.qualType === pointer + '*',
            )) ||
      !Number.isInteger(success) ||
      success < -2147483648 ||
      success > 2147483647 ||
      !['void', 'int'].some(
        (t) => release.type.qualType === t + ' (' + pointer + ')',
      ) ||
      [...handles.values()].some((h) => h.create === create)
    )
      throw Error('Invalid ownership functions for ' + type)
    handles.set(pointer, spec)
  }
  ast.handles = handles
}

export function handleCode({ type, destroy }: Handle) {
  // A distinct tag per loaded addon prevents a different module's wrapped
  // objects from being used with this library.
  return `
static const napi_type_tag tag_${type} = {(uintptr_t)&tag_${type}, 0};
static void finalize_${type}(napi_env env, void *data, void *hint) {
  ${destroy}((${type} *)data);
}
static napi_value own_${type}(napi_env env, ${type} *ptr) {
  napi_value obj;
  REQUIRE(ptr, "native handle creation failed");
  if (napi_create_object(env,&obj)!=napi_ok ||
      napi_type_tag_object(env,obj,&tag_${type})!=napi_ok ||
      napi_wrap(env,obj,ptr,finalize_${type},NULL,NULL)!=napi_ok) {
    ${destroy}(ptr);
    napi_throw_error(env,NULL,"cannot wrap native handle");
    return NULL;
  }
  return obj;
}
`
}
