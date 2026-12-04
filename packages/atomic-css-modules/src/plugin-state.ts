/**
 * Bundler-agnostic plugin state shared by the Vite, webpack/Rspack, and
 * PostCSS adapters.
 *
 * Owns include/exclude matching, the per-file scan cache, lazy registry
 * materialization, and per-module rewriting. Adapters wire these into their
 * own lifecycle hooks.
 */
import { promises as fs, realpathSync } from 'node:fs'
import path from 'node:path'
import { FileScanCache, contentHash } from './file-scan-cache.js'
import { isOverrideConflictError } from './override-conflicts.js'
import { formatAtomizationReport } from './report.js'
import { rewriteFiles } from './rewrite.js'
import type {
  AtomicCustomAtRules,
  AtomizationFailure,
  AtomizationReport,
  ConflictMode,
  SourceFile,
} from './types.js'

export interface AtomicCssModulesPluginOptions {
  /** Glob(s), relative to the project root, matching CSS Modules files to atomize. */
  include?: string | string[]
  /** Glob(s), relative to the project root, to exclude. */
  exclude?: string | string[]
  /**
   * Readable atom names (`color-red-a1b2c3`) instead of production hashes.
   * The trailing key hash keeps different at-rule conditions from colliding.
   * Defaults to true for `vite serve`, webpack/Rspack development mode, and `next dev`.
   */
  debugNames?: boolean
  /**
   * `"verbose"` also lists each skipped selector after the initial summary.
   * Defaults to `"summary"`.
   */
  report?: 'summary' | 'verbose'
  /**
   * Compile or expand a file before scan and atomize (e.g. design-token
   * at-rules or a preprocessor). Runs during disk sync and during rewrite when
   * the bundler has not already compiled the file.
   */
  preprocess?: (code: string, filePath: string) => string | Promise<string>
  /**
   * Same-file override conflict handling (`"allow"` default, `"skip"`, or `"error"`).
   */
  conflicts?: ConflictMode
  /**
   * Block-bodied custom at-rules passed through to lightningcss; statement
   * custom at-rules stay unknown so their trailing semicolons survive.
   */
  customAtRules?: AtomicCustomAtRules
  /** When true, one file's scan or rewrite error fails the build. */
  strict?: boolean
}

export interface RewrittenModule {
  code: string
  map?: string
}

export interface AtomicPluginState {
  readonly includePatterns: readonly string[]
  readonly moduleSuffixes: readonly string[]
  readonly root: string
  readonly registryCss: string
  readonly registryHash: string
  configure(settings: {
    root: string
    debugNames: boolean
    sourceMap: boolean
  }): boolean
  isMatchingCssModule(filePath: string): boolean
  cssModulePaths(): readonly string[]
  registryDependencies(): readonly string[]
  syncFromDisk(): Promise<AtomizationReport>
  applyFileChange(filePath: string): Promise<void>
  /**
   * Update the cache from a bundler watcher's file sets.
   * Returns false when no matching CSS module (or `@import`ed definition) changed.
   */
  applyWatchChanges(
    modified: ReadonlySet<string>,
    removed: ReadonlySet<string>
  ): Promise<boolean>
  useCompilationFiles(filePaths: readonly string[]): void
  resetCompilationFiles(): void
  takeRemappedFiles(): string[]
  rememberBuiltModule(filePath: string, module: object): void
  builtModule(filePath: string): object | undefined
  noteEmittedRegistryHash(hash: string): void
  emittedRegistryHash(): string
  rewriteCssModule(
    filePath: string,
    code: string,
    compiled?: boolean
  ): Promise<RewrittenModule | null>
  formatReport(report: AtomizationReport): string
}

const DEFAULT_INCLUDE = ['**/*.module.css']
const DEFAULT_EXCLUDE = ['**/node_modules/**']

export function isJsModule(filePath: string): boolean {
  return /\.[cm]?[jt]sx?$/.test(filePath)
}

export function toPosixPath(filePath: string): string {
  return filePath.replaceAll('\\', '/')
}

const realpathMemo = new Map<string, string>()

