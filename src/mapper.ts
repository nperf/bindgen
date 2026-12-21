import { transform } from './manifest.js'

import { dirname } from 'node:path'
import { forHeader } from './config.js'
import { analyze, prepare, typescript } from './library.js'

const projects = new Map<string, string>()
function handle(
  method: string,
  params: {
    projectHandle: string
    configFileName?: string
    fileName: string
    content: string
  },
) {
  switch (method) {
    case 'initialize':
      return { positionEncoding: 'utf-16', diagnosticSource: 'bindgen' }
    case 'openProject':
      if (params.configFileName)
        projects.set(params.projectHandle, dirname(params.configFileName))
      return {}
    case 'transform':
      if (!params.fileName?.endsWith('.h')) return transform(params.content)
      try {
        const config = forHeader(
          params.fileName,
          projects.get(params.projectHandle) ?? process.cwd(),
        )
        return typescript(analyze(prepare(config), params), params.content)
      } catch (error) {
        return {
          text: 'export {};',
          extension: '.ts',
          mappings: [],
          diagnostics: [
            {
              messageText:
                error instanceof Error ? error.message : String(error),
              start: 0,
              length: 0,
              code: 3,
            },
          ],
        }
      }
    case 'closeProject':
      projects.delete(params.projectHandle)
      return null
    default:
      throw Error('Unknown method: ' + method)
  }
}

let pending = Buffer.alloc(0)
process.stdin.on('data', (chunk) => {
  pending = Buffer.concat([pending, chunk])
  while (pending.length) {
    const line = pending.indexOf(10)
    if (line < 0) return
    const framed = pending[0] !== 123
    let start = 0,
      end = line,
      next = line + 1
    if (framed) {
      const sep = pending.indexOf('\r\n\r\n')
      if (sep < 0) return
      const length = /content-length:\s*(\d+)/i.exec(
        pending.toString('ascii', 0, sep),
      )
      if (!length) throw Error('Missing Content-Length')
      start = sep + 4
      end = next = start + Number(length[1])
      if (pending.length < end) return
    }
    const { id, method, params } = JSON.parse(
      pending.toString('utf8', start, end),
    )
    pending = pending.subarray(next)
    if (id === undefined) continue
    const response: Record<string, unknown> = { jsonrpc: '2.0', id }
    try {
      response.result = handle(method, params)
    } catch (e) {
      response.error = {
        code: -32602,
        message: e instanceof Error ? e.message : String(e),
      }
    }
    const body = JSON.stringify(response)
    process.stdout.write(
      framed
        ? 'Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body
        : body + '\n',
    )
  }
})
