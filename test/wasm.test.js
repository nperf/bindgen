import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepare, build } from '../dist/index.js'
import { complexScalars } from './complex.js'
import { selectors } from './select.js'

const compiler = process.env.EMCC || 'emcc'
const skip =
  !process.env.EMCC &&
  spawnSync(compiler, ['--version']).error?.code === 'ENOENT' &&
  'requires Emscripten'
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bindgen-wasm-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test(
  'Wasm CLI generates standalone ES modules with checked strided views',
  { skip },
  async (t) => {
    const dir = temp(t)
    execFileSync(process.execPath, [
      'dist/build.js',
      dir,
      '--backend',
      'wasm',
      '--header',
      'examples/kernels.h',
      '--source',
      'examples/kernels.c',
      '--span',
      'scale.x=n,stride',
      '--span',
      'sum.x=n',
    ])
    const { signum, scale, sum } = await import(join(dir, 'index.js'))
    assert.equal(signum(-2), -1)
    assert.equal(sum(2, new Float32Array([1, 2])), 3)
    const x = new Float64Array([9, 1, 7, 3, 8])
    scale(2, x.subarray(1, 4), 2, 3)
    assert.deepEqual([...x], [9, 3, 7, 9, 8])
    assert.throws(() => scale(65537, x, 65536, 2), TypeError)
    assert.throws(() => scale(1, x, 0, 2), TypeError)
    assert.throws(() => sum(1, x), TypeError)
    assert.throws(() => signum(2 ** 31), TypeError)
    assert.throws(() => signum(2, 3), TypeError)
    assert.deepEqual([...x], [9, 3, 7, 9, 8])
  },
)

test(
  'Wasm uses target widths for inline functions and numeric out pointers',
  { skip },
  async (t) => {
    const dir = temp(t)
    const header = join(dir, 'example.h')
    writeFileSync(
      header,
      `#include <stddef.h>
 static inline long measure(size_t n, long long value, long long *out) {
   *out = value; return (long)n;
 }`,
    )
    const plan = prepare({
      backend: 'wasm',
      headers: [header],
      plugins: [
        {
          name: 'example',
          symbols: ['measure'],
          describe: () => ({ parameters: { out: { out: true } } }),
        },
      ],
    })
    const out = join(dir, 'build')
    build(plan, out)
    const { measure } = await import(join(out, 'index.js'))
    assert.deepEqual(measure(4294967295, 2n ** 60n), {
      result: -1,
      out: 2n ** 60n,
    })
    assert.throws(() => measure(-1, 1n), TypeError)
    assert.throws(() => measure(1, 2n ** 63n), TypeError)
    assert.match(
      readFileSync(join(out, 'index.d.ts'), 'utf8'),
      /n: number, value: bigint/,
    )
  },
)

test(
  'Wasm handles belong to one instance and can only be released once',
  { skip },
  async (t) => {
    const dir = temp(t)
    const header = join(dir, 'counter.h')
    writeFileSync(
      header,
      `#include <stdlib.h>
typedef struct { int value; } Counter;
static inline Counter *make_counter(int n) {
  Counter *c=malloc(sizeof *c);
  if(c)c->value=n;
  return c;
}
static inline int increment(Counter *c) {return ++c->value;}
static inline void dispose(Counter *c) { free(c); }`,
    )
    const out = join(dir, 'build')
    build(
      prepare({
        backend: 'wasm',
        headers: [header],
        handles: [
          { type: 'Counter', create: 'make_counter', destroy: 'dispose' },
        ],
      }),
      out,
    )
    const entry = join(out, 'index.js')
    const a = await import(entry)
    const b = await import(entry + '?second')
    const token = a.make_counter(4)
    assert.equal(a.increment(token), 5)
    assert.throws(() => b.increment(token), TypeError)
    assert.throws(() => a.increment({}), TypeError)
    a.dispose(token)
    assert.throws(() => a.increment(token), TypeError)
    assert.throws(() => a.dispose(token), TypeError)
  },
)

