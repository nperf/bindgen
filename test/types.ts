import { defineLibrary, prepare, analyze, type Plugin } from '@nperf/bindgen'
const plugin: Plugin = {
  name: 'example',
  symbols: ['sum'],
  describe(fn) {
    const count = fn.parameters[0].name
    return { buffers: { x: { count } } }
  },
}
const spec = defineLibrary({ headers: ['kernels.h'], plugins: [plugin] })
const symbol: string = analyze(prepare(spec)).api[0].name
// @ts-expect-error a library needs a header
defineLibrary({ sources: ['test.c'] })
// @ts-expect-error selectors must name symbols
defineLibrary({ headers: ['foo.h'], plugins: [{ name: 'bad', symbols: [42] }] })
