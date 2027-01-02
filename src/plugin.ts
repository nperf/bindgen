import type { Binding, Location, Numeric } from './model.js'

// A C declaration, before choosing a representation for any target language.
export interface CFunction {
  name: string
  signature: string
  returns: string
  parameters: { name: string; type: string }[]
  location: Location
  documentation?: string
}

export type Size =
  | number
  | string
  | { min: [Size, Size] }
  | { max: [Size, Size] }
  | { add: [Size, Size] }
  /** Fails validation when the first value is smaller than the second. */
  | { subtract: [Size, Size] }
  | { multiply: [Size, Size] }
  /** Rounds down. Fails validation when the divisor is zero. */
  | { divide: [Size, Size] }
  | { when: string; equals: number | string; then: Size; otherwise: Size }
  | { read: string }

// A buffer holds count blocks of width contiguous elements each, stride apart.
export interface Extent {
  count: Size
  width?: Size
  stride?: Size
  components?: number
  /** All active elements are replaced without reading them. onSuccess means
   * an integer status of zero writes everything and failure writes nothing. */
  overwrite?: true | 'onSuccess' | { zero: string }
  values?: { min: number; max: Size }
}
/** Synchronous on the calling thread unless async is set. */
export interface CallbackRule {
  /** Name of the outer void * passed back by C, if present. */
  context?: string
  async?: {
    mode: 'once' | 'retained'
    /** Native unregistration function accepting the returned registration ID. */
    cancel?: string
    /** Registration result indicating that no subscription was created. */
    failure?: number
    /** Immediate C return value independent of the deferred JS notification. */
    reply?: number | { argument: number }
    /** Nonblocking queue size. Overflow drops the newest notification. */
    capacity?: number
  }
  nullable?: boolean
  /** Native return value on a JS exception. Defaults to 1 for int callbacks. */
  abort?: number
  /** Zero-based callback string-vector argument -> count argument. */
  arrays?: Record<number, number>
  /** Zero-based callback arguments pointing to one number each. Real values
   * arrive as a number, complex values as separate real and imaginary parts. */
  scalars?: number[]
  /** The int result is a truth value. The JS function must return a boolean. */
  logical?: boolean
}
export interface ParameterRule {
  callback?: CallbackRule
  /** One writable scalar or a borrowed const char ** result. */
  out?: boolean
  /** Supply a native int or NULL without exposing a JS argument. */
  fixed?: number | null
  name?: string
  element?: Numeric
  min?: number
  values?: number[] | string[]
}
export interface FunctionRule {
  family?: string
  parameters?: Record<string, ParameterRule>
  buffers?: Record<string, Extent>
  /** C predicates called after all buffer extents have been checked. A callback
   * argument arrives as 1, or 0 when null. */
  predicates?: { name: string; args: string[] }[]
  comparisons?: [Size, '<' | '<=', Size][]
  numberResult?: boolean
}
export interface BuildOptions {
  includeDirs?: string[]
  libraryDirs?: string[]
  link?: string[]
  defines?: string[]
  frameworks?: string[]
}
export interface Plugin extends BuildOptions {
  /** Trusted C declarations included after the library headers. */
  preamble?: string
  name: string
  symbols: string[]
  /** Additional declarations to bind only when present in the headers. */
  optionalSymbols?: string[]
  facade?: Facade
  describe?(fn: CFunction): FunctionRule
  emit?(functions: readonly Binding[]): { js: string; types: string }
}

/** Resolved plugin input and output, reusable without rerunning the plugin. */
export interface FunctionDescription {
  declaration: CFunction
  rule: FunctionRule
  binding: Binding
}

export interface PublicFunction {
  name: string
  group: string
  /** Supply this native handle through the factory's context callback. */
  context?: string
  /** Return the native result, discard it, or unwrap a scalar marked out. */
  returns?: 'result' | 'void' | { out: string }
  /** Forward matching integer status codes to the factory's error handler. */
  error?: 'nonzero' | { atMost: number }
}

export interface Facade {
  factory: string
  map(fn: Binding): PublicFunction
}
