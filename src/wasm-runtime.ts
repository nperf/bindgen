import type { Argument, Binding, Numeric } from './model.js'

const types = {
  Float32: Float32Array,
  Float64: Float64Array,
  Int32: Int32Array,
  Uint32: Uint32Array,
  BigInt64: BigInt64Array,
  BigUint64: BigUint64Array,
  Uint8: Uint8Array,
}
interface Module {
  HEAPU8: Uint8Array<ArrayBuffer>
  _malloc(size: number): number
  _free(ptr: number): void
  [name: `_bg_${string}`]: (...args: (number | bigint)[]) => number
}
function check(ok: unknown, id: string): asserts ok {
  if (!ok) throw TypeError('Invalid argument: ' + id)
}
function scalar(a: Argument, v: unknown) {
  const { role, id } = a
  if (role === 'big' || role === 'ubig') {
    check(
      typeof v === 'bigint' &&
        v === (role === 'big' ? BigInt.asIntN : BigInt.asUintN)(64, v),
      id,
    )
    return v
  }
  if (role === 'c') {
    check(typeof v === 'string' && (a.values as string[]).includes(v), id)
    return v.charCodeAt(0)
  }
  check(typeof v === 'number', id)
  if (role === 'e') check((a.values as number[]).includes(v), id)
  if (role === 'i')
    check(
      Number.isInteger(v) &&
        v >= -2147483648 &&
        v <= 2147483647 &&
        v >= (a.minimum ?? -2147483648),
      id,
    )
  if (role === 'u') check(Number.isInteger(v) && v >= 0 && v <= 4294967295, id)
  return v
}

// A generated module owns one Wasm instance. Raw pointers never escape.
const handles = new WeakMap<
  object,
  { instance: Module; type: string; ptr: number }
>()
const finalizers = new FinalizationRegistry<{
  release: (ptr: number) => void
  ptr: number
}>(({ release, ptr }) => release(ptr))

interface Transfer {
  length: (values: unknown[]) => number
  omit?: (values: unknown[]) => boolean
  onSuccess?: boolean
}

// One idle block per instance. A nested call cannot borrow an active block.
// Oversized requests bypass the cache, preserving the usual high-water bound.
const limit = 16 * 1024 * 1024
interface Block {
  ptr: number
  capacity: number
}
const pools = new WeakMap<Module, { idle?: Block }>()
function acquire(wasm: Module, pool: { idle?: Block }, size: number) {
  if (size <= limit && pool.idle) {
    const block = pool.idle
    pool.idle = undefined
    if (block.capacity >= size) return block
    wasm._free(block.ptr)
  }
  const capacity =
    size <= limit ? Math.max(256, 2 ** Math.ceil(Math.log2(size))) : size
  const ptr = wasm._malloc(capacity)
  if (!ptr) throw RangeError('Wasm allocation failed')
  return { ptr, capacity }
}

