import test from 'node:test'
import assert from 'node:assert/strict'
import { analyze, prepare, typescript } from '@nperf/bindgen'

const sum = {
  name: 'sum',
  symbols: ['sum'],
  describe(fn) {
    assert.equal(fn.parameters[0].name, 'n')
    return {
      parameters: { n: { name: 'length' } },
      buffers: { x: { count: 'length' } },
    }
  },
  emit(selected) {
    assert.deepEqual(
      selected.map((fn) => fn.name),
      ['sum'],
    )
    return {
      js: 'export const total=sum',
      types: 'export declare const total: typeof sum',
    }
  },
}
function inspect(...plugins) {
  return analyze(prepare({ headers: ['examples/kernels.h'], plugins }))
}
test('plugins own their symbols and contribute matching helper declarations', () => {
  const ir = inspect(sum, { name: 'sign', symbols: ['signum'] })
  assert.deepEqual(
    ir.api.map((fn) => fn.name),
    ['sum', 'signum'],
  )
  assert.match(ir.extra.js, /total=sum/)
  const { text } = typescript(ir)
  assert.match(text, /sum\(length: number, x: Float32Array\)/)
  assert.match(text, /total: typeof sum/)
})
test('plugin mistakes fail during analysis before native compilation', () => {
  assert.throws(() => inspect(sum, sum), /Multiple plugins claim sum/)
  const check = (rule) => inspect({ ...sum, describe: () => rule })
  assert.throws(
    () => check({ buffers: { x: { count: 'missing' } } }),
    /expected int parameter/,
  )
  assert.throws(
    () => check({ parameters: { typo: { min: 1 } } }),
    /unknown parameter/,
  )
  assert.throws(
    () => check({ parameters: { x: { element: 'Uint8' } } }),
    /incompatible buffer/,
  )
  assert.throws(() => check({}), /Missing --span/)
})
