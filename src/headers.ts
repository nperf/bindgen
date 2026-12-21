import type { ClangNode, Declarations } from './model.js'
import { execFileSync } from 'node:child_process'

// Parse the same headers and include paths used to compile the addon.
export function declarations(
  cc: string,
  include: string[],
  headers: string,
): Declarations {
  const dump = execFileSync(
    cc,
    [
      '-std=c11',
      ...include,
      '-x',
      'c',
      '-',
      '-fsyntax-only',
      '-Xclang',
      '-ast-dump=json',
    ],
    { input: headers, maxBuffer: 128 * 1024 * 1024 },
  )
  const functions: Declarations['functions'] = new Map()
  const aliases: Declarations['aliases'] = new Map()
  const enums: Declarations['enums'] = new Map()
  const records: Declarations['records'] = new Map()
  for (const decl of JSON.parse(dump.toString()).inner as ClangNode[]) {
    if (
      decl.kind === 'RecordDecl' &&
      decl.tagUsed === 'struct' &&
      decl.completeDefinition
    ) {
      const fields = (decl.inner ?? []).filter((f) => f.kind === 'FieldDecl')
      if (
        fields.length &&
        fields.every(
          (f) =>
            f.name &&
            !f.isBitfield &&
            ['int', 'float', 'double'].includes(f.type.qualType),
        )
      ) {
        const layout = fields.map((f) => ({
          name: f.name,
          type: f.type.qualType,
        }))
        records.set(decl.id, layout)
        if (decl.name) records.set('struct ' + decl.name, layout)
      }
    }
    if (decl.kind === 'EnumDecl' && decl.inner) {
      let next = 0
      const values = decl.inner
        .filter((d) => d.kind === 'EnumConstantDecl')
        .map((d) => {
          const value = d.inner ? Number(d.inner[0].value) : next
          next = value + 1
          return value
        })
      if (
        values.length &&
        values.every(
          (v) => Number.isInteger(v) && v >= -2147483648 && v <= 2147483647,
        )
      ) {
        enums.set(decl.id, values)
        if (decl.name) enums.set('enum ' + decl.name, values)
      }
    }
    if (decl.kind === 'TypedefDecl') {
      const fields =
        records.get(decl.inner?.[0]?.ownedTagDecl?.id ?? '') ??
        records.get(decl.type.qualType)
      if (fields) records.set(decl.name, fields)
      const values =
        enums.get(decl.inner?.[0]?.ownedTagDecl?.id ?? '') ??
        enums.get(decl.type.qualType)
      if (values) enums.set(decl.name, values)
    }
    if (decl.kind === 'TypedefDecl')
      aliases.set(decl.name, decl.type.desugaredQualType ?? decl.type.qualType)
    if (decl.kind === 'FunctionDecl' && !decl.isImplicit)
      functions.set(decl.name, decl)
  }
  return { functions, aliases, enums, records }
}

import type { CFunction } from './plugin.js'
export function declaration(ast: Declarations, name: string): CFunction {
  const fn = ast.functions.get(name)
  if (!fn) throw Error('Missing declaration for ' + name)
  const signature = fn.type.qualType
  if (fn.variadic || signature.endsWith('()'))
    throw Error(name + ': expected a fixed C prototype')
  const comment = fn.inner?.find((node) => node.kind === 'FullComment')
  const documentation = comment?.inner
    ?.flatMap((paragraph) => paragraph.inner ?? [])
    .map((node) => node.text?.trim())
    .filter(Boolean)
    .join(' ')
    .replaceAll('*/', '* /')
  return {
    name,
    signature,
    documentation,
    returns: signature.slice(0, signature.indexOf('(')).trim(),
    location: fn.loc.expansionLoc ?? fn.loc,
    parameters: (fn.inner ?? [])
      .filter((p) => p.kind === 'ParmVarDecl')
      .map((p, i) => ({
        name: p.name ?? 'arg' + i,
        type: p.type.qualType.replace(/\s+_(Nullable|Nonnull)\b/g, ''),
      })),
  }
}
