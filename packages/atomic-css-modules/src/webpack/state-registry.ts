/**
 * Hands plugin state to loaders by id. Lives on `globalThis` because the
 * bundler may load loader files as separate module instances from the plugin
 * (e.g. when a CommonJS config `require()`s the plugin and loaders run as ESM).
 */
import type { AtomicPluginState } from '../plugin-state.js'

declare global {
  var __atomicCssModulesStates: Map<string, AtomicPluginState> | undefined
}

function states(): Map<string, AtomicPluginState> {
  globalThis.__atomicCssModulesStates ??= new Map()
  return globalThis.__atomicCssModulesStates
}

export interface LoaderOptions {
  stateId: string
  /** Included so persistent bundler caches miss when atomization options change. */
  cacheVersion: string
  /** True when a preprocessor loader has already compiled this file. */
  compiled?: boolean
  /** Placeholder class emitted when Rspack CssExtractRspackPlugin defers registry injection to processAssets. */
  placeholder?: string
}

export function registerState(
  state: AtomicPluginState,
  stateId: string,
  cacheVersion: string
): LoaderOptions {
  states().set(stateId, state)
  return { stateId, cacheVersion }
}

export function resolveState(options: LoaderOptions): AtomicPluginState {
  const state = states().get(options.stateId)
  if (!state) {
    throw new Error(
      'atomic-css-modules: loader used without AtomicCssModulesWebpackPlugin'
    )
  }
  return state
}
