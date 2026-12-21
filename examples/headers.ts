import { scale, sum } from './kernels.h'
console.log(sum(2, new Float32Array([20, 22])))
const x = new Float64Array([2, 3])
scale(2, x, 1, 2)
console.log(x)
