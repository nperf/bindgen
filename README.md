# @nperf/bindgen

Generate Node-API or WebAssembly bindings from C headers. Both targets expose ES modules with TypeScript declarations. Clang reads the declarations. Consumer projects supply their own headers, link settings and rules for C semantics that a prototype cannot express.

## Run the standalone example

Use Node 24, Clang and Node development headers on a 64-bit LP64 system. Set `CLANG` or `NODE_INCLUDE` to override discovery. The generator has no runtime npm dependencies.

```sh
npm ci
npm test
node dist/build.js generate examples/build --config examples/bindgen.config.ts
cd examples
node --import @nperf/bindgen/register demo.js
node --import @nperf/bindgen/register headers.ts
```

The first example prints 42 using a list of exports in `math.bindgen` that resolves to the adjacent `build/index.js`. The second imports `kernels.h` directly and scales a typed array in place. From a consumer with the generator installed, run `tsc --runExternalCode`. The TypeScript 7.1 content mapper in [examples/tsconfig.json](examples/tsconfig.json) analyzes the same declarations without compiling the addon.

For a one-off build from the repository root, skip the config file entirely.

```sh
node dist/build.js build/kernels --header examples/kernels.h \
  --source examples/kernels.c --span scale.x=n,stride --span sum.x=n
```

Append function names or quoted prefix patterns like `'sum*'` to select symbols. Repeat `--include` for header search paths and `--link` for libraries. Output includes `index.js`, `index.d.ts`, `bindings.node`, generated C, package metadata and `abi.json`. Use a separate output directory for each target.

## WebAssembly

Set `backend: 'wasm'` in a library or pass `--backend wasm` to the CLI. The default is `node-api`. Install Emscripten for generation and put `emcc` on PATH or set `EMCC`. Use sources or libraries compiled for wasm32.

```sh
node dist/build.js build/web --backend wasm --header examples/kernels.h \
  --source examples/kernels.c --span scale.x=n,stride --span sum.x=n
```

```js
import { scale } from './build/web/index.js'
const x = new Float64Array([1, 2, 3])
scale(3, x, 1, 2) // x now contains [2, 4, 6]
```

The generated module embeds the Wasm binary and initializes once with top-level await. Calls are synchronous. Use an ES module environment with SIMD128 support. Browser apps import the generated JavaScript directly. The Node header import hook is for native builds.

The Wasm backend supports numeric scalars, enums, character flags, complex scalars, fixed arguments, typed arrays, numeric output pointers and synchronous callbacks with numeric arguments. It reads target headers with Emscripten, so `long` and `size_t` use 32-bit numbers and `long long` uses bigint. Factories returning an owned pointer produce opaque JS handles. Call the declared destructor to release a handle promptly. Garbage collection provides fallback cleanup. Strings, records, handle out parameters, asynchronous callbacks and callbacks with string arguments require Node-API. The runtime copies only the span up to the last required element and preserves interior padding. It reuses one scratch block of up to 16 MiB per Wasm instance. Larger requests are freed after the call. The Wasm heap itself can stay at its high-water mark. Views sharing writable bytes are rejected.

By default writable arrays are copied in both directions. Plugins may mark a buffer extent with `overwrite: true` only if every active element is written without reading its initial value. Use `overwrite: { zero: 'beta' }` for a guarantee conditional on a numeric scalar being zero. Use `overwrite: 'onSuccess'` for an int-returning function that fills the output on status zero and leaves it untouched otherwise. Padded outputs retain the input copy. Incorrect hints can expose stale scratch data, so leave this unset for partial writes or uncertain contracts.

A buffer dimension can combine integer parameters with `min`, `max`, arithmetic and conditional sizes. For example, `{ count: { when: 'mode', equals: 'F', then: { max: ['a', 'b'] }, otherwise: 1 } }` checks a full or single-element output. Declare the allowed character values on `mode`. The same rule controls native bounds checks and Wasm transfers.

## Write a consumer

Install the generator with `npm install -D @nperf/bindgen`. Put `bindgen.config.ts` at the project root and run `npx bindgen generate build`. Relative paths resolve from the config file. A simple project can use [spans alone](examples/bindgen.config.ts). For a reusable plugin, export an object implementing [Plugin](src/plugin.ts) from your own package.

