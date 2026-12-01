/**
 * webpack 5 / Rspack plugin wrapper around the core atomic CSS Modules
 * pipeline.
 *
 * The registry is a stub CSS file shipped with the package. A loader fills
 * it from the shared scan cache on every compilation, and a JS loader imports
 * it from any module that loads a matching CSS module. Because its name is not
 * `*.module.css`, css-loader treats it as global CSS, so atom class names
 * stay unscoped.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createAtomicPluginState,
  isJsModule,
  type AtomicCssModulesPluginOptions,
  type AtomicPluginState,
} from './plugin-state.js'
import {
  INJECT_LOADER_PATH,
  REGISTRY_LOADER_PATH,
  REGISTRY_STUB_PATH,
  REWRITE_LOADER_PATH,
} from './webpack/paths.js'
import { registerState, type LoaderOptions } from './webpack/state-registry.js'

export type { AtomicCssModulesPluginOptions } from './plugin-state.js'
export { REGISTRY_STUB_PATH } from './webpack/paths.js'

interface AsyncHook {
  tapPromise(name: string, fn: () => Promise<void>): void
}

interface CompilationLike {
  modules: Iterable<unknown>
  rebuildModule(module: unknown, callback: (error?: Error | null) => void): void
}

/** The subset of the webpack/Rspack compiler the plugin uses. */
export interface CompilerLike {
  context: string
  modifiedFiles?: ReadonlySet<string>
  removedFiles?: ReadonlySet<string>
  options: {
    mode?: string
    devtool?: false | string
    entry?: unknown
    module: { rules: unknown[] }
  }
  hooks: {
    beforeRun: AsyncHook
    watchRun: AsyncHook
    finishMake: {
      tapPromise(
        name: string,
        fn: (compilation: unknown) => Promise<void>
      ): void
    }
    thisCompilation?: {
      tap(name: string, fn: (compilation: unknown) => void): void
    }
  }
  webpack?: {
    sources?: {
      ReplaceSource?: new (
        source: unknown,
        name?: string
      ) => {
        replace(start: number, end: number, newValue: string): void
      }
    }
  }
  getInfrastructureLogger(name: string): { info(message: string): void }
}

const PLUGIN_NAME = 'atomic-css-modules'

export class AtomicCssModulesWebpackPlugin {
  private readonly options: AtomicCssModulesPluginOptions
  private readonly state: AtomicPluginState

  constructor(options: AtomicCssModulesPluginOptions = {}) {
    this.options = options
    this.state = createAtomicPluginState(options)
  }

  /**
   * Deterministic version string combining package version and atomization
   * options. Can be wired into webpack/Rspack `cache.version`.
   */
  get cacheVersion(): string {
    return computeCacheKey(this.options, this.options.debugNames)
  }

