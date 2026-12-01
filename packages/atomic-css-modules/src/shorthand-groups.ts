/**
 * Shorthand/longhand property groupings, derived from MDN's `mdn-data`
 * dataset (the same data browsers and MDN docs are generated from) rather
 * than a hand-maintained list. If a rule declares a shorthand alongside one
 * of its own longhands, neither is safe to atomize (see GUIDE.md "Shorthand
 * and longhand").
 */
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

interface MdnCssProperty {
  /** Either a single value description or a list of constituent longhand properties. */
  initial?: string | string[]
  computed?: string | string[]
}

type MdnCssPropertiesData = Record<string, MdnCssProperty>

const cssProperties: MdnCssPropertiesData = require('mdn-data/css/properties.json')

function listedLonghands(info: MdnCssProperty): string[] {
  const names = new Set<string>()
  for (const field of [info.initial, info.computed]) {
    if (!Array.isArray(field)) continue
    for (const longhand of field) names.add(longhand)
  }
  return [...names]
}

/** Direct + nested longhands for every MDN shorthand. */
const shorthandLonghands = new Map<string, Set<string>>()

function collectLonghands(property: string, seen: Set<string>): Set<string> {
  const cached = shorthandLonghands.get(property)
  if (cached && seen.size === 0) return cached

  const info = cssProperties[property]
  if (!info) return new Set()
  const children = listedLonghands(info)
  if (children.length === 0) return new Set()

  const longhands = new Set<string>()
  for (const child of children) {
    if (seen.has(child)) continue
    seen.add(child)
    longhands.add(child)
    for (const nested of collectLonghands(child, seen)) longhands.add(nested)
  }
  return longhands
}

for (const property of Object.keys(cssProperties)) {
  const longhands = collectLonghands(property, new Set())
  if (longhands.size > 0) shorthandLonghands.set(property, longhands)
}

/**
 * Connected-component family name for each MDN CSS property (excluding `all`,
 * which spans every property and is ranked first globally). Properties that
 * share any constituent longhand (`gap` + `column-gap`, `inset` + `bottom`,
 * `margin` + `margin-top`) receive the same family key so unrelated families
 * still sort alphabetically (`color` before `margin`) without breaking
 * transitivity inside a family.
 */
const propertyFamily = new Map<string, string>()

function buildPropertyFamilies(): void {
  const byLonghand = new Map<string, string[]>()
  const nonAllProps = Object.keys(cssProperties).filter(
    (prop) => prop !== 'all'
  )

  for (const prop of nonAllProps) {
    for (const leaf of coverage(prop)) {
      const list = byLonghand.get(leaf)
      if (list) list.push(prop)
      else byLonghand.set(leaf, [prop])
    }
  }

  const visited = new Set<string>()
  for (const start of nonAllProps) {
    if (visited.has(start)) continue
    const component: string[] = []
    const queue = [start]
    visited.add(start)
    while (queue.length > 0) {
      const current = queue.pop()
      if (!current) continue
      component.push(current)
      for (const leaf of coverage(current)) {
        for (const neighbor of byLonghand.get(leaf) ?? []) {
          if (visited.has(neighbor)) continue
          visited.add(neighbor)
          queue.push(neighbor)
        }
      }
    }
    component.sort((a, b) => a.localeCompare(b))
    const family = component[0] ?? start
    for (const member of component) propertyFamily.set(member, family)
  }
}

buildPropertyFamilies()

export function propertyFamilyKey(property: string): string {
  if (property === 'all') return ''
  return propertyFamily.get(property) ?? property
}

/** Longhands a property sets: itself if it is a longhand, else its expansion. */
function coverage(property: string): Set<string> {
  return shorthandLonghands.get(property) ?? new Set([property])
}

function setsOverlap(left: Set<string>, right: Set<string>): boolean {
  for (const value of left) {
    if (right.has(value)) return true
  }
  return false
}

/** True when two properties can write the same longhand, including a property compared with itself. */
export function propertiesOverlap(left: string, right: string): boolean {
  return setsOverlap(coverage(left), coverage(right))
}

/**
 * Scalar cascade priority (higher = earlier in registry). Every shorthand has
 * strictly larger longhand coverage than any of its sub-shorthands or
 * longhands, giving a strictly transitive total key for Array.prototype.sort
 * even when a shorthand sorts alphabetically after its longhand (e.g. `gap`
 * vs `column-gap`, `inset` vs `bottom`, `place-items` vs `align-items`).
 */
export function propertyCascadeRank(property: string): number {
  const longhands = shorthandLonghands.get(property)
  return longhands ? longhands.size + 1 : 1
}

function isProperSuperset(left: Set<string>, right: Set<string>): boolean {
  if (left.size <= right.size) return false
  for (const value of right) {
    if (!left.has(value)) return false
  }
  return true
}

/**
 * Cascade-oriented property order for the atomic registry: shorthands before
 * their longhands so a later longhand atom can override when both classes are
 * on the same element. Non-nested / non-overlapping pairs compare equal (0);
 * callers should break ties (e.g. by property name).
 */
export function comparePropertyCascadeOrder(
  left: string,
  right: string
): number {
  if (left === right) return 0
  const leftCoverage = coverage(left)
  const rightCoverage = coverage(right)
  if (isProperSuperset(leftCoverage, rightCoverage)) return -1
  if (isProperSuperset(rightCoverage, leftCoverage)) return 1
  return 0
}

/**
 * Properties in one rule that are unsafe to atomize because they write the
 * same longhand: a shorthand plus one of its longhands, or two shorthands
 * that overlap (e.g. `border-width` + `border-top`). Sibling longhands
 * (`font-size` + `font-family`) do not overlap and are safe.
 */
export function findShorthandConflicts(
  properties: readonly string[]
): Set<string> {
  const conflicts = new Set<string>()

  for (let i = 0; i < properties.length; i++) {
    const left = properties[i]
    if (left === undefined) continue
    const leftCoverage = coverage(left)
    for (let j = i + 1; j < properties.length; j++) {
      const right = properties[j]
      if (right === undefined) continue
      if (!setsOverlap(leftCoverage, coverage(right))) continue
      conflicts.add(left)
      conflicts.add(right)
    }
  }

  return conflicts
}