```ts
import { defineLibrary, type Plugin } from '@nperf/bindgen'

const samples: Plugin = {
  name: 'samples',
  symbols: ['sum', 'scale'],
  describe(fn) {
    const stride = fn.name === 'scale' ? 'stride' : 1
    return { buffers: { x: { count: 'n', stride } } }
  },
}

export default defineLibrary({
  headers: ['kernels.h'],
  sources: ['kernels.c'],
  plugins: [samples],
})
```

- `symbols` selects declarations, including those from transitive headers. Two plugins cannot claim the same symbol. Without plugins the default selection covers declarations in the specified headers. Use `include` to narrow the selection.
- `describe` receives the C signature and parameters. It can name arguments, specify allowed values, describe buffer layouts and compare dimensions. A buffer contains `count` blocks of `width` elements spaced `stride` apart. Dimensions can refer to scalar arguments or read a length pointer with `{ read: 'capacity' }`.
- `emit` can add matching JavaScript helpers and declarations for the selected bindings. Set `generate.convenience` to false for just the native functions.
- A plugin can supply trusted C helpers in `preamble`. Return `predicates: [{ name: "valid", args: ["n", "x"] }]` from `describe` to validate input values after dimension and buffer checks. Use the exposed parameter names. A callback argument arrives as 1, or 0 when null. Helpers must read only validated input, leave buffers unchanged and return nonzero for valid arguments. A zero result raises a TypeError on native and Wasm.
- `includeDirs`, `libraryDirs`, `link`, `defines` and `frameworks` are combined from plugins and the project. A config can export an array of uniquely named libraries.
- For programmatic builds use `prepare(config)`, `analyze(plan)`, `typescript(ir)` and `build(plan, outputDirectory)`. The CLI, runtime hook and editor mapper use the same analysis.

### Function descriptions and optional declarations

`analyze(plan).descriptions` contains one serializable `{ declaration, rule, binding }` per selected function. Use the declaration for the original C types, the rule to reuse a plugin's validation policy, and the binding for resolved parameters, extents and results. A second plugin can return a saved rule from `describe` when its parameter names and types agree. Analysis still checks it against the new header. Keep any C helpers required by predicates in the second plugin's preamble.

Use `probeSymbols(plan)` for function names visible to Clang after processing includes and conditional declarations. No link step is performed. Add optional declarations to a plugin's `optionalSymbols` alongside required `symbols`. A missing optional declaration is omitted. A present declaration still has to pass validation. `analyze(plan).availability` lists the selected `available` and `missing` names. Builds using optional symbols also write `availability.json`. Check the linked library separately if exports can differ from its headers.

### Mapping a native API to public calls

A plugin can expose a named factory alongside the native functions. For example, given a borrowed handle `State *state` and a declaration `int read_value(State *state, int index, double *value)`, configure the handle as usual and add this plugin.

```ts
const readings: Plugin = {
  name: 'readings',
  symbols: ['read_value'],
  describe: () => ({ parameters: { value: { out: true } } }),
  facade: {
    factory: 'connect',
    map: () => ({
      group: 'sensor',
      name: 'read',
      context: 'state',
      returns: { out: 'value' },
      error: 'nonzero',
    }),
  },
}
```

Call `connect(() => state, status => { throw Error(String(status)) }).sensor.read(3)` to get a number. The generated factory takes a context getter when any mapping hides a borrowed handle, followed by a status handler when any mapping declares errors. The context type must agree across the factory. The getter runs once per mapped call requiring it.

Use `returns: 'result'` (default) to keep the C result, `'void'` to discard it or `{ out: 'value' }` to unwrap one scalar output. Use `error: 'nonzero'` or `error: { atMost: -1000 }` to pass matching integer results to the handler. Throw in the handler to stop the call. Other statuses can be returned unchanged. Asynchronous registrations and owned handle creation cannot be projected.

The same mapping generates JS, declarations and a public ABI file for each group, here `connect.sensor.json`. The original `abi.json` and native exports remain available. See [the executable example](test/facade.test.js).

### Direct header imports and caching

