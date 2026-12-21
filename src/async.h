// The C library only sees a non-reused opaque token. Late producers never
// dereference a registration, even when cancellation races a native callback.
#include <pthread.h>
#include <stdlib.h>

typedef void (*bg_cancel_fn)(int64_t);
typedef struct bg_registration {
  void *token;
  napi_env env;
  napi_threadsafe_function queue;
  bg_cancel_fn cancel;
  int64_t result;
  bool once, sent;
  struct bg_registration *next;
} bg_registration;

static pthread_mutex_t bg_lock = PTHREAD_MUTEX_INITIALIZER;
static bg_registration *bg_head;
static uintptr_t bg_next = 1;

static bg_registration **bg_find(void *token) {
  bg_registration **link=&bg_head;
  while (*link && (*link)->token!=token) link=&(*link)->next;
  return link;
}

// Producers never wait for the JS thread. A full bounded queue drops the
// newest notification. The caller frees the packet if it wasn't accepted.
static bool bg_send(void *token, void *packet) {
  pthread_mutex_lock(&bg_lock);
  bg_registration *r=*bg_find(token);
  bool active=r && !r->sent;
  if (active) {
    napi_status status=napi_call_threadsafe_function(r->queue,packet,napi_tsfn_nonblocking);
    if (status==napi_ok) r->sent=r->once;
    else if (status==napi_closing) { r->queue=NULL; r->sent=true; }
    active=status==napi_ok;
  }
  pthread_mutex_unlock(&bg_lock);
  return active;
}

static void bg_cleanup(void *token);

// Only the owning JS thread disposes registrations. Unlink before calling
// native code, which may join a producer or synchronously invoke it again.
static bool bg_stop(void *token, bool cancel, bool teardown) {
  pthread_mutex_lock(&bg_lock);
  bg_registration **link=bg_find(token), *r=*link;
  if (r) *link=r->next;
  pthread_mutex_unlock(&bg_lock);
  if (!r) return false;
  if (!teardown) napi_remove_env_cleanup_hook(r->env,bg_cleanup,token);
  if (cancel && r->cancel) r->cancel(r->result);
  if (r->queue) napi_release_threadsafe_function(r->queue,napi_tsfn_release);
  free(r);
  return true;
}

static void bg_cleanup(void *token) { bg_stop(token,true,true); }

static napi_value bg_cancel(napi_env env, napi_callback_info info) {
  void *token;
  napi_value result;
  REQUIRE(napi_get_cb_info(env,info,NULL,NULL,NULL,&token)==napi_ok,"invalid subscription");
  napi_get_boolean(env,bg_stop(token,true,false),&result);
  return result;
}

static bg_registration *bg_start(napi_env env,napi_value fn,const char *label,
    napi_threadsafe_function_call_js deliver, size_t capacity, bool once, bg_cancel_fn cancel) {
  bg_registration *r=calloc(1,sizeof *r);
  napi_value name;
  if (!r) return NULL;
  pthread_mutex_lock(&bg_lock);
  if (bg_next) r->token=(void *)bg_next++;
  pthread_mutex_unlock(&bg_lock);
  r->env=env;
  r->cancel=cancel;
  r->once=once;
  if (!r->token || napi_create_string_utf8(env,label,NAPI_AUTO_LENGTH,&name)!=napi_ok ||
      napi_create_threadsafe_function(env,fn,NULL,name,capacity,1,NULL,NULL,r->token,deliver,&r->queue)!=napi_ok) {
    free(r);
    return NULL;
  }
  // Register after the TSFN so this hook runs first on environment shutdown.
  if (napi_add_env_cleanup_hook(env,bg_cleanup,r->token)!=napi_ok) {
    napi_release_threadsafe_function(r->queue,napi_tsfn_release);
    free(r);
    return NULL;
  }
  pthread_mutex_lock(&bg_lock);
  r->next=bg_head;
  bg_head=r;
  pthread_mutex_unlock(&bg_lock);
  return r;
}

static napi_value bg_subscription(napi_env env, bg_registration *r, napi_value result) {
  napi_value obj, cancel;
  if (napi_create_object(env,&obj)==napi_ok &&
      napi_create_function(env,"cancel",NAPI_AUTO_LENGTH,bg_cancel,r->token,&cancel)==napi_ok) {
    napi_property_descriptor props[]={
      {.utf8name="result",.value=result,.attributes=napi_enumerable},
      {.utf8name="cancel",.value=cancel,.attributes=napi_enumerable}
    };
    if (napi_define_properties(env,obj,2,props)==napi_ok) return obj;
  }
  bg_stop(r->token,true,false);
  napi_throw_error(env,NULL,"cannot create subscription");
  return NULL;
}

static bool bg_begin_delivery(void *token) {
  pthread_mutex_lock(&bg_lock);
  bg_registration *r=*bg_find(token);
  bool active=r!=NULL, once=active && r->once;
  pthread_mutex_unlock(&bg_lock);
  if (once) bg_stop(token,false,false);
  return active;
}

static void bg_async_error(napi_env env,void *token) {
  bg_stop(token,true,false);
  napi_value error;
  bool pending=false;
  napi_is_exception_pending(env,&pending);
  if (!pending) napi_throw_error(env,NULL,"cannot deliver native callback");
  if (napi_get_and_clear_last_exception(env,&error)==napi_ok)
    napi_fatal_exception(env,error);
}