test('Wasm scratch reuse trims transfers and isolates nested calls', async () => {
  const { bind } = await import('../dist/wasm-runtime.js')
  const allocations = [],
    frees = [],
    uploads = []
  const heap = new Uint8Array(4096)
  heap.set = function (bytes, offset) {
    uploads.push(bytes.length)
    Uint8Array.prototype.set.call(this, bytes, offset)
  }
  let nested = false,
    fail = false
  const wasm = {
    HEAPU8: heap,
    _malloc(size) {
      allocations.push(size)
      return allocations.length * 512
    },
    _free(ptr) {
      frees.push(ptr)
    },
    _bg_copy(ptr, count, x, n, y, m) {
      assert.equal(n, m)
      if (fail) return 0
      if (nested) {
        nested = false
        copy(1, Uint8Array.of(7), new Uint8Array(1))
      }
      heap.copyWithin(y, x, x + n)
      return 1
    },
  }
  const length = ([n]) => n
  const copy = bind(
    wasm,
    {
      name: 'copy',
      result: 'void',
      args: [
        { role: 'i', id: 'n' },
        { role: 'v', id: 'x', array: 'Uint8' },
        { role: 'w', id: 'y', array: 'Uint8' },
      ],
    },
    [{ length }, { length, omit: () => true }],
  )
  const x = new Uint8Array(2048).fill(5),
    y = new Uint8Array(2048).fill(8)
  copy(2, x, y)
  fail = true
  assert.throws(() => copy(3, x, y), TypeError)
  fail = false
  copy(1, x, y)
  assert.deepEqual(uploads, [2, 3, 1])
  assert.deepEqual([...y.slice(0, 3)], [5, 5, 8])
  assert.deepEqual(allocations, [256])
  nested = true
  copy(2, x, y)
  assert.equal(y[0], 5)
  assert.deepEqual(allocations, [256, 256])
  assert.deepEqual(frees, [512])
  copy(150, x, y)
  assert.deepEqual(allocations, [256, 256, 512])
  assert.deepEqual(frees, [512, 1024])
})

test(
  'Wasm generates conditional transfers for a padded matrix',
  { skip },
  async (t) => {
    const dir = temp(t)
    const header = join(dir, 'scale.h')
    writeFileSync(
      header,
      `static inline void fill(double *y,int rows,int stride,double beta){
    for(int i=0;i<rows;i++)for(int j=0;j<2;j++){
      int k=i*stride+j;
      y[k]=beta==0?1:1+beta*y[k];
    }
  }`,
    )
    const out = join(dir, 'build')
    const buffers = {
      y: {
        count: 'rows',
        stride: 'stride',
        width: 2,
        overwrite: { zero: 'beta' },
      },
    }
    build(
      prepare({
        backend: 'wasm',
        headers: [header],
        plugins: [
          { name: 'example', symbols: ['fill'], describe: () => ({ buffers }) },
        ],
      }),
      out,
    )
    const { fill } = await import(join(out, 'index.js'))
    const y = new Float64Array(1024).fill(7)
    fill(y, 2, 3, 0)
    assert.deepEqual([...y.slice(0, 6)], [1, 1, 7, 1, 1, 7])
    fill(y, 2, 2, 0)
    fill(y, 2, 2, 2)
    assert.deepEqual([...y.slice(0, 6)], [3, 3, 3, 3, 1, 7])
    assert.throws(() => fill(y, 2, 1, 0), TypeError)
  },
)

for (const backend of ['node-api', 'wasm']) {
  test(
    backend + ' sizes follow character flags and maximum dimensions',
    {
      skip: backend === 'wasm' && skip,
    },
    async (t) => {
      const dir = temp(t)
      const header = join(dir, 'copy.h')
      writeFileSync(
        header,
        `static inline void fill(char mode, int a, int b, int *out) {
      int n = mode == 'F' ? (a > b ? a : b) : 1;
      for (int i=0;i<n;++i) out[i] = i+1;
    }`,
      )
      function plan(equals) {
        return prepare({
          backend,
          headers: [header],
          plugins: [
            {
              name: 'sample',
              symbols: ['fill'],
              describe: () => ({
                parameters: { mode: { values: ['F', 'S'] } },
                buffers: {
                  out: {
                    count: {
                      when: 'mode',
                      equals,
                      then: { max: ['a', 'b'] },
                      otherwise: 1,
                    },
                  },
                },
              }),
            },
          ],
        })
      }
      assert.throws(
        () => build(plan('X'), join(dir, 'bad')),
        /invalid character condition/,
      )
      const out = join(dir, 'out')
      build(plan('F'), out)
      const { fill } = await import(join(out, 'index.js'))
      const data = new Int32Array(4)
      fill('F', 1, 3, data)
      assert.deepEqual([...data], [1, 2, 3, 0])
      fill('S', 9, 7, data.subarray(3))
      assert.deepEqual([...data], [1, 2, 3, 1])
      assert.throws(() => fill('F', 5, 1, data), TypeError)
      assert.throws(() => fill('F', 1, 5, data), TypeError)
    },
  )
}

