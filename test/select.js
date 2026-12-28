import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { analyze, build, prepare } from '../dist/index.js'

// Modeled on the LAPACK drivers that ask a callback which eigenvalues to select.
const source = `
#include <complex.h>
#include <stddef.h>
typedef int logical;
typedef float _Complex cscalar;
typedef logical (*select_real)(const double *, const float *);
typedef logical (*select_complex)(const cscalar *, const int *);
static inline int pick(select_real select, int n, double *x, const float *y, int *flags) {
  int count=0;
  for(int i=0;i<n;i++) {
    flags[i]=select ? select(x+i,y+i) : -1;
    x[i]+=100;
    count+=flags[i];
  }
  return count;
}
static inline int pick_complex(select_complex select, int n, const cscalar *x, int *flags) {
  for(int i=0;i<n;i++) flags[i]=select(x+i,&i);
  return n;
}
static inline void each(void *data, void (*visit)(int, void *, unsigned), int n) {
  if(visit) for(int i=0;i<n;i++) visit(i,data,4000000000U);
}
static inline int total(int (*next)(void), int n) {
  int sum=0;
  for(int i=0;i<n;i++) sum+=next();
  return sum;
}
typedef struct { int value; } Box;
static Box box={7};
static inline Box *open_box(void) { return &box; }
static inline void close_box(Box *b) { b->value=-1; }
static inline int use_box(Box *b, void (*visit)(void)) { visit(); return b->value; }
`
const logical = { logical: true, abort: 0 }
const n = { count: 'n' }
const rules = {
  pick: {
    parameters: { select: { callback: { ...logical, scalars: [0, 1], nullable: true } } },
    buffers: { x: n, y: n, flags: n },
  },
  pick_complex: {
    parameters: {
      select: { callback: { ...logical, scalars: [0, 1] } },
      x: { element: 'Float32' },
    },
    buffers: { x: { count: 'n', components: 2 }, flags: n },
  },
  each: { parameters: { visit: { callback: { context: 'data', nullable: true } } } },
  total: { parameters: { next: { callback: { abort: -1 } } } },
  open_box: {},
  close_box: {},
  use_box: { parameters: { visit: { callback: {} } } },
}

export async function selectors(dir, backend) {
  const header = join(dir, 'select.h')
  writeFileSync(header, source)
  const plan = (overrides = {}) =>
    prepare({
      backend,
      headers: [header],
      handles: [{ type: 'Box', create: 'open_box', destroy: 'close_box' }],
      plugins: [
        {
          name: 'select',
          symbols: Object.keys(rules),
          describe: (fn) => overrides[fn.name] ?? rules[fn.name],
        },
      ],
    })
  for (const callback of [
    {},
    { scalars: [0] },
    { scalars: [0, 2] },
    { scalars: [0, 0, 1] },
    { scalars: [0, 1], async: { mode: 'once', reply: 1 } },
  ])
    assert.throws(
      () => analyze(plan({ pick: { ...rules.pick, parameters: { select: { callback } } } })),
      /callback/i,
    )
  assert.throws(
    () => analyze(plan({ each: { parameters: { visit: { callback: { context: 'data', logical: true } } } } })),
    /logical/,
  )

  const out = join(dir, 'build')
  build(plan(), out)
  const api = await import(join(out, 'index.js'))
  const types = readFileSync(join(out, 'index.d.ts'), 'utf8')
  assert.match(types, /select: \(\(arg0: number, arg1: number\) => boolean\) \| null, n: number/)
  assert.match(types, /select: \(\(arg0Re: number, arg0Im: number, arg1: number\) => boolean\)/)

  const x = Float64Array.of(1, -2, 3, 9)
  const y = Float32Array.of(0.5, 1.5, 2.5)
  const flags = new Int32Array(4).fill(7)
  const seen = []
  const count = api.pick(
    (a, b) => {
      seen.push(a, b)
      return a > 0
    },
    3,
    x,
    y,
    flags,
  )
  assert.equal(count, 2)
  assert.deepEqual(seen, [1, 0.5, -2, 1.5, 3, 2.5])
  assert.deepEqual([...x], [101, 98, 103, 9])
  assert.deepEqual([...flags], [1, 0, 1, 7])
  assert.equal(api.pick(null, 3, x, y, flags), -3)
  assert.deepEqual([...x], [201, 198, 203, 9])

  const pairs = []
  api.pick_complex(
    (...values) => {
      pairs.push(values)
      return values[1] < 0
    },
    2,
    Float32Array.of(1, 2, 3, -4),
    flags,
  )
  assert.deepEqual(pairs, [[1, 2, 0], [3, -4, 1]])
  assert.deepEqual([...flags], [0, 1, -1, 7])

  // A failing callback runs once and leaves every array unchanged.
  const stop = new Error('original')
  const before = [...x, ...flags]
  let calls = 0
  const fail = () => {
    calls++
    throw stop
  }
  assert.throws(() => api.pick(fail, 3, x, y, flags), (e) => e === stop)
  assert.equal(calls, 1)
  for (const value of [undefined, 1, null])
    assert.throws(() => api.pick(() => value, 3, x, y, flags), TypeError)
  assert.throws(() => api.pick(undefined, 3, x, y, flags), TypeError)
  assert.throws(() => api.pick_complex(null, 1, y, flags), TypeError)
  assert.deepEqual([...x, ...flags], before)

  // C keeps working on its own memory when JS takes the buffer away.
  const lost = Float64Array.of(1, 2, 3)
  let moved
  const detach = () => {
    moved ??= structuredClone(lost.buffer, { transfer: [lost.buffer] })
    return true
  }
  assert.throws(() => api.pick(detach, 3, lost, y, flags), TypeError)
  assert.deepEqual([...new Float64Array(moved)], [1, 2, 3])
  assert.deepEqual([...x, ...flags], before)

  const visits = []
  api.each((...values) => visits.push(values), 2)
  assert.deepEqual(visits, [[0, 4000000000], [1, 4000000000]])
  api.each(null, 2)
  assert.throws(() => api.total(() => 1.5, 1), TypeError)
  assert.throws(() => api.total(() => 2 ** 31, 1), TypeError)

  // Nested calls restore the outer callback, even after an exception.
  let depth = 0
  const nested = () => {
    if (depth++) return 1
    assert.equal(api.total(() => 10, 2), 20)
    assert.throws(() => api.pick(fail, 3, x, y, flags), (e) => e === stop)
    return 5
  }
  assert.equal(api.total(nested, 3), 7)

  const box = api.open_box()
  assert.throws(() => api.use_box(box, () => api.close_box(box)), TypeError)
  assert.equal(api.use_box(box, () => {}), 7)
  api.close_box(box)
}
