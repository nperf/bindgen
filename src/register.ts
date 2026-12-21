import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { forHeader } from './config.js'
import { cachedModule } from './cache.js'
import { transform } from './manifest.js'

registerHooks({
  load(url, context, next) {
    if (url.startsWith('file:') && url.endsWith('.h')) {
      const entry = cachedModule(forHeader(fileURLToPath(url), process.cwd()))
      return {
        format: 'module',
        source: 'export * from ' + JSON.stringify(entry),
        shortCircuit: true,
      }
    }
    if (!url.startsWith('file:') || !url.endsWith('.bindgen'))
      return next(url, context)
    const { text: source, diagnostics } = transform(
      readFileSync(new URL(url), 'utf8'),
    )
    if (diagnostics.length)
      throw new SyntaxError(url + ': ' + diagnostics[0].messageText)
    return { format: 'module', source, shortCircuit: true }
  },
})
