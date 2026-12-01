import { describe, expect, it } from 'vitest'
import { sortAtomsForRegistry } from '../src/registry.js'
import {
  comparePropertyCascadeOrder,
  findShorthandConflicts,
  propertyCascadeRank,
} from '../src/shorthand-groups.js'
import type { Atom } from '../src/types.js'

function sorted(values: Set<string>): string[] {
  return [...values].sort()
}

describe('findShorthandConflicts', () => {
  it('flags a shorthand with one of its longhands', () => {
    expect(sorted(findShorthandConflicts(['margin', 'margin-left']))).toEqual([
      'margin',
      'margin-left',
    ])
  })

  it('does not flag sibling longhands', () => {
    expect(findShorthandConflicts(['font-size', 'font-family']).size).toBe(0)
  })

  it('flags overlapping shorthands that share a longhand', () => {
    expect(
      sorted(findShorthandConflicts(['border-width', 'border-top']))
    ).toEqual(['border-top', 'border-width'])
  })

  it('leaves unrelated properties alone when a pair conflicts', () => {
    const conflicts = findShorthandConflicts(['margin', 'margin-left', 'color'])
    expect(conflicts.has('color')).toBe(false)
    expect(conflicts.has('margin')).toBe(true)
  })
})

describe('comparePropertyCascadeOrder', () => {
  it('orders a shorthand before its longhand', () => {
    expect(comparePropertyCascadeOrder('margin', 'margin-left')).toBeLessThan(0)
    expect(
      comparePropertyCascadeOrder('margin-left', 'margin')
    ).toBeGreaterThan(0)
  })

  it('treats unrelated properties as equal on the cascade axis', () => {
    expect(comparePropertyCascadeOrder('color', 'display')).toBe(0)
  })

  it('treats sibling longhands as equal on the cascade axis', () => {
    expect(comparePropertyCascadeOrder('font-size', 'font-family')).toBe(0)
  })

  it('does not nest overlapping shorthands that are not parent/child', () => {
    expect(comparePropertyCascadeOrder('border-width', 'border-top')).toBe(0)
  })
})

function stubAtom(property: string): Atom {
  return {
    hash: property,
    className: property,
    keyString: property,
    key: {
      property,
      valueFingerprint: '0',
      important: false,
      pseudo: null,
      condition: [],
    },
    declaration: {
      property: 'unparsed',
      value: { propertyId: { property }, value: [] },
    },
  }
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]]
  const result: T[][] = []
  for (let i = 0; i < items.length; i++) {
    const head = items[i]
    if (head === undefined) continue
    const rest = [...items.slice(0, i), ...items.slice(i + 1)]
    for (const tail of permutations(rest)) {
      result.push([head, ...tail])
    }
  }
  return result
}

describe('sortAtomsForRegistry transitivity', () => {
  it('always places gap before column-gap regardless of input order', () => {
    expect(propertyCascadeRank('gap')).toBeGreaterThan(
      propertyCascadeRank('column-gap')
    )
    for (const order of permutations(['column-gap', 'display', 'gap'])) {
      const sortedProps = sortAtomsForRegistry(order.map(stubAtom)).map(
        (atom) => atom.key.property
      )
      expect(sortedProps).toEqual(['gap', 'column-gap', 'display'])
    }
  })

  it('always places inset before bottom regardless of input order', () => {
    for (const order of permutations(['bottom', 'color', 'inset'])) {
      const sortedProps = sortAtomsForRegistry(order.map(stubAtom)).map(
        (atom) => atom.key.property
      )
      expect(sortedProps).toEqual(['inset', 'bottom', 'color'])
    }
  })
})
