// Supported public pipeline API
export { processCssModules } from './process.js'
export { OverrideConflictError } from './override-conflicts.js'
export {
  SKIP_REASON_LEGEND,
  formatAtomizationReport,
  summarizeAtomization,
} from './report.js'
export { SKIP_REASONS } from './types.js'
export type {
  Atom,
  AtomCondition,
  AtomKey,
  AtomPseudo,
  AtomicCustomAtRule,
  AtomicCustomAtRules,
  AtomizationFailure,
  AtomizationReport,
  AtomizationSkip,
  ConflictMode,
  DeclDecision,
  ProcessOptions,
  ProcessResult,
  RewrittenFile,
  ScanFileResult,
  ScanResult,
  ScanRuleInfo,
  SkipReason,
  SourceFile,
} from './types.js'

// Shared selector, shorthand, and skip-comment classifiers (used by @zslabs/stylelint-atomic-css-modules)
export {
  classifyEligibleGroup,
  classifySelector,
  parseSelectorList,
  printSelectorList,
  resolveNesting,
  skipReasonForSelector,
  skipReasonForSelectors,
} from './selector-utils.js'
export type { SelectorClassification } from './selector-utils.js'
export {
  comparePropertyCascadeOrder,
  findShorthandConflicts,
  propertiesOverlap,
  propertyCascadeRank,
} from './shorthand-groups.js'
export {
  SKIP_COMMENT_PATTERN,
  hasAtomicSkipComment,
  isAtomicSkipCommentText,
} from './skip-comment.js'

/** @internal Lower-level pipeline helpers exported for advanced tooling and tests. */
export { FileScanCache } from './file-scan-cache.js'
/** @internal */
export { ensureUniqueAtomNames, syncScanAtomHashes } from './atoms.js'
/** @internal */
export { buildRegistryCss, sortAtomsForRegistry } from './registry.js'
/** @internal */
export { rewriteFiles } from './rewrite.js'
/** @internal */
export { scanFiles } from './scan.js'
