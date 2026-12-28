#include <string.h>
#include <stdlib.h>
#include <node_api.h>
#include <stdint.h>
#include <limits.h>
_Static_assert(sizeof(int)==4 && sizeof(float)==4 && sizeof(double)==8, "unsupported numeric ABI");
_Static_assert(sizeof(size_t)>=8, "64-bit buffer extent arithmetic required");

#define REQUIRE(cond,msg) do { if (!(cond)) { napi_throw_type_error(env,NULL,msg); return NULL; } } while(0)

static int integer(napi_env env, napi_value value, int *out) {
  double x;
  if (napi_get_value_double(env,value,&x)!=napi_ok || !(x>=INT_MIN && x<=INT_MAX) || (int)x!=x) return 0;
  *out=(int)x;
  return 1;
}

// Do not invoke JS between borrowing the view and returning from native code.
static int view(napi_env env, napi_value value, napi_typedarray_type expected,
                void **data, size_t *len) {
  napi_typedarray_type type;
  napi_value buffer;
  bool ordinary=false;
  return napi_get_typedarray_info(env,value,&type,len,data,&buffer,NULL)==napi_ok
    && type==expected && *data && *len
    && napi_is_arraybuffer(env,buffer,&ordinary)==napi_ok && ordinary;
}
static int disjoint(void *a,size_t na,void *b,size_t nb) {
  uintptr_t x=(uintptr_t)a, y=(uintptr_t)b;
  return x<y ? y-x>=na : x-y>=nb;
}
_Static_assert(sizeof(long)==8, "LP64 required");
static int uint_value(napi_env env, napi_value value, uint32_t *out) {
  double x;
  if (napi_get_value_double(env,value,&x)!=napi_ok || !(x>=0 && x<=UINT32_MAX) || (uint32_t)x!=x) return 0;
  *out=(uint32_t)x;
  return 1;
}
static int in_range(const int *data, size_t count, int min, int max) {
  for (size_t i=0; i<count; ++i) if(data[i]<min || data[i]>max) return 0;
  return 1;
}

typedef struct {
  napi_env env;
  napi_value fn;
  bool failed;
} bindgen_context;

static int bindgen_string(napi_env env, const char *s, napi_value *out) {
  return (s ? napi_create_string_utf8(env,s,NAPI_AUTO_LENGTH,out)
            : napi_get_null(env,out)) == napi_ok;
}

// A nested JS call must not destroy a handle borrowed by an outer C call.
typedef struct bindgen_borrow {
  void *ptr;
  struct bindgen_borrow *previous;
} bindgen_borrow;
static _Thread_local bindgen_borrow *bindgen_active;
static int bindgen_busy(void *ptr) {
  for (bindgen_borrow *b=bindgen_active; b; b=b->previous)
    if(b->ptr==ptr) return 1;
  return 0;
}
