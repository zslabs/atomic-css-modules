/**
 * Same-file override conflict detection: when two rules in the same CSS Module
 * write overlapping properties to different values under the same pseudo and
 * at-rule condition, hoisting both would let registry order override author
 * source order. Default `"skip"` leaves conflicting declarations local.
 */
import { printSelectorList } from './selector-utils.js'
import { propertiesOverlap } from './shorthand-groups.js'
import type {
  Atom,
  AtomizationSkip,
  ConflictMode,
  ScanFileResult,
  ScanRuleInfo,
} from './types.js'

export class OverrideConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OverrideConflictError'
  }
}

export function isOverrideConflictError(error: unknown): boolean {
  return error instanceof Error && error.name === 'OverrideConflictError'
}

interface Candidate {
  ruleIndex: number
  decisionIndex: number
  atom: Atom
  selectorLabel: string
  conditionKey: string
  pseudoKey: string
}

export function applyOverrideConflicts(
  file: ScanFileResult,
  atoms: Map<string, Atom>,
  skips: AtomizationSkip[],
  mode: ConflictMode
): void {
  if (mode === 'allow') return
  const candidates = collectCandidates(file, atoms)
  const conflicted = new Set<number>()
  let described = ''

  for (let left = 0; left < candidates.length; left++) {
    const a = candidates[left]
    if (!a) continue
    for (let right = left + 1; right < candidates.length; right++) {
      const b = candidates[right]
      if (!b || !isOverrideConflict(a, b)) continue
      conflicted.add(left)
      conflicted.add(right)
      if (described === '') {
        described = `${file.filePath}: ${a.selectorLabel} and ${b.selectorLabel} both set ${a.atom.key.property}`
      }
    }
  }

  if (conflicted.size === 0) return
  if (mode === 'error') throw new OverrideConflictError(described)

  const skippedRules = new Set<number>()
  for (const index of conflicted) {
    const candidate = candidates[index]
    const rule = file.rules[candidate?.ruleIndex ?? -1]
    if (!candidate || !rule) continue
    rule.decisions[candidate.decisionIndex] = {
      action: 'keep',
      important: candidate.atom.key.important,
    }
    if (!skippedRules.has(candidate.ruleIndex)) {
      skippedRules.add(candidate.ruleIndex)
      skips.push({
        filePath: file.filePath,
        selector: candidate.selectorLabel,
        reason: 'override-conflict',
      })
    }
  }
  for (const rule of file.rules) rebuildAtomLists(rule, atoms)
}

export function rebuildAtomLists(
  rule: ScanRuleInfo,
  atoms: Map<string, Atom>
): void {
  const atomKeys: string[] = []
  const atomHashes: string[] = []
  for (const decision of rule.decisions) {
    if (decision.action !== 'hoist') continue
    const atom = atoms.get(decision.atomKey)
    if (!atom) continue
    atomKeys.push(decision.atomKey)
    atomHashes.push(atom.hash)
  }
  rule.atomKeys = atomKeys
  rule.atomHashes = atomHashes
}

function collectCandidates(
  file: ScanFileResult,
  atoms: Map<string, Atom>
): Candidate[] {
  const candidates: Candidate[] = []
  for (const [ruleIndex, rule] of file.rules.entries()) {
    if (!rule.eligible) continue
    const selectorLabel = printSelectorList([rule.selector])
    for (const [decisionIndex, decision] of rule.decisions.entries()) {
      if (decision.action !== 'hoist') continue
      const atom = atoms.get(decision.atomKey)
      if (!atom) continue
      candidates.push({
        ruleIndex,
        decisionIndex,
        atom,
        selectorLabel,
        conditionKey: JSON.stringify(atom.key.condition),
        pseudoKey: JSON.stringify(atom.key.pseudo),
      })
    }
  }
  return candidates
}

function isOverrideConflict(left: Candidate, right: Candidate): boolean {
  if (left.atom.key.important !== right.atom.key.important) return false
  if (left.pseudoKey !== right.pseudoKey) return false
  if (left.conditionKey !== right.conditionKey) return false
  if (!propertiesOverlap(left.atom.key.property, right.atom.key.property)) {
    return false
  }
  return !(
    left.atom.key.property === right.atom.key.property &&
    left.atom.key.valueFingerprint === right.atom.key.valueFingerprint
  )
}

export function pruneUnreferencedAtoms(
  atoms: Map<string, Atom>,
  files: readonly ScanFileResult[]
): void {
  const used = new Set<string>()
  for (const file of files) {
    for (const rule of file.rules) {
      for (const decision of rule.decisions) {
        if (decision.action === 'hoist') used.add(decision.atomKey)
      }
    }
  }
  for (const key of [...atoms.keys()]) {
    if (!used.has(key)) atoms.delete(key)
  }
}
