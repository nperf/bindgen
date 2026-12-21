import { defineLibrary } from '@nperf/bindgen'
export default defineLibrary({
  name: 'kernels',
  headers: ['kernels.h'],
  sources: ['kernels.c'],
  spans: ['scale.x=n,stride', 'sum.x=n'],
})