export function bind(
  wasm: Module,
  { name, args, result, owner }: Binding,
  transfers: Transfer[],
) {
  const pool: { idle?: Block } = pools.get(wasm) ?? {}
  pools.set(wasm, pool)
  const fn = wasm[`_bg_${name}`]
  // Resolve the C parameter layout once. Each array also passes its length.
  const template: number[] = []
  const outputs: { id: string; type: Numeric; offset: number; slot: number }[] =
    []
  const scalars: { arg: Argument; index: number; slot: number }[] = []
  const resources: typeof scalars = []
  const buffers: {
    index: number
    slot: number
    id: string
    Type: (typeof types)[Numeric]
    write: boolean
    copied: boolean
    rule: Transfer
  }[] = []
  let arity = 0
  for (const arg of args) {
    const slot = template.length
    template.push(arg.fixed ?? 0)
    if (arg.role === 'fixed') continue
    if (arg.output) {
      outputs.push({
        id: arg.id,
        type: arg.output as Numeric,
        offset: 8 * (outputs.length + 1),
        slot,
      })
      continue
    }
    const index = arity++
    if (arg.array) {
      buffers.push({
        index,
        slot,
        id: arg.id,
        Type: types[arg.array],
        write: arg.role === 'w',
        copied: arg.complex !== undefined,
        rule: transfers[buffers.length],
      })
      template.push(0)
    } else if (arg.handle) resources.push({ arg, slot, index })
    else scalars.push({ arg, index, slot })
  }
  return (...values: unknown[]) => {
    check(values.length === arity, name)
    const params: (number | bigint)[] = template.slice()
    for (const { arg, index, slot } of scalars)
      params[slot] = scalar(arg, values[index])
    // Keep result and numeric out slots eight-byte aligned.
    let total = 8 * (outputs.length + 1)
    const views = new Array<Uint8Array>(buffers.length)
    for (let i = 0; i < buffers.length; i++) {
      const { Type, id, index, slot, rule, write, copied } = buffers[i]
      const v = values[index]
      check(
        ArrayBuffer.isView(v) &&
          v instanceof Type &&
          v.buffer instanceof ArrayBuffer,
        id,
      )
      const length = rule.length(values)
      check(
        Number.isSafeInteger(length) && length > 0 && length <= v.length,
        id,
      )
      // Preserve the alias contract for the original views, including unused tails.
      for (let j = 0; j < i; j++) {
        const prev = buffers[j]
        // C receives a copy of a complex scalar, so it cannot alias an output.
        if (copied || prev.copied) continue
        const p = values[prev.index] as ArrayBufferView
        if ((write || prev.write) && p.buffer === v.buffer)
          check(
            p.byteOffset + p.byteLength <= v.byteOffset ||
              v.byteOffset + v.byteLength <= p.byteOffset,
            id,
          )
      }
      const bytes = length * Type.BYTES_PER_ELEMENT
      views[i] = new Uint8Array(v.buffer, v.byteOffset, bytes)
      params[slot] = total
      params[slot + 1] = length
      total += Math.ceil(bytes / 8) * 8
    }
    check(total < 2147483648, name)
    let destroy: object | undefined
    for (const { arg, index, slot } of resources) {
      const token = values[index] as object
      const resource = handles.get(token)
      check(
        resource?.instance === wasm && resource.type === arg.handle!.type,
        arg.id,
      )
      params[slot] = resource.ptr
      if (arg.handle!.destroy === name) destroy = token
    }
    const block = acquire(wasm, pool, total)
    const { ptr } = block
    try {
      for (const { slot, offset } of outputs) params[slot] = ptr + offset
      for (let i = 0; i < buffers.length; i++) {
        const { slot, rule } = buffers[i]
        const address = ptr + Number(params[slot])
        params[slot] = address
        if (!rule.omit?.(values)) wasm.HEAPU8.set(views[i], address)
      }
      check(fn(ptr, ...params), name)
      if (destroy) {
        handles.delete(destroy)
        finalizers.unregister(destroy)
      }
      const heap = wasm.HEAPU8
      const read = (type: Numeric, offset: number) =>
        new types[type](heap.buffer, ptr + offset, 1)[0]
      const value =
        owner || result === 'void' ? undefined : read(result as Numeric, 0)
      for (let i = 0; i < buffers.length; i++) {
        const { write, slot, rule } = buffers[i]
        if (!write || (rule.onSuccess && value !== 0)) continue
        const start = Number(params[slot])
        views[i].set(heap.subarray(start, start + views[i].length))
      }
      if (owner) {
        const address = new Uint32Array(heap.buffer, ptr, 1)[0]
        if (!address) throw Error(name + ': handle creation failed')
        const token = {}
        handles.set(token, { instance: wasm, type: owner.type, ptr: address })
        const release = wasm[`_bg_release_${name}`]
        finalizers.register(token, { release, ptr: address }, token)
        return token
      }
      if (!outputs.length) return value
      return {
        result: value,
        ...Object.fromEntries(
          outputs.map((o) => [o.id, read(o.type, o.offset)]),
        ),
      }
    } finally {
      if (block.capacity > limit || pool.idle) wasm._free(ptr)
      else pool.idle = block
    }
  }
}
