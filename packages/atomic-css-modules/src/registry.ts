/**
 * Builds the shared atomic registry stylesheet from every {@link Atom}
 * collected while scanning. Reuses the real `Declaration`/`MediaQuery` AST
 * objects captured during the scan and asks lightningcss to print them by
 * replacing an empty stylesheet's rules in `StyleSheetExit`.
 */
import type { Rule, StyleRule } from 'lightningcss'
import { transform } from 'lightningcss'
import { locationStub, stripNullsDeep } from './declaration-utils.js'
import { userStylesheetOptions } from './lightning-options.js'
import { propertyCascadeRank, propertyFamilyKey } from './shorthand-groups.js'
import type { Atom, AtomCondition, AtomWrapper } from './types.js'

export interface RegistryBuildOptions {
  definitions?: readonly Rule[]
}

const CONDITION_COLLATOR = new Intl.Collator('en', { numeric: true })

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

/**
 * Stable, strictly transitive registry emission order: bare atoms before
 * conditioned (`@media` / `@container` / `@supports`) atoms so responsive
 * overrides always follow base rules of equal specificity and share a single
 * at-rule wrapper; within each condition, shorthands precede their
 * sub-shorthands and longhands (via {@link propertyCascadeRank}), then by
 * property name, then by atom key fingerprint.
 */
export function sortAtomsForRegistry(atoms: readonly Atom[]): Atom[] {
  const decorated = atoms.map((atom) => ({
    atom,
    conditionKey:
      atom.key.condition.length === 0 ? '' : JSON.stringify(atom.key.condition),
    familyKey: propertyFamilyKey(atom.key.property),
    rank: propertyCascadeRank(atom.key.property),
  }))

  decorated.sort((left, right) => {
    const leftBare = left.conditionKey === ''
    const rightBare = right.conditionKey === ''
    if (leftBare !== rightBare) return leftBare ? -1 : 1
    if (!leftBare && left.conditionKey !== right.conditionKey) {
      return CONDITION_COLLATOR.compare(left.conditionKey, right.conditionKey)
    }
    const byFamily = compareCodeUnits(left.familyKey, right.familyKey)
    if (byFamily !== 0) return byFamily
    const rankDiff = right.rank - left.rank
    if (rankDiff !== 0) return rankDiff
    const byProperty = compareCodeUnits(
      left.atom.key.property,
      right.atom.key.property
    )
    if (byProperty !== 0) return byProperty
    return compareCodeUnits(left.atom.keyString, right.atom.keyString)
  })

  return decorated.map((item) => item.atom)
}

function atomSelector(atom: Atom): StyleRule['selectors'][number] {
  const selector: StyleRule['selectors'][number] = [
    { type: 'class', name: atom.className },
  ]
  if (atom.key.pseudo) selector.push(atom.key.pseudo)
  return selector
}

function atomStyleRule(atom: Atom): Rule {
  const declarations = atom.key.important
    ? { importantDeclarations: [atom.declaration] }
    : { declarations: [atom.declaration] }
  return {
    type: 'style',
    value: {
      loc: locationStub(),
      selectors: [atomSelector(atom)],
      declarations,
    },
  }
}

function wrapMany(wrapper: AtomWrapper, rules: Rule[]): Rule {
  if (wrapper.kind === 'media') {
    return {
      type: 'media',
      value: {
        loc: locationStub(),
        query: wrapper.query,
        rules,
      },
    }
  }
  if (wrapper.kind === 'container') {
    return {
      type: 'container',
      value: {
        loc: locationStub(),
        rules,
        ...(wrapper.name ? { name: wrapper.name } : {}),
        ...(wrapper.condition ? { condition: wrapper.condition } : {}),
      },
    }
  }
  if (wrapper.kind === 'supports') {
    return {
      type: 'supports',
      value: {
        loc: locationStub(),
        condition: wrapper.condition,
        rules,
      },
    }
  }
  if (wrapper.kind === 'layer') {
    return {
      type: 'layer-block',
      value: {
        loc: locationStub(),
        rules,
        ...(wrapper.name ? { name: wrapper.name } : {}),
      },
    }
  }
  if (wrapper.kind === 'starting-style') {
    return {
      type: 'starting-style',
      value: {
        loc: locationStub(),
        rules,
      },
    }
  }
  return {
    type: 'scope',
    value: {
      loc: locationStub(),
      rules,
      ...(wrapper.scopeStart ? { scopeStart: wrapper.scopeStart } : {}),
      ...(wrapper.scopeEnd ? { scopeEnd: wrapper.scopeEnd } : {}),
    },
  }
}

function wrapRules(condition: AtomCondition, rules: Rule[]): Rule[] {
  let wrapped = rules
  for (let index = condition.length - 1; index >= 0; index -= 1) {
    const wrapper = condition[index]
    if (!wrapper) continue
    wrapped = [wrapMany(wrapper, wrapped)]
  }
  return wrapped
}

/**
 * Merge adjacent sorted atoms that already share an identical at-rule wrapper
 * chain. Never reorders atoms, so cascade semantics are preserved verbatim.
 */
function groupAdjacentConditions(atoms: readonly Atom[]): {
  condition: AtomCondition
  rules: Rule[]
}[] {
  const groups: {
    condition: AtomCondition
    conditionKey: string
    rules: Rule[]
  }[] = []
  for (const atom of atoms) {
    const conditionKey =
      atom.key.condition.length === 0 ? '' : JSON.stringify(atom.key.condition)
    const styleRule = atomStyleRule(atom)
    const previous = groups.at(-1)
    if (
      previous &&
      conditionKey !== '' &&
      previous.conditionKey === conditionKey
    ) {
      previous.rules.push(styleRule)
      continue
    }
    groups.push({
      condition: atom.key.condition,
      conditionKey,
      rules: [styleRule],
    })
  }
  return groups
}

/** Builds the atomic registry CSS text for a set of collected atoms. Returns an empty string if there are none. */
export function buildRegistryCss(
  atoms: Iterable<Atom>,
  options: RegistryBuildOptions = {}
): string {
  const atomList = sortAtomsForRegistry([...atoms])
  const definitions = options.definitions ?? []
  if (atomList.length === 0 && definitions.length === 0) return ''

  const groups = groupAdjacentConditions(atomList)
  const result = transform({
    filename: 'atomic-registry.css',
    code: Buffer.from(''),
    ...userStylesheetOptions(),
    visitor: {
      StyleSheetExit(sheet) {
        const rules: Rule[] = [
          ...definitions,
          ...groups.flatMap((group) => wrapRules(group.condition, group.rules)),
        ]
        const target = stripNullsDeep(sheet)
        target.rules = stripNullsDeep(rules)
        return target
      },
    },
  })

  return Buffer.from(result.code).toString('utf8')
}
