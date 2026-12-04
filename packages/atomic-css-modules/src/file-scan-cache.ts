/**
 * Per-file scan cache so bundlers can rebuild the registry from dirty files
 * instead of re-parsing every CSS module on each HMR or loader transform.
 *
 * Atom hash reconciliation is separated from `buildRegistryCss` so streaming
 * transforms (e.g. 1,000 `.module.less` files compiled one by one) reconcile
 * atom names in memory without serializing the full registry CSS $N$ times.
 */
import { ensureUniqueAtomNames, syncScanAtomHashes } from './atoms.js'
import { buildRegistryCss } from './registry.js'
import { summarizeAtomization } from './report.js'
import { scanFiles, type ScanOptions } from './scan.js'
import { dedupeDefinitions } from './sheet-info.js'
import type {
  Atom,
  AtomicCustomAtRules,
  AtomizationReport,
  AtomizationSkip,
  ConflictMode,
  ScanFileResult,
  ScanResult,
  SourceFile,
} from './types.js'

export interface FileScanCacheOptions {
  debugNames?: boolean
  conflicts?: ConflictMode
  customAtRules?: AtomicCustomAtRules
  strict?: boolean
}

interface CachedFile {
  contentHash: string
  code: string
  baseScan: ScanFileResult
  baseHashesKey: string
  scan: ScanFileResult
  hashesKey: string
  atoms: Map<string, Atom>
  skips: AtomizationSkip[]
}

/** 64-bit DJB2-pair string hash so content collisions are vanishingly rare. */
export function contentHash(code: string): string {
  let hashA = 5381
  let hashB = 52711
  for (let i = 0; i < code.length; i++) {
    const char = code.charCodeAt(i)
    hashA = Math.imul(hashA, 33) ^ char
    hashB = Math.imul(hashB, 33) ^ char
  }
  return `${(hashA >>> 0).toString(16).padStart(8, '0')}${(hashB >>> 0)
    .toString(16)
    .padStart(8, '0')}`
}

function cloneAtom(atom: Atom): Atom {
  return {
    hash: atom.hash,
    className: atom.className,
    key: atom.key,
    keyString: atom.keyString,
    declaration: atom.declaration,
  }
}

export class FileScanCache {
  private readonly entries = new Map<string, CachedFile>()
  private debugNames = false
  private dirty = false
  private materializedFiles: ScanFileResult[] = []
  private materializedSources: SourceFile[] = []
  private materializedSkips: AtomizationSkip[] = []
  /** Last rematerialized global atom map (class names globally unique). */
  private mergedAtoms = new Map<string, Atom>()
  /** False until the first reconcile/snapshot, so initial pass does not mark every file remapped. */
  private snapshotted = false
  /** Composed class names from the previous reconcile, keyed by file. */
  private previousHashes = new Map<string, string>()
  private pendingRemappedFiles = new Set<string>()
  private cachedRegistry: { css: string; hash: string } | undefined

  constructor(private readonly options: FileScanCacheOptions = {}) {
    this.debugNames = options.debugNames === true
  }

  /** True when the cache was cleared because the naming mode changed. */
  setDebugNames(debugNames: boolean): boolean {
    if (this.debugNames === debugNames) return false
    this.debugNames = debugNames
    this.entries.clear()
    this.dirty = false
    this.materializedFiles = []
    this.materializedSources = []
    this.materializedSkips = []
    this.mergedAtoms = new Map()
    this.snapshotted = false
    this.previousHashes = new Map()
    this.pendingRemappedFiles.clear()
    this.cachedRegistry = undefined
    return true
  }

  /** True when the file was scanned. False when the cached scan was reused. */
  update(file: SourceFile): boolean {
    const hash = contentHash(file.code)
    const existing = this.entries.get(file.filePath)
    if (existing && existing.contentHash === hash) return false

    const scanned = scanFiles([file], this.scanOptions())
    const scan = scanned.files[0]
    if (!scan) throw new Error(`scan produced no result for ${file.filePath}`)

    const baseHashesKey = joinedHashes(scan)
    this.entries.set(file.filePath, {
      contentHash: hash,
      code: file.code,
      baseScan: scan,
      baseHashesKey,
      scan,
      hashesKey: baseHashesKey,
      atoms: scanned.atoms,
      skips: scanned.skips,
    })
    this.markDirty()
    return true
  }