/**
 * Resolves symlinks and Windows 8.3 short paths (`RUNNER~1` -> `runneradmin`)
 * so `root`, bundler `resourcePath`s, and watcher events agree on one key
 * even when a file has just been deleted (via parent directory realpath).
 */
export function canonicalPath(filePath: string): string {
  const resolved = path.resolve(filePath)
  const cached = realpathMemo.get(resolved)
  if (cached !== undefined) return cached
  try {
    const real = realpathSync.native(resolved)
    realpathMemo.set(resolved, real)
    return real
  } catch {
    try {
      return path.join(
        realpathSync.native(path.dirname(resolved)),
        path.basename(resolved)
      )
    } catch {
      return resolved
    }
  }
}

const matchGlobFn = path.posix.matchesGlob ?? path.matchesGlob

function matchesAny(posixPath: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) =>
    matchGlobFn(posixPath, toPosixPath(pattern))
  )
}

export async function findMatchingFiles(
  root: string,
  includePatterns: readonly string[],
  excludePatterns: readonly string[],
  forceFallback = false
): Promise<string[]> {
  if (!forceFallback && typeof fs.glob === 'function') {
    const matches = fs.glob([...includePatterns], {
      cwd: root,
      exclude: [...excludePatterns],
    })
    const filePaths: string[] = []
    for await (const match of matches) filePaths.push(path.resolve(root, match))
    return filePaths
  }

  // Node 20 fallback (`fs.promises.glob` arrived in Node 22.0.0).
  const found: string[] = []
  async function walk(dir: string): Promise<void> {
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (isEnoent(error)) return
      throw error
    }
    await Promise.all(
      entries.map(async (entry) => {
        const fullPath = path.join(dir, entry.name)
        const relPosix = toPosixPath(path.relative(root, fullPath))
        if (entry.isDirectory()) {
          if (
            entry.name === '.git' ||
            matchesAny(relPosix, excludePatterns) ||
            matchesAny(`${relPosix}/x`, excludePatterns)
          ) {
            return
          }
          await walk(fullPath)
          return
        }
        if (!entry.isFile()) return
        if (
          matchesAny(relPosix, includePatterns) &&
          !matchesAny(relPosix, excludePatterns)
        ) {
          found.push(fullPath)
        }
      })
    )
  }
  await walk(root)
  return found
}

/**
 * Extracts CSS module suffixes (`.module.css`, `.module.less`, `.m.css`, etc.)
 * from `include` globs so JS import detection works beyond `.module.css`.
 */
export function moduleSuffixes(patterns: readonly string[]): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  const add = (raw: string): void => {
    const lower = raw.toLowerCase()
    if (seen.has(lower)) return
    seen.add(lower)
    found.push(lower)
  }

  for (const pattern of patterns) {
    let matchedCompound = false
    for (const match of pattern.matchAll(/\.(?:module|m)\.[a-z0-9]+/gi)) {
      if (match[0]) {
        add(match[0])
        matchedCompound = true
      }
    }
    if (matchedCompound) continue
    const trailing = /(\.[a-z0-9]+)$/i.exec(pattern.trim())
    if (trailing?.[1]) add(trailing[1])
  }

  if (found.length === 0) found.push('.module.css')
  return found
}

/** True for JS/TS modules that reference a CSS module suffix but not the registry yet. */
export function needsRegistryImport(
  filePath: string,
  code: string,
  registryId: string,
  suffixes: readonly string[] = ['.module.css']
): boolean {
  const normalizedRegistryId = toPosixPath(registryId)
  return (
    isJsModule(filePath) &&
    suffixes.some((suffix) => code.includes(suffix)) &&
    !code.includes(registryId) &&
    !code.includes(normalizedRegistryId)
  )
}

export function prependRegistryImport(
  code: string,
  registryId: string
): string {
  return `import ${JSON.stringify(toPosixPath(registryId))}\n${code}`
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  )
}

function canScanRawCss(filePath: string): boolean {
  return /\.(?:css|pcss|postcss)$/i.test(filePath)
}

