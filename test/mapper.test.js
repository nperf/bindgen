import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
test('mapper lifecycle and source spans', () => {
  const input = ['initialize', 'openProject', 'transform', 'closeProject']
    .map((method, id) => {
      const body = JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params: { positionEncodings: ['utf-16'], content: 'sum\nsignum' },
      })
      return 'Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body
    })
    .join('')
  const output = execFileSync(process.execPath, ['dist/mapper.js'], {
    input,
    encoding: 'utf8',
  })
  const results = output
    .split(/Content-Length: \d+\r\n\r\n/)
    .slice(1)
    .map((s) => JSON.parse(s).result)
  assert.equal(results[0].positionEncoding, 'utf-16')
  assert.deepEqual(results[1], {})
  assert.equal(
    results[2].text,
    'export { sum, signum, } from "./build/index.js";\n',
  )
  assert.deepEqual(results[2].mappings[1], [14, 6, 4, 6, 0])
  assert.equal(results[3], null)
})

test('header mapper uses editor content, documentation and UTF-16 offsets', () => {
  const content =
    '// π 🚀\n/** Square the input. */\ndouble square(double value);'
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'transform',
    params: {
      fileName: process.cwd() + '/unsaved.h',
      content,
    },
  })
  const { result } = JSON.parse(
    execFileSync(process.execPath, ['dist/mapper.js'], {
      input: body + '\n',
      encoding: 'utf8',
    }),
  )
  assert.match(result.text, /Square the input/)
  assert.match(result.text, /function square\(value: number\): number/)
  assert.deepEqual(result.mappings, [
    [result.text.indexOf('square'), 6, content.indexOf('square'), 6, 0],
  ])
})