  apply(compiler: CompilerLike): void {
    const state = this.state
    const debugNames =
      this.options.debugNames ?? compiler.options.mode === 'development'
    const cacheKey = computeCacheKey(this.options, debugNames)
    const stateId = stableStateId(compiler, cacheKey)
    const loaderOptions = registerState(state, stateId, cacheKey)
    const placeholder = usesRspackExtract(compiler)
      ? `__atomic_registry_${stateId}__`
      : undefined
    const registryLoaderOptions: LoaderOptions = placeholder
      ? { ...loaderOptions, placeholder }
      : loaderOptions
    let reported = false
    let ready = false
    let rebuilding = false

    splicePreprocessorRewrite(compiler.options.module.rules, loaderOptions)
    compiler.options.module.rules.push(
      {
        enforce: 'pre',
        test: (filePath: string) =>
          state.isMatchingCssModule(filePath) &&
          !isPreprocessorSource(filePath),
        use: [{ loader: REWRITE_LOADER_PATH, options: loaderOptions }],
      },
      {
        enforce: 'pre',
        test: (filePath: string) => filePath === REGISTRY_STUB_PATH,
        use: [{ loader: REGISTRY_LOADER_PATH, options: registryLoaderOptions }],
      },
      {
        enforce: 'pre',
        test: isJsModule,
        exclude: /node_modules/,
        use: [{ loader: INJECT_LOADER_PATH, options: loaderOptions }],
      }
    )

    const sync = async (): Promise<void> => {
      state.resetCompilationFiles()
      const cacheCleared = state.configure({
        // Resolved module paths are realpaths; a symlinked context would not match.
        root: await resolveContextRoot(compiler.context),
        debugNames,
        sourceMap: Boolean(compiler.options.devtool),
      })
      const modified = compiler.modifiedFiles
      const removed = compiler.removedFiles
      const canPatch = ready && !cacheCleared && modified && removed
      if (canPatch) {
        await state.applyWatchChanges(modified, removed)
      } else {
        const report = await state.syncFromDisk()
        ready = true
        if (!reported) {
          reported = true
          compiler
            .getInfrastructureLogger(PLUGIN_NAME)
            .info(state.formatReport(report))
        }
      }
      for (const filePath of state.takeRemappedFiles()) {
        const mod = state.builtModule(filePath)
        if (mod) invalidateBuild(mod)
      }
    }

    if (placeholder) {
      tapPlaceholderReplacement(compiler, state, placeholder)
    }
    compiler.hooks.beforeRun.tapPromise(PLUGIN_NAME, sync)
    compiler.hooks.watchRun.tapPromise(PLUGIN_NAME, sync)
    compiler.hooks.finishMake.tapPromise(PLUGIN_NAME, async (compilation) => {
      if (rebuilding || !isCompilation(compilation)) return
      const paths = compilationModulePaths(compilation, state)
      if (paths.length > 0) state.useCompilationFiles(paths)
      if (placeholder) return
      if (state.emittedRegistryHash() === state.registryHash) return
      const patched = patchRegistryCss(compilation, state.registryCss)
      const registryModules = rebuildableRegistryModules(compilation)
      if (!patched && registryModules.length === 0) return
      rebuilding = true
      try {
        // Record the hash before rebuilding: a rebuild re-enters finishMake
        // from the loader, whereas the in-place content patch does not.
        state.noteEmittedRegistryHash(state.registryHash)
        await Promise.all(
          registryModules.map((mod) => rebuild(compilation, mod))
        )
        if (patched) patchRegistryCss(compilation, state.registryCss)
      } finally {
        rebuilding = false
      }
    })
  }
}

interface CssAsset {
  name: string
  source: { source(): string | Buffer }
}

interface AssetCompilation {
  getAssets(): CssAsset[]
  updateAsset(name: string, source: unknown): void
  hooks: {
    processAssets: {
      tap(options: { name: string; stage: number }, fn: () => void): void
    }
  }
}

const PROCESS_ASSETS_STAGE_OPTIMIZE = 100

function usesRspackExtract(compiler: CompilerLike): boolean {
  if (!('rspack' in compiler)) return false
  return rulesHaveCssExtract(compiler.options.module.rules)
}

function rulesHaveCssExtract(rules: unknown[]): boolean {
  for (const rule of rules) {
    if (!isLooseRule(rule)) continue
    if (Array.isArray(rule.oneOf) && rulesHaveCssExtract(rule.oneOf)) {
      return true
    }
    if (Array.isArray(rule.rules) && rulesHaveCssExtract(rule.rules)) {
      return true
    }
    const use = normalizeUse(rule)
    if (
      use?.some((entry) => /css-extract|cssextractloader/i.test(entry.loader))
    ) {
      return true
    }
  }
  return false
}

function tapPlaceholderReplacement(
  compiler: CompilerLike,
  state: AtomicPluginState,
  placeholder: string
): void {
  const hook = compiler.hooks.thisCompilation
  if (!hook) return
  const ReplaceSource = compiler.webpack?.sources?.ReplaceSource
  const pattern = new RegExp(`\\.${placeholder}\\s*\\{[^{}]*\\}\\n?`, 'g')

  hook.tap(PLUGIN_NAME, (compilation) => {
    if (!isAssetCompilation(compilation)) return
    compilation.hooks.processAssets.tap(
      { name: PLUGIN_NAME, stage: PROCESS_ASSETS_STAGE_OPTIMIZE },
      () => {
        const replacement = state.registryCss
        for (const asset of compilation.getAssets()) {
          if (!asset.name.endsWith('.css')) continue
          const raw = asset.source.source()
          const text = typeof raw === 'string' ? raw : raw.toString('utf8')
          pattern.lastIndex = 0
          const matches = [...text.matchAll(pattern)]
          if (matches.length === 0) continue

          if (ReplaceSource) {
            const replaced = new ReplaceSource(asset.source, asset.name)
            for (const [index, match] of matches.entries()) {
              const start = match.index
              if (start === undefined) continue
              const end = start + match[0].length - 1
              replaced.replace(start, end, index === 0 ? replacement : '')
            }
            compilation.updateAsset(asset.name, replaced)
          } else {
            let seen = false
            const next = text.replace(pattern, () => {
              if (seen) return ''
              seen = true
              return replacement
            })
            compilation.updateAsset(asset.name, {
              source: () => next,
              size: () => Buffer.byteLength(next),
            })
          }
        }
        state.noteEmittedRegistryHash(state.registryHash)
      }
    )
  })
}

