import {
  SKIP_REASON_LEGEND,
  classifyEligibleGroup,
  findShorthandConflicts,
  isAtomicSkipCommentText,
  parseSelectorList,
  printSelectorList,
  propertiesOverlap,
  resolveNesting,
  skipReasonForSelectors,
  type SkipReason,
} from '@zslabs/atomic-css-modules'
import type {
  AtRule,
  Comment,
  Container,
  Declaration,
  Node,
  Rule,
} from 'postcss'
import stylelint from 'stylelint'

const { createPlugin, utils } = stylelint
const { report, ruleMessages, validateOptions } = utils

type ParsedSelector = ReturnType<typeof parseSelectorList>[number]

export const ruleName = 'atomic-css-modules/no-non-composable'

export const messages = ruleMessages(ruleName, {
  rejectedSelector: (selector: string, reason: SkipReason) =>
    `Selector "${selector}" cannot be composed (${reason}: ${SKIP_REASON_LEGEND[reason]})`,
  rejectedDeclaration: (property: string) =>
    `Declaration "${property}" cannot be composed (shorthand-conflict: ${SKIP_REASON_LEGEND['shorthand-conflict']})`,
  rejectedConflict: (property: string, otherSelector: string) =>
    `Declaration "${property}" conflicts with "${otherSelector}" (${SKIP_REASON_LEGEND['override-conflict']})`,
})

export const meta = {
  url: 'https://github.com/zslabs/atomic-css-modules/tree/main/packages/stylelint-atomic-css-modules#readme',
}

export interface NoNonComposableOptions {
  selectors?: boolean
  declarations?: boolean
  conflicts?: boolean
}

function isSkipComment(node: Comment): boolean {
  return isAtomicSkipCommentText(node.text)
}

function hasAtomicSkipComment(rule: Rule): boolean {
  const previous = rule.prev()
  if (previous?.type === 'comment' && isSkipComment(previous)) return true

  const first = rule.nodes?.[0]
  if (first?.type === 'comment' && isSkipComment(first)) return true

  return false
}

function isAtRule(node: Node): node is AtRule {
  return node.type === 'atrule'
}

function isInsideNonStyleAtRule(node: Node): boolean {
  let current: Node | undefined | null = node.parent
  while (current) {
    if (
      isAtRule(current) &&
      /(?:keyframes|font-feature-values)$/i.test(current.name)
    ) {
      return true
    }
    current = current.parent
  }
  return false
}

function conditionSignature(node: Rule): string {
  const wrappers: string[] = []
  let current: Node | undefined | null = node.parent
  while (current) {
    if (isAtRule(current)) {
      wrappers.unshift(
        `@${current.name.toLowerCase()} ${current.params.trim()}`
      )
    }
    current = current.parent
  }
  return wrappers.join(' > ')
}

function resolveAgainstParents(
  selectors: readonly ParsedSelector[],
  parents: readonly ParsedSelector[]
): ParsedSelector[] {
  if (parents.length === 0) return [...selectors]
  return selectors.flatMap((selector) =>
    parents.map((parent) => resolveNesting(parent, selector))
  )
}

function directDeclarations(rule: Rule): Declaration[] {
  const declarations: Declaration[] = []
  for (const child of rule.nodes ?? []) {
    if (child.type === 'decl' && child.prop !== 'composes') {
      declarations.push(child)
    }
  }
  return declarations
}

function walkContainer(
  container: Container,
  parents: readonly ParsedSelector[],
  visit: (rule: Rule, resolved: readonly ParsedSelector[]) => void
): void {
  container.each((node) => {
    if (node.type === 'rule') {
      const raw = parseSelectorList(node.selector)
      const resolved = resolveAgainstParents(raw, parents)
      visit(node, resolved)
      walkContainer(node, resolved, visit)
      return
    }
    if (node.type === 'atrule') {
      walkContainer(node, parents, visit)
    }
  })
}

interface ConflictCandidate {
  decl: Declaration
  selectorLabel: string
  pseudoKey: string
  conditionKey: string
}

const ruleFunction = (
  primary: unknown,
  secondaryOptions?: NoNonComposableOptions
) => {
  return (root: Container, result: stylelint.PostcssResult) => {
    const validOptions = validateOptions(
      result,
      ruleName,
      {
        actual: primary,
        possible: [true],
      },
      {
        actual: secondaryOptions,
        possible: {
          selectors: [true, false],
          declarations: [true, false],
          conflicts: [true, false],
        },
        optional: true,
      }
    )
    if (!validOptions) return
    if (primary !== true) return

    const checkSelectors = secondaryOptions?.selectors !== false
    const checkDeclarations = secondaryOptions?.declarations !== false
    const checkConflicts = secondaryOptions?.conflicts === true
    const candidates: ConflictCandidate[] = []

    walkContainer(root, [], (rule, resolved) => {
      if (isInsideNonStyleAtRule(rule)) return
      if (hasAtomicSkipComment(rule)) return

      const resolvedList = [...resolved]
      const classifications = classifyEligibleGroup(resolvedList)

      if (checkSelectors && !classifications) {
        const reason = skipReasonForSelectors(resolvedList)
        report({
          result,
          ruleName,
          message: messages.rejectedSelector(rule.selector, reason),
          node: rule,
          word: rule.selector,
        })
      }

      const decls = directDeclarations(rule)
      if (decls.length === 0) return

      const shorthandConflicts = findShorthandConflicts(
        decls.map((decl) => decl.prop)
      )

      if (checkDeclarations && shorthandConflicts.size > 0) {
        for (const decl of decls) {
          if (!shorthandConflicts.has(decl.prop)) continue
          report({
            result,
            ruleName,
            message: messages.rejectedDeclaration(decl.prop),
            node: decl,
            word: decl.prop,
          })
        }
      }

      if (!checkConflicts || !classifications) return
      const conditionKey = conditionSignature(rule)
      for (const classification of classifications) {
        const selectorLabel = printSelectorList([
          classification.strippedSelector,
        ])
        const pseudoKey = JSON.stringify(classification.pseudo)
        for (const decl of decls) {
          if (shorthandConflicts.has(decl.prop)) continue
          candidates.push({ decl, selectorLabel, pseudoKey, conditionKey })
        }
      }
    })

    if (!checkConflicts || candidates.length < 2) return

    const reported = new Map<Declaration, string>()
    for (let i = 0; i < candidates.length; i++) {
      const left = candidates[i]
      if (!left) continue
      for (let j = i + 1; j < candidates.length; j++) {
        const right = candidates[j]
        if (!right) continue
        if (left.decl.important !== right.decl.important) continue
        if (left.pseudoKey !== right.pseudoKey) continue
        if (left.conditionKey !== right.conditionKey) continue
        if (!propertiesOverlap(left.decl.prop, right.decl.prop)) continue
        if (
          left.decl.prop === right.decl.prop &&
          left.decl.value.trim() === right.decl.value.trim()
        ) {
          continue
        }
        if (!reported.has(left.decl)) {
          reported.set(left.decl, right.selectorLabel)
        }
        if (!reported.has(right.decl)) {
          reported.set(right.decl, left.selectorLabel)
        }
      }
    }

    for (const [decl, otherSelector] of reported) {
      report({
        result,
        ruleName,
        message: messages.rejectedConflict(decl.prop, otherSelector),
        node: decl,
        word: decl.prop,
      })
    }
  }
}

ruleFunction.ruleName = ruleName
ruleFunction.messages = messages
ruleFunction.meta = meta

export default createPlugin(ruleName, ruleFunction)
