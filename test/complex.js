import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { build, prepare } from '../dist/index.js'

// Asymmetric operations expose swapped components and swapped arguments.
const source = `
#include <complex.h>
#define lapack_complex_float float _Complex
typedef double _Complex zscalar;
typedef zscalar znested;
static inline int cfill(int n, lapack_complex_float alpha,
                        const float _Complex beta, lapack_complex_float *x) {
  for(int i=0;i<n;i++) x[i]=alpha-2*beta;
  return n;
}
static inline void zaxpby(znested alpha, int n, const zscalar *x,
                          const zscalar beta, zscalar *y) {
  for(int i=0;i<n;i++) y[i]=alpha*x[i]+beta*y[i];
}
static inline double zimag(zscalar value) { return cimag(value); }
`
const pointer = (element) => ({ element })
const span = { count: 'n', components: 2 }
const rules = {
  cfill: { parameters: { x: pointer('Float32') }, buffers: { x: span } },
  zaxpby: {
    parameters: { x: pointer('Float64'), y: pointer('Float64') },
    buffers: { x: span, y: span },
  },
}

export async function complexScalars(dir, backend) {
  const header = join(dir, 'complex_values.h')
  writeFileSync(header, source)
  const plugin = {
    name: 'complex',
    symbols: ['cfill', 'zaxpby', 'zimag'],
    describe: (fn) => rules[fn.name] ?? {},
  }
  const out = join(dir, 'build')
  build(prepare({ backend, headers: [header], plugins: [plugin] }), out)
  const { cfill, zaxpby, zimag } = await import(join(out, 'index.js'))
  const types = readFileSync(join(out, 'index.d.ts'), 'utf8')
  assert.match(
    types,
    /cfill\(n: number, alpha: Float32Array, beta: Float32Array, x: Float32Array\): number/,
  )
  assert.match(types, /zimag\(value: Float64Array\): number/)

  const x = new Float32Array(5)
  const alpha = new Float32Array([5, 7])
  assert.equal(cfill(2, alpha, new Float32Array([1, 2]), x), 2)
  assert.deepEqual([...x], [3, 3, 3, 3, 0])
  const y = new Float64Array([1, 1, 2, 0])
  zaxpby(
    new Float64Array([0, 1]),
    2,
    new Float64Array([1, 2, 3, 4]),
    new Float64Array([2, -1]),
    y,
  )
  // i(1+2i)+(2-i)(1+i) and i(3+4i)+(2-i)2
  assert.deepEqual([...y], [1, 2, 0, 1])
  assert.equal(zimag(new Float64Array([1, -0.1])), -0.1)

  // Both scalars are read before C writes to their storage.
  const shared = new Float32Array([5, 7, 1, 2])
  cfill(2, shared.subarray(0, 2), shared.subarray(2), shared)
  assert.deepEqual([...shared], [3, 3, 3, 3])

  for (const bad of [new Float64Array(1), new Float32Array(2), [1, 2], 1, null])
    assert.throws(() => zimag(bad), TypeError)
}