function isAssetCompilation(value: unknown): value is AssetCompilation {
  if (typeof value !== 'object' || value === null) return false
  if (!('getAssets' in value) || typeof value.getAssets !== 'function') {
    return false
  }
  if (!('updateAsset' in value) || typeof value.updateAsset !== 'function') {
    return false
  }
  if (
    !('hooks' in value) ||
    typeof value.hooks !== 'object' ||
    value.hooks === null
  ) {
    return false
  }
  return (
    'processAssets' in value.hooks &&
    typeof value.hooks.processAssets === 'object' &&
    value.hooks.processAssets !== null &&
    'tap' in value.hooks.processAssets &&
    typeof value.hooks.processAssets.tap === 'function'
  )
}

async function resolveContextRoot(context: string): Promise<string> {
  try {
    return await realpath(context)
  } catch {
    return path.resolve(context)
  }
}

function stableStateId(compiler: CompilerLike, version: string): string {
  let entry = ''
  try {
    entry = JSON.stringify(compiler.options.entry) ?? ''
  } catch {
    entry = ''
  }
  return createHash('sha256')
    .update(compiler.context)
    .update('\0')
    .update(entry)
    .update('\0')
    .update(version)
    .digest('hex')
    .slice(0, 16)
}

const PREPROCESSOR_LOADER =
  /(?:^|[\\/])(?:less-loader|sass-loader|stylus-loader)(?:[\\/]|$)/

function isPreprocessorSource(filePath: string): boolean {
  return /\.(?:less|scss|sass|styl)$/i.test(filePath)
}

interface LooseRule {
  oneOf?: unknown
  rules?: unknown
  use?: unknown
  loader?: unknown
  options?: unknown
}

interface LoaderUse {
  loader: string
  options?: unknown
  [field: string]: unknown
}

function splicePreprocessorRewrite(
  rules: unknown[],
  loaderOptions: LoaderOptions
): void {
  for (const rule of rules) {
    if (!isLooseRule(rule)) continue
    if (Array.isArray(rule.oneOf)) {
      splicePreprocessorRewrite(rule.oneOf, loaderOptions)
    }
    if (Array.isArray(rule.rules)) {
      splicePreprocessorRewrite(rule.rules, loaderOptions)
    }
    const use = normalizeUse(rule)
    if (!use) continue
    const index = lastPreprocessor(use)
    if (index < 0) continue
    if (use.some((entry) => entry.loader === REWRITE_LOADER_PATH)) continue
    use.splice(index, 0, {
      loader: REWRITE_LOADER_PATH,
      options: { ...loaderOptions, compiled: true },
    })
    rule.use = use
    delete rule.loader
    delete rule.options
  }
}

function isLooseRule(value: unknown): value is LooseRule {
  return typeof value === 'object' && value !== null
}

function normalizeUse(rule: LooseRule): LoaderUse[] | undefined {
  if ('use' in rule && rule.use !== undefined) {
    if (typeof rule.use === 'function') return undefined
    return toUseList(rule.use)
  }
  if (typeof rule.loader === 'string') {
    return [
      {
        loader: rule.loader,
        ...(rule.options !== undefined ? { options: rule.options } : {}),
      },
    ]
  }
  return undefined
}

function toUseList(use: unknown): LoaderUse[] | undefined {
  if (typeof use === 'string') return [{ loader: use }]
  if (Array.isArray(use)) {
    const entries: LoaderUse[] = []
    for (const entry of use) {
      const normalized = toUseList(entry)
      if (!normalized) return undefined
      entries.push(...normalized)
    }
    return entries
  }
  if (typeof use === 'object' && use !== null && isLoaderEntry(use)) {
    return [{ ...use, loader: use.loader }]
  }
  return undefined
}

function isLoaderEntry(
  value: object
): value is Record<string, unknown> & { loader: string } {
  return 'loader' in value && typeof value.loader === 'string'
}

function lastPreprocessor(use: readonly LoaderUse[]): number {
  let found = -1
  for (const [index, entry] of use.entries()) {
    if (PREPROCESSOR_LOADER.test(entry.loader)) found = index
  }
  return found
}

/**
 * Cross-platform discovery of CSS Modules built in this compilation. Inspects
 * `mod.resource` and `[|!]`-delimited segments of `mod.identifier()` without
 * assuming POSIX leading slashes.
 */