for (const backend of ['node-api', 'wasm']) {
  test(
    backend + ' checks plugin predicates after buffer lengths',
    {
      skip: backend === 'wasm' && skip,
    },
    async (t) => {
      const dir = temp(t)
      const header = join(dir, 'sample.h')
      writeFileSync(
        header,
        'static inline int last(int n, const int *x, double limit) { return x[n-1]; }',
      )
      function plan(name, args) {
        return prepare({
          backend,
          headers: [header],
          plugins: [
            {
              name: 'sample',
              symbols: ['last'],
              preamble:
                'static int valid(int n, const int *x, double limit) { return x[n-1] > 0 && x[n-1] < limit; }',
              describe: () => ({
                buffers: { x: { count: 'n' } },
                predicates: [{ name, args }],
              }),
            },
          ],
        })
      }
      const args = ['n', 'x', 'limit']
      assert.throws(
        () => build(plan('bad()', args), join(dir, 'bad')),
        /invalid predicate/,
      )
      assert.throws(
        () => build(plan('valid', ['missing']), join(dir, 'bad')),
        /invalid predicate argument/,
      )
      const out = join(dir, 'out')
      build(plan('valid', args), out)
      const { last } = await import(join(out, 'index.js'))
      assert.equal(last(2, Int32Array.of(0, 7), 7.5), 7)
      assert.throws(() => last(2, Int32Array.of(0, 7), 6.5), TypeError)
      assert.throws(() => last(2, Int32Array.of(7, 0), 7.5), TypeError)
      assert.throws(() => last(2, Int32Array.of(7), 7.5), TypeError)
    },
  )
}

for (const backend of ['node-api', 'wasm']) {
  test(
    backend + ' checks sizes with subtraction and variable divisors',
    { skip: backend === 'wasm' && skip },
    async (t) => {
      const dir = temp(t)
      const header = join(dir, 'blocks.h')
      writeFileSync(
        header,
        `static inline int blocks(int m, int n, int mb, const int *x) { return x[(m-n+mb-n-1)/(mb-n)-1]; }
static inline int chosen(char sort, int (*pick)(void)) { return pick ? pick() : sort; }`,
      )
      const width = { subtract: ['mb', 'n'] }
      const plan = (divisor = width) =>
        prepare({
          backend,
          headers: [header],
          plugins: [
            {
              name: 'blocks',
              symbols: ['blocks', 'chosen'],
              preamble:
                "static int supplied(char sort, int pick) { return sort!='S' || pick; }",
              describe: (fn) =>
                fn.name === 'chosen'
                  ? {
                      parameters: {
                        sort: { values: ['N', 'S'] },
                        pick: { callback: { nullable: true } },
                      },
                      predicates: [{ name: 'supplied', args: ['sort', 'pick'] }],
                    }
                  : {
                      buffers: {
                        x: {
                          count: {
                            divide: [
                              { add: [{ subtract: ['m', 'n'] }, { subtract: [width, 1] }] },
                              divisor,
                            ],
                          },
                        },
                      },
                    },
            },
          ],
        })
      assert.throws(() => build(plan(0), join(dir, 'bad')), /Division by zero/)
      const out = join(dir, 'out')
      build(plan(), out)
      const { blocks, chosen } = await import(join(out, 'index.js'))
      const x = Int32Array.of(5, 6, 7)
      assert.equal(blocks(9, 2, 5, x), 7)
      assert.equal(blocks(8, 2, 5, x.subarray(0, 2)), 6)
      assert.throws(() => blocks(9, 2, 5, x.subarray(0, 2)), TypeError)
      for (const [m, n, mb] of [[1, 2, 5], [9, 2, 2], [9, 5, 2], [-2147483648, 1, 2]])
        assert.throws(() => blocks(m, n, mb, x), TypeError)
      assert.equal(chosen('N', null), 78)
      assert.equal(chosen('S', () => 4), 4)
      assert.throws(() => chosen('S', null), TypeError)
    },
  )
}

test(
  'Wasm copies complex scalars by value from typed arrays',
  { skip },
  async (t) => {
    await complexScalars(temp(t), 'wasm')
  },
)

test(
  'Wasm selector callbacks read native scalars alongside typed arrays',
  { skip },
  async (t) => {
    await selectors(temp(t), 'wasm')
  },
)

test(
  'Wasm facade unwraps a scalar and maps status codes',
  { skip },
  async (t) => {
    const dir = temp(t)
    const header = join(dir, 'read.h')
    writeFileSync(
      header,
      'static inline int read_value(int n, double *out) { *out = 2*n; return n < 0 ? -1 : 0; }',
    )
    const plan = prepare({
      backend: 'wasm',
      headers: [header],
      plugins: [
        {
          name: 'reader',
          symbols: ['read_value'],
          optionalSymbols: ['missing'],
          describe: () => ({ parameters: { out: { out: true } } }),
          facade: {
            factory: 'connect',
            map: () => ({
              group: 'data',
              name: 'read',
              returns: { out: 'out' },
              error: 'nonzero',
            }),
          },
        },
      ],
    })
    const out = join(dir, 'out')
    build(plan, out)
    const { connect } = await import(join(out, 'index.js'))
    const { data } = connect((status) => {
      throw Error('status ' + status)
    })
    assert.equal(data.read(4), 8)
    assert.throws(() => data.read(-1), /status -1/)
  },
)