  noteFailure(filePath: string, code: string, message: string): void {
    const failed: ScanFileResult = {
      filePath,
      rules: [],
      definitions: [],
      failure: message,
    }
    this.entries.set(filePath, {
      contentHash: contentHash(`${code}\0${message}`),
      code,
      baseScan: failed,
      baseHashesKey: '',
      scan: failed,
      hashesKey: '',
      atoms: new Map(),
      skips: [],
    })
    this.markDirty()
  }

  /** Force a cached CSS module to rescan on next update (e.g. when an `@import`ed file changed). */
  invalidate(filePath: string): void {
    const existing = this.entries.get(filePath)
    if (!existing) return
    existing.contentHash = ''
  }

  /** Cached CSS module paths whose `@import` definitions reference any file in `changed`. */
  dependentsOf(changed: ReadonlySet<string>): string[] {
    if (changed.size === 0) return []
    const hits: string[] = []
    for (const [filePath, entry] of this.entries) {
      const imported = entry.scan.importedFiles
      if (!imported?.some((dep) => changed.has(dep))) continue
      hits.push(filePath)
    }
    return hits
  }

  /** All CSS modules plus any `@import`ed definition files they depend on. */
  allTrackedFiles(): string[] {
    const tracked = new Set<string>()
    for (const [filePath, entry] of this.entries) {
      tracked.add(filePath)
      for (const dep of entry.scan.importedFiles ?? []) tracked.add(dep)
    }
    return [...tracked]
  }

  has(filePath: string): boolean {
    return this.entries.has(filePath)
  }

  filePaths(): string[] {
    return [...this.entries.keys()]
  }

  remove(filePath: string): void {
    if (this.entries.delete(filePath)) this.markDirty()
  }

  retain(filePaths: Iterable<string>): void {
    const keep = new Set(filePaths)
    for (const filePath of this.entries.keys()) {
      if (!keep.has(filePath)) {
        this.entries.delete(filePath)
        this.markDirty()
      }
    }
  }

  getScan(filePath: string): ScanFileResult | undefined {
    this.reconcile()
    return this.entries.get(filePath)?.scan
  }

  /** Globally unique atoms, reconciled across all cached files. */
  getAtoms(): Map<string, Atom> {
    this.reconcile()
    return this.mergedAtoms
  }

  /**
   * Reconciles global atom class names and rule hashes across cached files
   * without serializing registry CSS.
   */
  reconcile(): void {
    if (!this.dirty && this.snapshotted) return

    const files: SourceFile[] = []
    const atoms = new Map<string, Atom>()
    const skips: AtomizationSkip[] = []

    const entries = [...this.entries.values()].sort((left, right) =>
      compareStrings(left.baseScan.filePath, right.baseScan.filePath)
    )

    for (const entry of entries) {
      files.push({ filePath: entry.baseScan.filePath, code: entry.code })
      for (const [key, atom] of entry.atoms) {
        if (!atoms.has(key)) atoms.set(key, cloneAtom(atom))
      }
      skips.push(...entry.skips)
    }

    const anyRemapped = ensureUniqueAtomNames(atoms)
    let scanFilesResult: ScanFileResult[]

    if (anyRemapped) {
      scanFilesResult = entries.map((entry) => cloneScanFile(entry.baseScan))
      syncScanAtomHashes(scanFilesResult, atoms)
      for (const [index, entry] of entries.entries()) {
        const remapped = scanFilesResult[index]
        if (!remapped) continue
        const nextKey = joinedHashes(remapped)
        if (entry.hashesKey !== nextKey) {
          entry.scan = remapped
          entry.hashesKey = nextKey
        }
      }
    } else {
      scanFilesResult = []
      for (const entry of entries) {
        if (entry.scan !== entry.baseScan) {
          entry.scan = entry.baseScan
          entry.hashesKey = entry.baseHashesKey
        }
        scanFilesResult.push(entry.scan)
      }
    }

    if (this.snapshotted) {
      for (const entry of entries) {
        const filePath = entry.scan.filePath
        const previous = this.previousHashes.get(filePath)
        if (previous !== undefined && previous !== entry.hashesKey) {
          this.pendingRemappedFiles.add(filePath)
        }
      }
    }

    this.snapshotted = true
    this.dirty = false
    this.mergedAtoms = atoms
    this.materializedFiles = scanFilesResult
    this.materializedSources = files
    this.materializedSkips = skips
    this.previousHashes = new Map(
      entries.map((entry) => [entry.scan.filePath, entry.hashesKey])
    )
  }