function compilationModulePaths(
  compilation: CompilationLike,
  state: AtomicPluginState
): string[] {
  const found = new Set<string>()
  const consider = (raw: string): void => {
    const clean = raw.split('?')[0]?.trim()
    if (!clean || !path.isAbsolute(clean)) return
    if (state.isMatchingCssModule(clean)) found.add(clean)
  }

  for (const mod of compilation.modules) {
    if (typeof mod !== 'object' || mod === null) continue
    if ('resource' in mod) {
      const resource: unknown = Reflect.get(mod, 'resource')
      if (typeof resource === 'string') consider(resource)
    }
    const id = moduleIdentifier(mod)
    if (!id) continue
    for (const segment of id.split(/[|!]/)) consider(segment)
  }
  return [...found]
}

function rebuildableRegistryModules(compilation: CompilationLike): unknown[] {
  const modules: unknown[] = []
  for (const mod of compilation.modules) {
    const id = moduleIdentifier(mod)
    if (!id || id.startsWith('css|')) continue
    if (id.includes(REGISTRY_STUB_PATH) || id.includes('registry.css')) {
      modules.push(mod)
    }
  }
  return modules
}

function isCompilation(value: unknown): value is CompilationLike {
  if (typeof value !== 'object' || value === null) return false
  if (!('modules' in value) || !('rebuildModule' in value)) return false
  return (
    typeof value.rebuildModule === 'function' &&
    typeof value.modules === 'object' &&
    value.modules !== null &&
    Symbol.iterator in value.modules
  )
}

function moduleIdentifier(mod: unknown): string | undefined {
  if (typeof mod !== 'object' || mod === null) return undefined
  if (!('identifier' in mod) || typeof mod.identifier !== 'function') {
    return undefined
  }
  const id: unknown = Reflect.apply(mod.identifier, mod, [])
  return typeof id === 'string' ? id : undefined
}

/** webpack MiniCssExtractPlugin stores registry CSS on its `css|...` module. */
function patchRegistryCss(compilation: CompilationLike, css: string): boolean {
  const next = Buffer.from(css)
  let patched = false
  for (const mod of compilation.modules) {
    if (typeof mod !== 'object' || mod === null) continue
    const id = moduleIdentifier(mod)
    if (!id?.startsWith('css|') || !id.includes('registry.css')) continue
    if (!isRegistryCssModule(mod)) continue
    mod.content = next
    mod._needBuild = true
    patched = true
  }
  return patched
}

interface RegistryCssModule {
  content: Buffer | Uint8Array | string
  _needBuild?: boolean
}

function isRegistryCssModule(mod: object): mod is RegistryCssModule {
  if (!('content' in mod)) return false
  const content = mod.content
  return (
    typeof content === 'string' ||
    Buffer.isBuffer(content) ||
    content instanceof Uint8Array
  )
}

function rebuild(compilation: CompilationLike, mod: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    compilation.rebuildModule(mod, (error) => {
      if (error) reject(error)
      else resolve()
    })
  })
}

let cachedPkgVersion: string | undefined

function packageVersion(): string {
  if (cachedPkgVersion !== undefined) return cachedPkgVersion
  const candidates = [
    fileURLToPath(new URL('../package.json', import.meta.url)),
    fileURLToPath(new URL('../../package.json', import.meta.url)),
  ]
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    try {
      const parsed: unknown = JSON.parse(readFileSync(candidate, 'utf8'))
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        'version' in parsed &&
        typeof parsed.version === 'string'
      ) {
        cachedPkgVersion = parsed.version
        return cachedPkgVersion
      }
    } catch {
      // Fall through to default
    }
  }
  cachedPkgVersion = '0.0.0'
  return cachedPkgVersion
}

function computeCacheKey(
  options: AtomicCssModulesPluginOptions,
  debugNames: boolean | undefined
): string {
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        version: packageVersion(),
        include: options.include ?? null,
        exclude: options.exclude ?? null,
        conflicts: options.conflicts ?? 'allow',
        customAtRules: options.customAtRules ?? null,
        strict: options.strict === true,
        debugNames: debugNames ?? null,
      })
    )
    .digest('hex')
    .slice(0, 16)
  return `${packageVersion()}:${digest}`
}

function invalidateBuild(mod: object): void {
  if (!('invalidateBuild' in mod)) return
  const method: unknown = Reflect.get(mod, 'invalidateBuild')
  if (typeof method !== 'function') return
  Reflect.apply(method, mod, [])
}