export function createAtomicPluginState(
  options: AtomicCssModulesPluginOptions = {}
): AtomicPluginState {
  const includePatterns = options.include
    ? [options.include].flat()
    : DEFAULT_INCLUDE
  const excludePatterns = options.exclude
    ? [options.exclude].flat()
    : DEFAULT_EXCLUDE
  const preprocess = options.preprocess
  const strict = options.strict === true
  const suffixes = moduleSuffixes(includePatterns)

  let root = process.cwd()
  let debugNames = options.debugNames === true
  let sourceMap = false
  let emittedRegistryHash = ''
  let activeFiles: ReadonlySet<string> | undefined
  let activeSubsetRegistry: { css: string; hash: string } | undefined
  let inFlightSync: Promise<AtomizationReport> | undefined
  const builtModules = new Map<string, object>()
  const rewriteFailures = new Map<string, string>()
  const preprocessMemo = new Map<string, { rawHash: string; code: string }>()
  const cache = new FileScanCache({
    debugNames,
    conflicts: options.conflicts,
    customAtRules: options.customAtRules,
    strict: options.strict,
  })

  function canScanFromDisk(filePath: string): boolean {
    return preprocess !== undefined || canScanRawCss(filePath)
  }

  async function prepareSource(
    filePath: string,
    code: string
  ): Promise<SourceFile> {
    if (preprocess === undefined) return { filePath, code }
    const rawHash = contentHash(code)
    const memo = preprocessMemo.get(filePath)
    if (memo && memo.rawHash === rawHash) {
      return { filePath, code: memo.code }
    }
    const expanded = await preprocess(code, filePath)
    preprocessMemo.set(filePath, { rawHash, code: expanded })
    return { filePath, code: expanded }
  }

  function fail(filePath: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    rewriteFailures.set(filePath, message)
    cache.noteFailure(filePath, '', message)
    activeSubsetRegistry = undefined
  }

  function currentRegistry(): { css: string; hash: string } {
    if (activeFiles) {
      if (activeSubsetRegistry) return activeSubsetRegistry
      const subset = cache.registryFor(activeFiles)
      if (subset) {
        activeSubsetRegistry = subset
        return subset
      }
      return { css: '', hash: contentHash('') }
    }
    return cache.registry()
  }

  function normalizeToRoot(filePath: string): string {
    const resolved = path.resolve(filePath)
    const directRel = path.relative(root, resolved)
    if (
      directRel === '' ||
      (!directRel.startsWith('..') && !path.isAbsolute(directRel))
    ) {
      return resolved
    }
    const canonicalRoot = canonicalPath(root)
    const canonicalFile = canonicalPath(resolved)
    const canonicalRel = path.relative(canonicalRoot, canonicalFile)
    if (
      canonicalRel === '' ||
      (!canonicalRel.startsWith('..') && !path.isAbsolute(canonicalRel))
    ) {
      return path.join(root, canonicalRel)
    }
    return resolved
  }

  function isMatchingCssModule(filePath: string): boolean {
    const normalized = normalizeToRoot(filePath)
    const relativeId = toPosixPath(path.relative(root, normalized))
    if (
      relativeId === '' ||
      relativeId.startsWith('../') ||
      relativeId === '..' ||
      path.isAbsolute(relativeId)
    ) {
      return false
    }
    return (
      matchesAny(relativeId, includePatterns) &&
      !matchesAny(relativeId, excludePatterns)
    )
  }

  async function runSyncFromDisk(): Promise<AtomizationReport> {
    const rawPaths = await findMatchingFiles(
      root,
      includePatterns,
      excludePatterns
    )
    const filePaths = rawPaths.map((filePath) => normalizeToRoot(filePath))
    filePaths.sort((left, right) => left.localeCompare(right))
    cache.retain(filePaths)
    activeSubsetRegistry = undefined

    await Promise.all(
      filePaths.map(async (filePath) => {
        if (!canScanFromDisk(filePath)) return
        try {
          const code = await fs.readFile(filePath, 'utf8')
          const prepared = await prepareSource(filePath, code)
          if (cache.update(prepared)) rewriteFailures.delete(filePath)
        } catch (error) {
          if (isEnoent(error)) return
          if (strict || isOverrideConflictError(error)) throw error
          fail(filePath, error)
        }
      })
    )
    return cache.snapshot().report
  }

  function syncFromDisk(): Promise<AtomizationReport> {
    inFlightSync ??= runSyncFromDisk().finally(() => {
      inFlightSync = undefined
    })
    return inFlightSync
  }

  function invalidateImportedDependents(
    changed: ReadonlySet<string>
  ): string[] {
    const dependents = cache.dependentsOf(changed)
    for (const dep of dependents) {
      preprocessMemo.delete(dep)
      cache.invalidate(dep)
    }
    return dependents
  }

  async function applyWatchChanges(
    rawModified: ReadonlySet<string>,
    rawRemoved: ReadonlySet<string>
  ): Promise<boolean> {
    const modified = new Set([...rawModified].map(normalizeToRoot))
    const removed = new Set([...rawRemoved].map(normalizeToRoot))
    let dirty = false
    const allChanged = new Set([...modified, ...removed])
    const dependents = invalidateImportedDependents(allChanged)
    if (dependents.length > 0) dirty = true

    for (const filePath of removed) {
      preprocessMemo.delete(filePath)
      if (!cache.has(filePath)) continue
      cache.remove(filePath)
      dirty = true
    }

    const targets = new Set([...modified, ...dependents])
    const reads = await Promise.all(
      [...targets].map(async (filePath) => readIfCss(filePath))
    )
    const imported = await cssModulesImportedBy(modified, reads)
    for (const file of [...reads, ...imported]) {
      if (!file) continue
      if (file.code === undefined || !isMatchingCssModule(file.filePath)) {
        if (!cache.has(file.filePath)) continue
        cache.remove(file.filePath)
        dirty = true
        continue
      }
      try {
        const prepared = await prepareSource(file.filePath, file.code)
        if (cache.update(prepared)) {
          rewriteFailures.delete(file.filePath)
          dirty = true
        }
      } catch (error) {
        if (strict || isOverrideConflictError(error)) throw error
        fail(file.filePath, error)
        dirty = true
      }
    }

    if (!dirty) return false
    activeSubsetRegistry = undefined
    cache.reconcile()
    return true
  }

  async function readIfCss(
    filePath: string
  ): Promise<{ filePath: string; code?: string } | undefined> {
    if (!canScanFromDisk(filePath)) return undefined
    if (!isMatchingCssModule(filePath) && !cache.has(filePath)) return undefined
    try {
      return { filePath, code: await fs.readFile(filePath, 'utf8') }
    } catch (error) {
      if (!isEnoent(error)) throw error
      return { filePath }
    }
  }

  /** A new CSS module often arrives as an import in a changed JS file, and
   * the watcher does not list the CSS file itself. */
  async function cssModulesImportedBy(
    modified: ReadonlySet<string>,
    alreadyRead: Array<{ filePath: string } | undefined>
  ): Promise<Array<{ filePath: string; code?: string } | undefined>> {
    const seen = new Set(
      alreadyRead.flatMap((file) => (file ? [file.filePath] : []))
    )
    const extra = new Set<string>()
    const pattern = importPattern(suffixes)
    await Promise.all(
      [...modified].filter(isJsModule).map(async (filePath) => {
        let code: string
        try {
          code = await fs.readFile(filePath, 'utf8')
        } catch (error) {
          if (!isEnoent(error)) throw error
          return
        }
        for (const spec of code.matchAll(pattern)) {
          const request = spec[1]
          if (!request) continue
          const resolved = normalizeToRoot(
            path.isAbsolute(request)
              ? request
              : path.resolve(path.dirname(filePath), request)
          )
          if (!isMatchingCssModule(resolved) || seen.has(resolved)) continue
          extra.add(resolved)
        }
      })
    )
    return Promise.all([...extra].map((filePath) => readIfCss(filePath)))
  }

  async function applyFileChange(rawFilePath: string): Promise<void> {
    const filePath = normalizeToRoot(rawFilePath)
    const dependents = invalidateImportedDependents(new Set([filePath]))
    const toRefresh = isMatchingCssModule(filePath)
      ? [filePath, ...dependents]
      : dependents

    for (const target of toRefresh) {
      if (!canScanFromDisk(target)) continue
      try {
        const code = await fs.readFile(target, 'utf8')
        preprocessMemo.delete(target)
        const prepared = await prepareSource(target, code)
        cache.update(prepared)
        rewriteFailures.delete(target)
      } catch (error) {
        if (isEnoent(error)) {
          preprocessMemo.delete(target)
          cache.remove(target)
        } else if (strict || isOverrideConflictError(error)) {
          throw error
        } else {
          fail(target, error)
        }
      }
    }
    activeSubsetRegistry = undefined
    cache.reconcile()
  }

  async function rewriteCssModule(
    rawFilePath: string,
    code: string,
    compiled = false
  ): Promise<RewrittenModule | null> {
    const filePath = normalizeToRoot(rawFilePath)
    if (!isMatchingCssModule(filePath)) return null

    let source: SourceFile
    try {
      source =
        compiled || preprocess === undefined
          ? { filePath, code }
          : await prepareSource(filePath, code)
      if (cache.update(source)) {
        activeSubsetRegistry = undefined
      }
    } catch (error) {
      if (strict || isOverrideConflictError(error)) throw error
      fail(filePath, error)
      return null
    }

    const scan = cache.getScan(filePath)
    if (!scan || scan.failure) return null
    try {
      const [file] = rewriteFiles(
        [source],
        [scan],
        {
          registryImportPath: '',
          composeFrom: 'global',
          sourceMap,
          debugNames,
          conflicts: options.conflicts,
          customAtRules: options.customAtRules,
          strict: options.strict,
        },
        cache.getAtoms()
      )
      if (!file || file.failure || !file.changed) {
        if (file?.failure) rewriteFailures.set(filePath, file.failure)
        return null
      }
      rewriteFailures.delete(filePath)
      return { code: file.code, map: file.map }
    } catch (error) {
      if (strict || isOverrideConflictError(error)) throw error
      fail(filePath, error)
      return null
    }
  }

  function useCompilationFiles(filePaths: readonly string[]): void {
    activeFiles = new Set(filePaths.map(normalizeToRoot))
    activeSubsetRegistry = undefined
  }

  function resetCompilationFiles(): void {
    activeFiles = undefined
    activeSubsetRegistry = undefined
  }

  return {
    includePatterns,
    moduleSuffixes: suffixes,
    get root() {
      return root
    },
    get registryCss() {
      return currentRegistry().css
    },
    get registryHash() {
      return currentRegistry().hash
    },
    configure(settings) {
      root = path.resolve(settings.root)
      debugNames = settings.debugNames
      sourceMap = settings.sourceMap
      const cleared = cache.setDebugNames(debugNames)
      if (cleared) {
        preprocessMemo.clear()
        activeSubsetRegistry = undefined
      }
      return cleared
    },
    isMatchingCssModule,
    cssModulePaths() {
      return cache.filePaths()
    },
    registryDependencies() {
      if (activeFiles) {
        const deps = new Set<string>(activeFiles)
        for (const filePath of activeFiles) {
          for (const imported of cache.getScan(filePath)?.importedFiles ?? []) {
            deps.add(imported)
          }
        }
        return [...deps]
      }
      return cache.allTrackedFiles()
    },
    syncFromDisk,
    applyFileChange,
    applyWatchChanges,
    useCompilationFiles,
    resetCompilationFiles,
    takeRemappedFiles() {
      return cache.takeRemappedFiles()
    },
    rememberBuiltModule(filePath, module) {
      builtModules.set(normalizeToRoot(filePath), module)
    },
    builtModule(filePath) {
      return builtModules.get(normalizeToRoot(filePath))
    },
    noteEmittedRegistryHash(hash) {
      emittedRegistryHash = hash
    },
    emittedRegistryHash() {
      return emittedRegistryHash
    },
    rewriteCssModule,
    formatReport(report) {
      const failures: AtomizationFailure[] = [...report.failures]
      for (const [filePath, message] of rewriteFailures) {
        if (failures.some((failure) => failure.filePath === filePath)) continue
        failures.push({ filePath, message })
      }
      return formatAtomizationReport(
        { ...report, failures },
        {
          verbose: options.report === 'verbose',
          root,
        }
      )
    },
  }
}

function importPattern(suffixes: readonly string[]): RegExp {
  const body = suffixes
    .map((suffix) => suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')
  return new RegExp(`['"]([^'"]+(?:${body}))['"]`, 'g')
}
