import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import {
  analyze,
  build,
  prepare,
  probeSymbols,
  typescript,
} from '@nperf/bindgen'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'bindgen-public-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(
    join(root, 'test.h'),
    `
#include <stdlib.h>
typedef struct State { int count; } State;
static inline State *start(void) { return calloc(1,sizeof(State)); }
static inline void stop(State *p) { free(p); }
static inline int value(int n, State *state, double *out) {
  *out = ++state->count + n;
  return n < 0 ? -1 : 0;
}
static inline int status(int n) { return n; }
#ifdef ENABLE
static inline int extra(int n) { return n; }
#endif
`,
  )
  const plugin = {
    name: 'test',
    symbols: ['value', 'status'],
    optionalSymbols: ['extra', 'absent'],
    describe: (fn) =>
      fn.name === 'value' ? { parameters: { out: { out: true } } } : {},
    facade: {
      factory: 'connect',
      map: ({ name }) =>
        name === 'value'
          ? {
              group: 'math',
              name: 'next',
              context: 'state',
              returns: { out: 'out' },
              error: 'nonzero',
            }
          : {
              group: 'other',
              name,
              error: { atMost: -10 },
              returns: name === 'extra' ? 'void' : 'result',
            },
    },
  }
  return {
    root,
    headers: ['test.h'],
    defines: ['ENABLE'],
    handles: [{ type: 'State', create: 'start', destroy: 'stop' }],
    plugins: [{ name: 'state', symbols: ['start', 'stop'] }, plugin],
  }
}

test('facade, public ABI and declarations share the same projection', async (t) => {
  const config = fixture(t)
  const plan = prepare(config)
  const ir = analyze(plan)
  const dir = join(config.root, 'out')
  build(plan, dir, ir)
  const read = (file) => JSON.parse(readFileSync(join(dir, file), 'utf8'))
  assert.deepEqual(read('availability.json'), {
    available: ['start', 'stop', 'value', 'status', 'extra'],
    missing: ['absent'],
  })
  const [fn] = read('connect.math.json')
  assert.equal(fn.name, 'next')
  assert.equal(fn.result, 'Float64')
  assert.deepEqual(
    fn.args.map((a) => a.id),
    ['n'],
  )
  assert.match(typescript(ir).text, /next\(n: number\): number;/)
  assert.match(typescript(ir).text, /extra\(n: number\): void;/)
  const mod = await import(pathToFileURL(join(dir, 'index.js')))
  const state = mod.start()
  const { math, other } = mod.connect(
    () => state,
    (rc) => {
      throw Error('status ' + rc)
    },
  )
  assert.equal(math.next(2), 3)
  assert.equal(math.next(2), 4)
  assert.throws(() => math.next(-1), /status -1/)
  assert.throws(() => math.next(1, 2), TypeError)
  assert.equal(other.status(-9), -9)
  assert.equal(other.status(4), 4)
  assert.throws(() => other.status(-10), /status -10/)
  assert.equal(other.extra(2), undefined)
  mod.stop(state)
})

test('reuse descriptions and probe active declarations without linking', (t) => {
  const config = fixture(t)
  const plan = prepare(config)
  assert.ok(probeSymbols(plan).includes('extra'))
  const ir = analyze(plan)
  const descriptions = JSON.parse(JSON.stringify(ir.descriptions))
  const value = descriptions.find((d) => d.declaration.name === 'value')
  assert.equal(value.binding.args[2].role, 'output')
  assert.equal(value.declaration.parameters[2].type, 'double *')
  const rules = new Map(descriptions.map((d) => [d.declaration.name, d.rule]))
  config.plugins[1].describe = (fn) => rules.get(fn.name)
  assert.deepEqual(analyze(plan).api, ir.api)
  config.defines = []
  assert.ok(!probeSymbols(prepare(config)).includes('extra'))
  assert.deepEqual(analyze(prepare(config)).availability.missing, [
    'extra',
    'absent',
  ])
  config.plugins[1].symbols.push('required')
  assert.throws(
    () => analyze(prepare(config)),
    /Missing declaration for required/,
  )
})

test('invalid projections fail before emitting code', (t) => {
  const config = fixture(t)
  const facade = config.plugins[1].facade
  const map = facade.map
  for (const [change, pattern] of [
    [{ name: 'bad-name' }, /Invalid facade/],
    [{ context: 'n' }, /borrowed context/],
    [{ returns: { out: 'n' } }, /scalar output/],
    [{ error: { atMost: NaN } }, /status limit/],
    [{ group: 'other', name: 'status' }, /duplicate public/],
  ]) {
    facade.map = (fn) =>
      fn.name === 'value' ? { ...map(fn), ...change } : map(fn)
    assert.throws(() => analyze(prepare(config)), pattern)
  }
})

test('all optional declarations can be absent', async (t) => {
  const { root, headers } = fixture(t)
  const plan = prepare({
    root,
    headers,
    plugins: [{ name: 'optional', symbols: [], optionalSymbols: ['absent'] }],
  })
  const dir = join(root, 'out')
  assert.equal(build(plan, dir), 0)
  assert.deepEqual(
    Object.keys(await import(pathToFileURL(join(dir, 'index.js')))),
    [],
  )
  assert.match(readFileSync(join(dir, 'index.d.ts'), 'utf8'), /export \{\}/)
})