Run direct header imports from the project root with the mapper's tsconfig beside the bindgen config. Only run trusted configs and native code.

When you import a `.h` file with `@nperf/bindgen/register`, the hook compiles an addon and saves it in `node_modules/.cache/bindgen`. Set `BINDGEN_CACHE` to choose another directory. Later processes reuse the addon if the build inputs match. This cache is separate from the output of `bindgen generate`.

The hook checks preprocessed inputs, generator code, compiler, platform and resolved plugin output. It also checks the resolved library paths and contents of ordinary static archives (`.a`) linked by name. Replacing an archive in `libraryDirs` triggers a rebuild on the next run. Plugin analysis still runs on warm imports. Restart an already running Node process to load changed native code.

## Asynchronous and retained callbacks

Use `callback.async` when C can call back after registration returns or from a native thread. Each registration returns an object with a read-only native `result` and an idempotent `cancel(): boolean` method. Keep the subscription so you can release it. Dropping the JS object does **not** unsubscribe. Active subscriptions keep Node running.

For example, consider this API.

```c
unsigned int listen(void (*notify)(void *, int, const char *), void *data);
void unsubscribe(unsigned int registration);
```

Select `listen` in the plugin and return the following rule from `describe`. The unregistration declaration must be visible to Clang even if you leave it out of the exported symbols.

```ts
import type { FunctionRule } from '@nperf/bindgen'

const rule: FunctionRule = {
  parameters: {
    notify: {
      callback: {
        context: 'data',
        async: {
          mode: 'retained',
          cancel: 'unsubscribe',
          failure: 0,
          capacity: 64,
        },
      },
    },
  },
}
```

```ts
const subscription = listen((code, message) => console.log(code, message))
// When finished, unsubscribe and discard queued events.
subscription.cancel()
```

