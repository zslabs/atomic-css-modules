/**
 * Fills the registry stub from the shared scan cache.
 *
 * When Rspack `CssExtractRspackPlugin` is active (`options.placeholder`),
 * emits a single deterministic placeholder rule that `processAssets` replaces
 * via `ReplaceSource` once all modules (including `.module.less`) have built
 * and compilation-scoped filtering has run.
 */
import type { LoaderContext } from './loader-context.js'
import { resolveState } from './state-registry.js'

export default function registryLoader(this: LoaderContext): void {
  const options = this.getOptions()
  const state = resolveState(options)
  this.cacheable(false)
  for (const filePath of state.registryDependencies()) {
    this.addDependency(filePath)
  }
  if (options.placeholder) {
    this.callback(null, `.${options.placeholder} { --atomic-registry: 0; }\n`)
    return
  }
  state.noteEmittedRegistryHash(state.registryHash)
  this.callback(null, state.registryCss)
}
