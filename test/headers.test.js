import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { analyze, prepare } from '../dist/index.js'
import { complexScalars } from './complex.js'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bindgen-header-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const out = join(dir, 'out')
  const build = (header, ...args) =>
    execFileSync(
      process.execPath,
      ['dist/build.js', out, '--header', header, ...args],
      { stdio: 'pipe' },
    )
  return { dir, out, build }
}

test('discover and execute numeric functions from a standalone C header', async (t) => {
  const { out, build } = fixture(t)
  build(
    'examples/kernels.h',
    '--source',
    'examples/kernels.c',
    '--span',
    'scale.x=n,stride',
    '--span',
    'sum.x=n',
  )
  const api = await import(pathToFileURL(join(out, 'index.js')))
  assert.deepEqual(Object.keys(api), ['scale', 'signum', 'sum'])
  const types = readFileSync(join(out, 'index.d.ts'), 'utf8')
  assert.match(
    types,
    /scale\(n: number, x: Float64Array, stride: number, factor: number\): void/,
  )
  assert.match(types, /sum\(n: number, x: Float32Array\): number/)
  assert.equal(api.signum(-2147483648), -1)
  assert.equal(api.signum(0), 0)
  assert.throws(() => api.signum(1.5), TypeError)
  assert.equal(api.sum(2, new Float32Array([1, 2])), 3)
  const x = new Float64Array([99, 1, 2, 3])
  api.scale(2, x.subarray(1), 2, -2)
  assert.deepEqual([...x], [99, -2, 2, -6])
  for (const [n, stride] of [
    [3, 2],
    [1, 0],
    [0, 1],
    [-1, 1],
  ])
    assert.throws(() => api.scale(n, x, stride, 1), TypeError)
  assert.throws(() => api.sum(1, x), TypeError)
})

test('select individual functions and refuse unknown pointer extents or types', async (t) => {
  const { dir, out, build } = fixture(t)
  const header = join(dir, 'test.h')
  writeFileSync(
    header,
    `
    #include <stdint.h>
    static inline int twice(int x) { return x * 2; }
    void fill(int n, int32_t *data);
    void log_values(int n, ...);
    double *allocate(int n);
    void callback(void (*fn)(int));
  `,
  )
  assert.throws(() => build(header), /fixed C prototype/)
  assert.throws(() => build(header, 'allocate'), /unsupported return type/)
  assert.throws(() => build(header, 'callback'), /unsupported parameter/)
  assert.throws(() => build(header, 'fill'), /Missing --span fill.data/)
  assert.throws(
    () => build(header, 'fill', '--span', 'fill.data=bad'),
    /expected int parameter/,
  )
  assert.throws(() => build(header, 'missing'), /Missing declaration/)
  build(header, 'twice')
  const api = await import(pathToFileURL(join(out, 'index.js')))
  assert.deepEqual(Object.keys(api), ['twice'])
  assert.equal(api.twice(-5), -10)
})

test('integer widths, enum values, strings and fixed scalar outputs', async (t) => {
  const { dir, out, build } = fixture(t)
  const header = join(dir, 'extra.h')
  writeFileSync(
    header,
    `
    #include <stdint.h>
    #include <stddef.h>
    typedef enum { Red=-1, Green, Blue=4 } Color;
    static inline Color color(Color c){return c;}
    static inline uint32_t identity(uint32_t x){return x;}
    static inline int64_t signed_value(int64_t x){return x;}
    static inline size_t index_value(size_t x){return x;}
    static inline int initial(const char *s){return s[0];}
    static inline void set_output(int64_t *x){*x=-123;}
  `,
  )
  build(header, '--span', 'set_output.x=1')
  const lib = await import(pathToFileURL(join(out, 'index.js')))
  assert.equal(lib.color(-1), -1)
  assert.equal(lib.color(0), 0)
  assert.throws(() => lib.color(1))
  assert.equal(lib.identity(4294967295), 4294967295)
  assert.throws(() => lib.identity(-1))
  assert.equal(lib.signed_value(-(2n ** 63n)), -(2n ** 63n))
  assert.throws(() => lib.signed_value(2n ** 63n))
  assert.equal(lib.index_value(2n ** 64n - 1n), 2n ** 64n - 1n)
  assert.throws(() => lib.index_value(-1n))
  assert.equal(lib.initial('ABC'), 65)
  assert.throws(() => lib.initial('A\0B'))
  const x = new BigInt64Array(1)
  lib.set_output(x)
  assert.equal(x[0], -123n)
})

test('flat structs and owned opaque handles reject foreign and released objects', async (t) => {
  const { dir, out } = fixture(t)
  writeFileSync(
    join(dir, 'owned.h'),
    `
    #include <stdlib.h>
    typedef struct { int count; double scale; } Options;
    typedef struct Counter { double value; } Counter;
    static inline Counter *open_counter(Options o) {
      Counter *p=malloc(sizeof *p);
      if(p) p->value=o.count*o.scale;
      return p;
    }
    static inline double read_counter(Counter *p){return p->value;}
    static inline void close_counter(Counter *p){free(p);}
  `,
  )
  const config = join(dir, 'bindgen.config.mjs')
  writeFileSync(
    config,
    `export default {headers:['owned.h'],handles:[
    {type:'Counter',create:'open_counter',destroy:'close_counter'}
  ]}`,
  )
  execFileSync(process.execPath, ['dist/build.js', out, '--config', config])
  const lib = await import(pathToFileURL(join(out, 'index.js')))
  const handle = lib.open_counter({ count: 3, scale: 2.5 })
  assert.equal(lib.read_counter(handle), 7.5)
  assert.throws(() => lib.open_counter({ count: 1.5, scale: 1 }))
  assert.throws(() => lib.read_counter({}))
  lib.close_counter(handle)
  assert.throws(() => lib.read_counter(handle))
  assert.throws(() => lib.close_counter(handle))
})

test('complex scalars are copied by value from typed arrays', async (t) => {
  await complexScalars(fixture(t).dir, 'node-api')
})

test('complex scalars reject buffer rules and unsupported types', (t) => {
  const { dir, out, build } = fixture(t)
  const header = join(dir, 'complex.h')
  writeFileSync(header, 'void set(double _Complex a);')
  const plugin = {
    name: 'complex',
    symbols: ['set'],
    describe: () => ({ buffers: { a: { count: 2 } } }),
  }
  assert.throws(
    () => analyze(prepare({ headers: [header], plugins: [plugin] })),
    /unknown buffer a/,
  )
  for (const code of [
    'void set(long double _Complex a);',
    'double _Complex get(void);',
  ]) {
    writeFileSync(header, code)
    assert.throws(() => build(header), /unsupported/)
  }
})