- **Lifetime.** Use `once` when the native API completes after a single notification. The binding releases its registration before invoking JS. Use `retained` for repeated events. This requires a cancellation function that takes the returned signed or unsigned 32-bit ID. A one-shot function can also return void and omit cancellation if the native operation completes independently.
- **Cancellation.** The first successful cancellation returns true. Later calls return false. Queued and late events are ignored. If no native cancellation function is configured, cancellation only suppresses delivery. Worker teardown releases active subscriptions. Native code must stop using the generated function pointer before the addon unloads.
- **Threading.** C must pass back the supplied opaque `void *` unchanged. The wrapper copies numeric values and nullable NUL-terminated strings before enqueueing. LP64 long and long long values arrive as bigint. JavaScript runs on the registering Node environment through a [Node-API thread-safe function](https://nodejs.org/api/n-api.html#asynchronous-thread-safe-function-calls). Registration does not support borrowed buffers, strings, handles or output pointers.
- **Return values.** For integer callbacks, configure `reply` as a native constant or `{ argument: 2 }` to immediately echo the third C callback parameter. JavaScript runs later and its return value is ignored. Use a synchronous callback when the C caller needs a decision from JS.
- **Errors and backpressure.** A configured `failure` return value throws during registration. If JS throws during delivery the subscription is cancelled and Node receives the exception through its uncaught exception handler. The nonblocking queue holds 1024 pending events by default. A full queue drops the newest notification. Choose capacity for the workload and avoid this mode when lossless delivery is required.

The sibling `bindgen-sdl` plugin demonstrates both modes with SDL3 timers. See [the callback tests](test/callbacks.test.js) for native fixtures covering data copying, cancellation and failure paths.

## Synchronous callbacks and output pointers

Use a plugin's `describe` method to specify the parts of a C declaration the compiler cannot infer. For example, given these declarations,

```c
int visit(int (*fn)(void *, int, const char **), void *data);
int measure(double input, double *value, const char **label);
```

the following rules hide the context pointer and allocate the output slots in the generated wrapper.

```ts
import type { FunctionRule, Plugin } from '@nperf/bindgen'

const visitor: Plugin = {
  name: 'visitor',
  symbols: ['visit', 'measure'],
  describe(fn): FunctionRule {
    if (fn.name === 'visit') {
      return { parameters: {
        fn: { callback: { context: 'data', arrays: { 2: 1 }, abort: 1 } },
      } }
    }
    return { parameters: { value: { out: true }, label: { out: true } } }
  },
}
```

Call `visit((count, strings) => 0)` or destructure `const { result, value, label } = measure(42)`. The wrapper initializes outputs to zero or null and copies borrowed strings into JS. Check the native `result` before using outputs if the C API signals errors through its return value.

- One inline or typedef callback per function is supported. In the default mode it must run synchronously on the calling thread. C must never store the callback or its context. Omit `context` for signatures without user data. Use `nullable: true` to allow a null callback.
- Callback parameters can be int, unsigned int, float, double, nullable C strings or counted string vectors. `arrays` maps each string vector index to its count index, starting at zero and including any context. Strings and arrays are copied for each call. Callbacks return void or int32.
- List callback arguments that point to one number in `scalars`. Real values arrive as a number and complex values as separate real and imaginary parts. Set `logical: true` if C treats the int result as a truth value. The JS function must then return a boolean. For `int (*select)(const double *, const double *)`, the rule `{ scalars: [0, 1], logical: true, abort: 0, nullable: true }` gives `((arg0: number, arg1: number) => boolean) | null`.
- C works on copies of typed arrays during a call with a callback, and outputs are copied back when it returns. If the callback throws, the arrays are left unchanged. Detaching or resizing an output buffer inside the callback raises a TypeError. Changes made to an output array inside the callback are overwritten.
- A JS exception stops further JS calls and is rethrown when C returns. An int callback returns `abort` to C on error (default 1). The wrapper prevents releasing a handle while a callback is using it. Functions that take a callback cannot create owned handles.
- Set `fixed: null` for a pointer that accepts NULL or `fixed: -1` for an int argument with a known sentinel. Fixed parameters are omitted from the JS signature.

### Owned outputs

For a factory declared as `int open_item(const char *name, Item **item)`, set the library's `handles` option to `[{ type: 'Item', create: 'open_item', out: 'item', destroy: 'close_item' }]`. The JS function returns the handle directly. A nonzero status throws after releasing any partial handle. Set `success` for an alternative success code. A null handle also throws. Omit `out` for a factory that returns `Item *` directly.

The destructor must accept one handle, return void or int and consume the handle even if it reports an error. Explicit release invalidates the wrapper. Unreleased objects have a finalizer. See [the standalone C fixtures](test/callbacks.test.js) for complete examples.

## Native boundary

The generator supports fixed prototypes, numeric scalars, complex scalars passed by value, enums, typed arrays, flat numeric structs, UTF-8 strings and owned opaque handles. Strings passed into C are temporary and limited to 4095 bytes. Returned `const char *` values must be borrowed, NUL-terminated strings or null.

Pass a C99 `float _Complex` or `double _Complex` argument as a `Float32Array` or `Float64Array` whose first two elements hold the real and imaginary parts. No buffer rule is needed. The value is copied before the call, so it may be a view into an output array. Complex return values are not supported. For pointers to complex values, set `element` on the parameter and `components: 2` on its buffer.

Every numeric buffer needs an extent. Wrappers check nonempty ordinary typed arrays, lengths, strides and overlapping writable views. Dimensions and intermediate sizes are bounded by INT_MAX. The consumer must supply correct extent and lifetime rules. C functions must finish using borrowed arguments before returning.

## Independent consumers

The nperf monorepo and the standalone examples use `@nperf/bindgen` as a development dependency. Run `npm ci && npm test` from the consumer repository root with its native libraries installed.

| Repository | Coverage |
| --- | --- |
| `nperf` | BLAS, LAPACK and FFT workspaces with Accelerate, OpenBLAS and FFTW providers |
| `bindgen-zlib` | Six system zlib functions, checksums and compression with output length pointers |
| `bindgen-sqlite` | 14 direct SQLite functions including database and statement outputs and row callbacks |
| `bindgen-sdl` | Two direct SDL3 timer functions with one-shot and retained notifications from a native thread |

The package root now exports the generator API. Import numerical functions from `@nperf/blas`, `@nperf/lapack` or `@nperf/fft` with a compatible provider installed.

## License

[MIT](LICENSE)
