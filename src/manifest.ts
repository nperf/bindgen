// A manifest is a whitespace-separated list of exports from a module next to it.
export function transform(content: string, source = './build/index.js') {
  let text = 'export { '
  const mappings = []
  const diagnostics = []
  const seen = new Set()
  for (const { 0: name, index } of content.matchAll(/\S+/g)) {
    const duplicate = seen.has(name)
    if (duplicate || !/^[a-zA-Z_]\w*$/.test(name)) {
      diagnostics.push({
        messageText:
          (duplicate ? 'Duplicate export: ' : 'Invalid export: ') + name,
        start: index,
        length: name.length,
        code: duplicate ? 2 : 1,
      })
      continue
    }
    seen.add(name)
    mappings.push([text.length, name.length, index, name.length, 0])
    text += name + ', '
  }
  return {
    text: text + '} from ' + JSON.stringify(source) + ';\n',
    extension: '.ts',
    mappings,
    diagnostics,
  }
}
