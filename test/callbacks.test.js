import test from 'node:test'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { prepare, analyze, build } from '@nperf/bindgen'
import { selectors } from './select.js'

function fixture(t, source, rules, handles = []) {
  const root = mkdtempSync(join(tmpdir(), 'bindgen-callback-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'fixture.h'), source)
  const plan = prepare({
    root,
    headers: ['fixture.h'],
    handles,
    plugins: [
      {
        name: 'fixture',
        symbols: Object.keys(rules),
        describe: (fn) => ({ parameters: rules[fn.name] }),
      },
    ],
  })
  const out = join(root, 'build')
  return {
    entry: pathToFileURL(join(out, 'index.js')).href,
    inspect: () => analyze(plan),
    types: () => readFileSync(join(out, 'index.d.ts'), 'utf8'),
    load: () => {
      build(plan, out)
      return import(pathToFileURL(join(out, 'index.js')))
    },
  }
}

test('scalar, borrowed string and multiple output pointers preserve native result', async (t) => {
  const f = fixture(
    t,
    `
    static inline int inspect(int input, double *half, long long *wide, const char **label){
      *half=input/2.0; *wide=9007199254740993LL; *label=input?"ok":0; return 7;
    }
    static inline void read_value(unsigned int *n){ *n=4000000000U; }
  `,
    {
      inspect: {
        half: { out: true },
        wide: { out: true },
        label: { out: true },
      },
      read_value: { n: { out: true } },
    },
  )
  const api = await f.load()
  assert.deepEqual(api.inspect(5), {
    result: 7,
    half: 2.5,
    wide: 9007199254740993n,
    label: 'ok',
  })
  assert.equal(api.inspect(0).label, null)
  assert.deepEqual(api.read_value(), { result: undefined, n: 4000000000 })
  assert.match(
    f.types(),
    /inspect\(input: number\): \{ result: number; half: number; wide: bigint; label: string \| null/,
  )
})

test('typedef and inline callbacks are synchronous and preserve thrown exceptions', async (t) => {
  const f = fixture(
    t,
    `
    typedef int (*visitor)(int, const char *, void *);
    static inline int visit(void *ctx, visitor fn){
      return fn(23,"first",ctx);
    }
    static inline void each(void (*fn)(void *,double),void *ctx){
      for(int i=0;i<10000;i++)fn(ctx,i+0.5);
    }
  `,
    {
      visit: { fn: { callback: { context: 'ctx', abort: -1 } } },
      each: { fn: { callback: { context: 'ctx' } } },
    },
  )
  const api = await f.load()
  assert.equal(
    api.visit((n, label) => {
      assert.equal(label, 'first')
      return n + 1
    }),
    24,
  )
  assert.throws(() => api.visit(null), /expected callback/)
  assert.throws(() => api.visit(() => undefined), /int32/)
  let calls = 0
  const stop = new Error('original')
  assert.throws(
    () =>
      api.each(() => {
        calls++
        throw stop
      }),
    (e) => e === stop,
  )
  assert.equal(calls, 1)
  let last
  api.each((n) => {
    last = n
  })
  assert.equal(last, 9999.5)
  assert.match(
    f.types(),
    /fn: \(\(arg0: number, arg1: string \| null\) => number\)/,
  )
})

test('failed handle factories release partial outputs exactly once', async (t) => {
  const f = fixture(
    t,
    `
    typedef struct {int n;} Resource;
    static Resource object={42};
    static int releases;
    static inline int acquire(int rc,Resource **out){*out=&object;return rc;}
    static inline int release(Resource *r){releases++;return 3;}
    static inline int released(void){return releases;}
  `,
    { acquire: {}, release: {}, released: {} },
    [
      {
        type: 'Resource',
        create: 'acquire',
        out: 'out',
        success: 1,
        destroy: 'release',
      },
    ],
  )
  const api = await f.load()
  assert.throws(() => api.acquire(0), /creation failed/)
  assert.equal(api.released(), 1)
  const handle = api.acquire(1)
  assert.equal(api.release(handle), 3)
  assert.throws(() => api.release(handle), /released/)
  assert.equal(api.released(), 2)
})

test('reject unsafe or ambiguous callback and output policies during analysis', (t) => {
  const source = 'int run(void *ctx,int (*cb)(void *, int), int *buffer);'
  const check = (rules) => fixture(t, source, { run: rules }).inspect()
  assert.throws(
    () => check({ cb: { callback: { context: 'wrong' } } }),
    /context/,
  )
  assert.throws(
    () => check({ cb: { callback: { context: 'ctx', arrays: { 1: 1 } } } }),
    /array length/,
  )
  assert.throws(
    () => check({ cb: { callback: { context: 'ctx', scalars: [1] } } }),
    /scalar pointer/,
  )
  assert.throws(
    () =>
      fixture(t, 'int run(const int *x);', {
        run: { x: { out: true } },
      }).inspect(),
    /unsupported output/,
  )
})

test('callbacks without user data restore the previous function on nested calls', async (t) => {
  const f = fixture(
    t,
    `
    static inline int twice(int (*cb)(void)){
      int first=cb();
      return first+cb();
    }
  `,
    { twice: { cb: { callback: {} } } },
  )
  const api = await f.load()
  let calls = 0
  assert.equal(
    api.twice(() => (++calls === 1 ? api.twice(() => 10) : 1)),
    21,
  )
  assert.equal(calls, 2)
})

test('one-shot notifications copy stack data and ignore late duplicate calls', async (t) => {
  const f = fixture(
    t,
    `
    static inline void start(void (*fn)(void *,const char *,const char *,long long),void *data){
      char message[]="ready";
      fn(data,message,0,9007199254740993LL);
      message[0]='X';
      fn(data,message,0,0);
    }
  `,
    {
      start: { fn: { callback: { context: 'data', async: { mode: 'once' } } } },
    },
  )
  const api = await f.load()
  const events = []
  const first = new Promise((resolve) => {
    const sub = api.start((...values) => {
      events.push(values)
      assert.equal(sub.cancel(), false)
      resolve()
    })
    assert.deepEqual(events, [])
    assert.equal(sub.result, undefined)
  })
  await first
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(events, [['ready', null, 9007199254740993n]])
  assert.match(f.types(), /readonly result: void; cancel\(\): boolean/)
})

test('retained subscription bounds its queue and cancels exactly once', async (t) => {
  const f = fixture(
    t,
    `
    static int last;
    static void *saved;
    static void (*notify)(void *,int);
    static inline void end(int id){last+=id;notify(saved,123);}
    static inline int listen(int id, void (*fn)(void *,int),void *data){
      notify=fn; saved=data;
      for(int i=0;i<100;i++)fn(data,i);
      return id;
    }
    static inline int cancelled(void){return last;}
    static inline void late(void){notify(saved,999);}
  `,
    {
      listen: {
        fn: {
          callback: {
            context: 'data',
            async: {
              mode: 'retained',
              cancel: 'end',
              failure: -1,
              capacity: 2,
            },
          },
        },
      },
      cancelled: {},
      late: {},
    },
  )
  const api = await f.load()
  const events = []
  assert.throws(
    () => api.listen(-1, (v) => events.push(v)),
    /registration failed/,
  )
  assert.equal(api.cancelled(), 0)
  await new Promise((resolve) => {
    const sub = api.listen(42, (v) => {
      events.push(v)
      if (v === 1)
        setImmediate(() => {
          assert.equal(sub.result, 42)
          assert.equal(sub.cancel(), true)
          assert.equal(sub.cancel(), false)
          resolve()
        })
    })
  })
  api.late()
  assert.equal(api.cancelled(), 42)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(events, [0, 1])
  // Isolate Node's uncaught exception handler from the test runner.
  const text = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {listen,cancelled} from '${f.entry}'
    const error=new Error('original')
    process.once('uncaughtException',e=>console.log(e===error,cancelled(),sub.cancel()))
    const sub=listen(17,()=>{throw error})
  `,
    ],
    { timeout: 5000, encoding: 'utf8' },
  )
  assert.equal(text.trim(), 'true 17 false')
})

test('async analysis rejects missing context, unsafe inputs and invalid cancellation', (t) => {
  const source =
    'void stop(double id); int listen(int (*fn)(void *,int),void *data);'
  const check = (asyncRule) =>
    fixture(t, source, {
      listen: { fn: { callback: { context: 'data', async: asyncRule } } },
    }).inspect()
  assert.throws(
    () => check({ mode: 'retained', reply: 1 }),
    /require cancellation/,
  )
  assert.throws(
    () => check({ mode: 'retained', reply: 1, cancel: 'stop' }),
    /cancel must accept/,
  )
  assert.throws(
    () => check({ mode: 'once', reply: { argument: 0 } }),
    /native integer reply/,
  )
  assert.throws(
    () => check({ mode: 'once', reply: 1, capacity: 0 }),
    /queue capacity/,
  )
  const fn = { callback: { context: 'data', async: { mode: 'once' } } }
  assert.throws(
    () =>
      fixture(t, 'void watch(void (*fn)(void *),void *data,const char *s);', {
        watch: { fn },
      }).inspect(),
    /scalar inputs/,
  )
  assert.throws(
    () =>
      fixture(t, 'void watch(void (*fn)(int));', {
        watch: { fn: { callback: { async: { mode: 'once' } } } },
      }).inspect(),
    /context/,
  )
})

test('selector callbacks read native scalars alongside typed arrays', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bindgen-select-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  await selectors(dir, 'node-api')
})
