import type { Extent, FunctionRule } from './plugin.js'
import type { Library } from './config.js'

export type Options = Library & { root?: string }
export type Handle = NonNullable<Library['handles']>[number]
export type Field = { name: string; type: string }
export type Location = {
  offset?: number
  includedFrom?: { file: string }
  expansionLoc?: Location
}
export interface ClangNode {
  id: string
  kind: string
  name: string
  type: { qualType: string; desugaredQualType?: string }
  loc: Location
  inner?: ClangNode[]
  ownedTagDecl?: { id: string }
  tagUsed?: string
  completeDefinition?: boolean
  isBitfield?: boolean
  isImplicit?: boolean
  value?: string
  variadic?: boolean
  inline?: boolean
  storageClass?: string
  text?: string
}
export interface Declarations {
  functions: Map<string, ClangNode>
  aliases: Map<string, string>
  enums: Map<string, number[]>
  records: Map<string, Field[]>
  handles?: Map<string, Handle>
}
export type Numeric =
  | 'Uint8'
  | 'Float32'
  | 'Float64'
  | 'Int32'
  | 'Uint32'
  | 'BigInt64'
  | 'BigUint64'
export type Role =
  | 'i'
  | 'u'
  | 'big'
  | 'ubig'
  | 'r'
  | 'c'
  | 'e'
  | 'v'
  | 'w'
  | 'callback'
  | 'context'
  | 'fixed'
  | 'output'
  | 'handle'
  | 'struct'
  | 'string'
export interface Argument {
  id: string
  param: string
  local: string
  c: string
  role: Role
  ts: string
  array: Numeric | null
  /** C type of a complex scalar supplied as an interleaved typed array. */
  complex?: string
  handle?: Handle
  fields?: Field[]
  direction: 'in' | 'inout' | 'out'
  callback?: import('./callbacks.js').Callback
  fixed?: number | null
  output?: Numeric | 'string' | 'handle'
  extent?: Extent
  minimum?: number
  values?: number[] | string[]
}
export interface Binding {
  name: string
  family?: string
  predicates?: FunctionRule['predicates']
  comparisons?: FunctionRule['comparisons']
  result: Numeric | 'void' | 'handle' | 'string'
  owner?: Handle
  args: Argument[]
  signature: string
  documentation?: string
  location: Location
}

export function inputs(fn: Binding) {
  return fn.args.filter((a) => !['context', 'fixed', 'output'].includes(a.role))
}
