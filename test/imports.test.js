import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  cpSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

function project(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'bindgen imports '))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  mkdirSync(join(cwd, 'node_modules/@nperf'), { recursive: true })
  symlinkSync(
    fileURLToPath(new URL('../', import.meta.url)),
    join(cwd, 'node_modules/@nperf/bindgen'),
    'dir',
  )
  const write = (name, body) => writeFileSync(join(cwd, name), body)
  write('package.json', '{"type":"module"}')
  const opts = {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, BINDGEN_CACHE: join(cwd, 'cache') },
  }
  const run = () =>
    execFileSync(
      process.execPath,
      ['--import', '@nperf/bindgen/register', 'headers.ts'],
      opts,
    )
  const check = () =>
    spawnSync('tsc', ['--runExternalCode', '--pretty', 'false'], opts)
  const [major, minor] = execFileSync('tsc', ['-v'], opts)
    .match(/\d+/g)
    .map(Number)
  return {
    cwd,
    write,
    run,
    check,
    modern: major > 7 || (major === 7 && minor >= 1),
  }
}
test('real header imports and configured builds agree across Node and TypeScript', (t) => {
  const { cwd, write, run, check, modern } = project(t)
  cpSync('examples', cwd, {
    recursive: true,
    filter: (path) => !path.includes('node_modules'),
  })
  assert.match(run(), /42\s+Float64Array\(2\) \[ 4, 6 \]/)
  const cli = fileURLToPath(new URL('../dist/build.js', import.meta.url))
  execFileSync(process.execPath, [cli, 'generate', 'dist'], { cwd })
  assert.ok(readdirSync(join(cwd, 'dist')).includes('bindings.node'))
  if (!modern) return
  const good = check()
  assert.equal(good.status, 0, good.stdout + good.stderr)
  write(
    'headers.ts',
    `import { scale } from './kernels.h'
scale(2,new Float32Array(2),1,1)`,
  )
  assert.match(check().stdout, /TS2345/)
})
test('warm imports reuse the addon and edits invalidate transitive dependencies', (t) => {
  const { cwd, write, run } = project(t)
  const count = () => readdirSync(join(cwd, 'cache')).length
  write('headers.ts', "import {get} from './test.h'; console.log(get())")
  write(
    'test.h',
    '#include "value.h"\nstatic inline int get(void){return VALUE;}',
  )
  write('value.h', '#define VALUE 5')
  assert.equal(run().trim(), '5')
  assert.equal(run().trim(), '5')
  assert.equal(count(), 1)
  write('value.h', '#define VALUE 6')
  assert.equal(run().trim(), '6')
  assert.equal(count(), 2)
})

test('header imports invalidate cached bindings when plugin output changes', (t) => {
  const { write, run } = project(t)
  write('demo.h', 'static inline int value(void) { return 42; }')
  write('headers.ts', "import {get} from './demo.h'; console.log(get())")
  for (const offset of [0, 1]) {
    write(
      'bindgen.config.js',
      `export default {headers:['demo.h'],plugins:[{
      name:'demo',symbols:['value'],
      emit:()=>({js:'export const get=()=>value()+${offset}',types:'export declare function get():number'})
    }]}`,
    )
    assert.equal(run().trim(), String(42 + offset))
  }
})

test('header imports track rebuilt and newly shadowed static libraries', (t) => {
  const { cwd, write, run } = project(t)
  const count = () => readdirSync(join(cwd, 'cache')).length
  write('demo.h', 'int value(void);')
  write('headers.ts', "import {value} from './demo.h'; console.log(value())")
  write(
    'bindgen.config.js',
    "export default {headers:['demo.h'],libraryDirs:['first','second'],link:['demo']}",
  )
  for (const dir of ['first', 'second']) mkdirSync(join(cwd, dir))
  function archive(dir, value) {
    write('demo.c', 'int value(void) { return ' + value + '; }')
    const clang =
      process.env.CLANG ||
      (process.platform === 'darwin' ? '/usr/bin/clang' : 'clang')
    execFileSync(clang, ['-fPIC', '-c', 'demo.c'], { cwd })
    execFileSync('ar', ['rcs', dir + '/libdemo.a', 'demo.o'], { cwd })
  }
  archive('second', 1)
  assert.equal(run().trim(), '1')
  assert.equal(run().trim(), '1')
  assert.equal(count(), 1)
  archive('second', 2)
  assert.equal(run().trim(), '2')
  assert.equal(count(), 2)
  archive('first', 3)
  assert.equal(run().trim(), '3')
  rmSync(join(cwd, 'first/libdemo.a'))
  assert.equal(run().trim(), '2')
  assert.equal(count(), 3)
  if (process.platform === 'linux') {
    write(
      'bindgen.config.js',
      `export default {headers:['demo.h'],plugins:[{
      name:'demo',symbols:['value'],libraryDirs:['second'],link:[':libdemo.a']
    }]}`,
    )
    assert.equal(run().trim(), '2')
    archive('second', 4)
    assert.equal(run().trim(), '4')
  }
})
