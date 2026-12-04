import { existsSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

function sibling(relative: string): string {
  return fileURLToPath(new URL(relative, import.meta.url))
}

/**
 * The ESM build emits loaders next to `paths.js` (`dist/webpack/`).
 * The CommonJS bundle lives in `dist/cjs/` and resolves those same files.
 */
function resolveExisting(candidates: readonly string[]): string {
  for (const candidate of candidates) {
    const resolved = sibling(candidate)
    if (existsSync(resolved)) return resolved
  }
  return sibling(candidates[0] ?? '.')
}

function loader(name: string): string {
  return resolveExisting([`./${name}`, `../webpack/${name}`])
}

/**
 * Stub stylesheet shipped with the package. Realpathed so it matches
 * webpack's `resourcePath`, which is a realpath even when the package
 * is installed through a symlink.
 */
export const REGISTRY_STUB_PATH = realpathSync.native(
  resolveExisting(['../../registry.css', '../registry.css'])
)
export const REWRITE_LOADER_PATH = loader('rewrite-loader.js')
export const REGISTRY_LOADER_PATH = loader('registry-loader.js')
export const INJECT_LOADER_PATH = loader('inject-loader.js')
