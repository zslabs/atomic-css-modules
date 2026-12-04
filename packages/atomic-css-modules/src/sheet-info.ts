/**
 * Collects file-local names (`@keyframes`, `@counter-style`) and top-level
 * definitions (`@custom-media`, `@property`, `@layer` statements) that the
 * shared registry needs in order to compile and preserve layer precedence
 * without the module's `@import`s. Also tracks resolved `@import` paths so
 * bundler watchers invalidate dependent modules when imported definitions edit.
 */
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { KeyframesName, Rule } from 'lightningcss'
import { transform } from 'lightningcss'
import { stripNullsDeep } from './declaration-utils.js'
import { userStylesheetOptions } from './lightning-options.js'
import { emptyLocalNames, type LocalNames } from './local-names.js'
import type { AtomicCustomAtRules } from './types.js'

export interface SheetInfo {
  names: LocalNames
  definitions: Rule[]
  importedFiles: string[]
}

export function inspectSheet(
  rules: readonly Rule[],
  filePath: string,
  options: { customAtRules?: AtomicCustomAtRules },
  seen: Set<string> = new Set()
): SheetInfo {
  const rootResolved = path.resolve(filePath)
  seen.add(rootResolved)
  const names = emptyLocalNames()
  const definitions: Rule[] = []
  const importedFiles = new Set<string>()

  walk(rules, (rule) => {
    if (rule.type === 'keyframes') {
      names.keyframes.add(keyframeName(rule.value.name))
      return
    }
    if (rule.type === 'counter-style') {
      names.counterStyles.add(rule.value.name)
      return
    }
    if (
      rule.type === 'custom-media' ||
      rule.type === 'property' ||
      rule.type === 'layer-statement'
    ) {
      definitions.push(stripNullsDeep(rule))
      return
    }
    if (rule.type === 'import') {
      const imported = importedDefinitions(
        rule.value.url,
        filePath,
        options,
        seen
      )
      definitions.push(...imported.definitions)
      for (const dep of imported.files) importedFiles.add(dep)
    }
  })

  return { names, definitions, importedFiles: [...importedFiles] }
}

export function ruleHasForeignAtRule(rule: Rule): boolean {
  const nested = childRules(rule)
  if (!nested) return false
  return nested.some(
    (child) =>
      child.type === 'unknown' ||
      child.type === 'custom' ||
      ruleHasForeignAtRule(child)
  )
}

export function dedupeDefinitions(rules: readonly Rule[]): Rule[] {
  const seen = new Set<string>()
  const unique: Rule[] = []
  for (const rule of rules) {
    const key = definitionKey(rule)
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(rule)
  }
  return unique
}

function definitionKey(rule: Rule): string {
  if (rule.type === 'custom-media') return `media:${rule.value.name}`
  if (rule.type === 'property') return `prop:${rule.value.name}`
  if (rule.type === 'layer-statement') {
    return `layer:${JSON.stringify(rule.value.names)}`
  }
  return JSON.stringify(rule)
}

function keyframeName(name: KeyframesName): string {
  return name.value
}

function importedDefinitions(
  url: string,
  fromFile: string,
  options: { customAtRules?: AtomicCustomAtRules },
  seen: Set<string>
): { definitions: Rule[]; files: string[] } {
  if (
    url.startsWith('http:') ||
    url.startsWith('https:') ||
    url.startsWith('//') ||
    url.startsWith('data:')
  ) {
    return { definitions: [], files: [] }
  }
  const clean = url.split('?')[0] ?? url
  if (!clean.startsWith('.') && !path.isAbsolute(clean)) {
    return { definitions: [], files: [] }
  }
  const resolved = path.resolve(path.dirname(fromFile), clean)
  if (seen.has(resolved) || !existsSync(resolved)) {
    return { definitions: [], files: [] }
  }
  let code: string
  try {
    code = readFileSync(resolved, 'utf8')
  } catch {
    return { definitions: [], files: [resolved] }
  }
  try {
    let definitions: Rule[] = []
    const files = [resolved]
    transform({
      filename: resolved,
      code: Buffer.from(code),
      ...userStylesheetOptions(options.customAtRules),
      visitor: {
        StyleSheet(sheet) {
          const info = inspectSheet(sheet.rules, resolved, options, seen)
          definitions = info.definitions
          files.push(...info.importedFiles)
        },
      },
    })
    return { definitions, files }
  } catch {
    return { definitions: [], files: [resolved] }
  }
}

function walk(rules: readonly Rule[], visit: (rule: Rule) => void): void {
  for (const rule of rules) {
    visit(rule)
    const nested = childRules(rule)
    if (nested) walk(nested, visit)
  }
}

function childRules(rule: Rule): Rule[] | undefined {
  if (rule.type === 'ignored' || !('value' in rule)) return undefined
  const value: unknown = rule.value
  if (typeof value !== 'object' || value === null || !('rules' in value)) {
    return undefined
  }
  const nested: unknown = value.rules
  if (!Array.isArray(nested)) return undefined
  const rules: Rule[] = []
  for (const child of nested) {
    if (isRule(child)) rules.push(child)
  }
  return rules
}

function isRule(value: unknown): value is Rule {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof value.type === 'string'
  )
}
