/**
 * Shared lightningcss transform settings. `customMedia` must be enabled so
 * `@custom-media` definitions parse as structured rules rather than unknown
 * at-rules.
 *
 * Statement custom at-rules (no body) are intentionally left unconfigured so
 * lightningcss treats them as unknown at-rules and preserves their trailing
 * semicolons when printing; block-bodied custom at-rules are passed through.
 */
import type { CustomAtRules, TransformOptions } from 'lightningcss'
import type { AtomicCustomAtRule, AtomicCustomAtRules } from './types.js'

export function userStylesheetOptions(
  customAtRules?: AtomicCustomAtRules
): Pick<TransformOptions<CustomAtRules>, 'drafts' | 'customAtRules'> {
  const printable = printableCustomAtRules(customAtRules)
  return {
    drafts: { customMedia: true },
    ...(printable ? { customAtRules: printable } : {}),
  }
}

function printableCustomAtRules(
  customAtRules?: AtomicCustomAtRules
): CustomAtRules | undefined {
  if (customAtRules === undefined) return undefined
  const kept: AtomicCustomAtRules = {}
  for (const [name, rule] of Object.entries(customAtRules)) {
    if (!hasPrintedBody(rule)) continue
    kept[name] = rule
  }
  if (Object.keys(kept).length === 0) return undefined
  if (!isLightningCustomAtRules(kept)) return undefined
  return kept
}

function hasPrintedBody(rule: AtomicCustomAtRule): boolean {
  return (
    rule.body === 'declaration-list' ||
    rule.body === 'rule-list' ||
    rule.body === 'style-block'
  )
}

function isLightningCustomAtRules(
  value: AtomicCustomAtRules
): value is CustomAtRules {
  return typeof value === 'object'
}
