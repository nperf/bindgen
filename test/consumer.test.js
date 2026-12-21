import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

test('consumer imports a manifest through TypeScript and Node', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'bindgen-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const write = (name, text) => writeFileSync(join(cwd, name), text)
  mkdirSync(join(cwd, 'node_modules/@nperf'), { recursive: true })
  symlinkSync(
    fileURLToPath(new URL('../', import.meta.url)),
    join(cwd, 'node_modules/@nperf/bindgen'),
    'dir',
  )
  write('package.json', '{"type":"module"}')
  write(
    'tsconfig.json',
    JSON.stringify({
      compilerOptions: {
        module: 'NodeNext',
        strict: true,
        noEmit: true,
        types: [],
      },
      contentMappers: [{ package: '@nperf/bindgen', extensions: ['.bindgen'] }],
    }),
  )
  execFileSync(process.execPath, [
    'dist/build.js',
    join(cwd, 'build'),
    '--header',
    'examples/kernels.h',
    '--source',
    'examples/kernels.c',
    '--span',
    'sum.x=n',
    '--span',
    'scale.x=n,stride',
  ])
  write('math.bindgen', 'sum\nsignum')
  const demo = `
    import { sum, signum } from './math.bindgen'
    console.log(sum(2,new Float32Array([41,signum(10)])))
  `
  write('demo.js', demo)
  const run = () =>
    spawnSync(
      process.execPath,
      ['--import', '@nperf/bindgen/register', 'demo.js'],
      { cwd, encoding: 'utf8' },
    )
  const result = run()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), '42')
  write('math.bindgen', 'sum\n  bad-name\nsignum\nsum')
  assert.match(run().stderr, /SyntaxError: .*Invalid export: bad-name/)

  const version = execFileSync('tsc', ['--version'], { encoding: 'utf8' })
  const [major, minor] = version.match(/\d+/g).map(Number)
  if (major < 7 || (major === 7 && minor < 1)) {
    t.diagnostic('Compiler checks require TypeScript 7.1 or later')
    return
  }
  write(
    'demo.ts',
    demo +
      `
    // @ts-expect-error mixed precision
    sum(2,new Float64Array(2))
    // @ts-expect-error scale is absent from the manifest
    import { scale } from './math.bindgen'
  `,
  )
  const check = () =>
    spawnSync('tsc', ['--runExternalCode', '--pretty', 'false'], {
      cwd,
      encoding: 'utf8',
    })
  const malformed = check()
  assert.match(
    malformed.stdout,
    /math\.bindgen\(2,3\).*Invalid export: bad-name/,
  )
  assert.match(malformed.stdout, /math\.bindgen\(4,1\).*Duplicate export: sum/)
  write('math.bindgen', 'sum\nsignum\n  noSuchBinding')
  assert.match(check().stdout, /math\.bindgen\(3,3\).*TS2305.*noSuchBinding/)
  write('math.bindgen', 'sum\nsignum')
  const valid = check()
  assert.equal(valid.status, 0, valid.stdout + valid.stderr)
})
