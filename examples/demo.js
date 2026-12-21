import { sum, signum } from './math.bindgen'
console.log(sum(2, new Float32Array([41, signum(1)])))