  /** Lazily builds and caches the full registry CSS + hash. */
  registry(): { css: string; hash: string } {
    this.reconcile()
    if (this.cachedRegistry) return this.cachedRegistry
    const css = buildRegistryCss(this.mergedAtoms.values(), {
      definitions: dedupeDefinitions(
        this.materializedFiles.flatMap((file) => file.definitions)
      ),
    })
    this.cachedRegistry = { css, hash: contentHash(css) }
    return this.cachedRegistry
  }

  /** Consumes files whose composed class names changed since last taken. */
  takeRemappedFiles(): string[] {
    this.reconcile()
    const remapped = [...this.pendingRemappedFiles]
    this.pendingRemappedFiles.clear()
    return remapped
  }

  snapshot(): {
    files: SourceFile[]
    scan: ScanResult
    registryCss: string
    registryHash: string
    /** Files whose composed class names changed since the previous snapshot. */
    remappedFiles: string[]
    report: AtomizationReport
  } {
    const { css: registryCss, hash: registryHash } = this.registry()
    const remappedFiles = this.takeRemappedFiles()
    const scan: ScanResult = {
      atoms: this.mergedAtoms,
      files: this.materializedFiles,
      skips: this.materializedSkips,
    }
    return {
      files: this.materializedSources,
      scan,
      registryCss,
      registryHash,
      remappedFiles,
      report: summarizeAtomization(this.materializedSources, scan, registryCss),
    }
  }

  /** Registry containing only atoms and definitions referenced by `paths`. */
  registryFor(
    paths: ReadonlySet<string>
  ): { css: string; hash: string } | null {
    this.reconcile()
    const files = this.materializedFiles.filter((file) =>
      paths.has(file.filePath)
    )
    if (files.length === 0) return null
    const atoms = new Map<string, Atom>()
    for (const file of files) {
      for (const rule of file.rules) {
        for (const key of rule.atomKeys) {
          const atom = this.mergedAtoms.get(key)
          if (atom) atoms.set(key, atom)
        }
      }
    }
    const css = buildRegistryCss(atoms.values(), {
      definitions: dedupeDefinitions(files.flatMap((file) => file.definitions)),
    })
    return { css, hash: contentHash(css) }
  }

  private markDirty(): void {
    this.dirty = true
    this.cachedRegistry = undefined
  }

  private scanOptions(): ScanOptions {
    return {
      debugNames: this.debugNames,
      conflicts: this.options.conflicts ?? 'allow',
      customAtRules: this.options.customAtRules,
      strict: this.options.strict,
    }
  }
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function cloneScanFile(scan: ScanFileResult): ScanFileResult {
  return {
    filePath: scan.filePath,
    definitions: [...scan.definitions],
    ...(scan.importedFiles ? { importedFiles: [...scan.importedFiles] } : {}),
    ...(scan.failure ? { failure: scan.failure } : {}),
    rules: scan.rules.map((rule) => ({
      ...rule,
      atomKeys: [...rule.atomKeys],
      atomHashes: [...rule.atomHashes],
      decisions: rule.decisions.map((decision) => ({ ...decision })),
    })),
  }
}

function joinedHashes(scan: ScanFileResult): string {
  return scan.rules.flatMap((rule) => rule.atomHashes).join('\n')
}
