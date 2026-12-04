/**
 * Declarations that reference a file-local `@keyframes` or `@counter-style`
 * must stay on the local class: CSS Modules hashes those definitions locally,
 * whereas an atom in the global registry would keep the unscoped name.
 */
import type { AnimationName, Declaration, ListStyleType } from 'lightningcss'

export interface LocalNames {
  keyframes: Set<string>
  counterStyles: Set<string>
}

export function emptyLocalNames(): LocalNames {
  return {
    keyframes: new Set(),
    counterStyles: new Set(),
  }
}

export function referencesLocalName(
  declaration: Declaration,
  names: LocalNames
): boolean {
  if (names.keyframes.size > 0 && usesKeyframe(declaration, names.keyframes)) {
    return true
  }
  if (
    names.counterStyles.size > 0 &&
    usesCounterStyle(declaration, names.counterStyles)
  ) {
    return true
  }
  return false
}

function usesKeyframe(declaration: Declaration, names: Set<string>): boolean {
  const idents = animationIdents(declaration)
  return idents !== undefined && idents.some((ident) => names.has(ident))
}

function usesCounterStyle(
  declaration: Declaration,
  names: Set<string>
): boolean {
  const idents = counterStyleIdents(declaration)
  return idents !== undefined && idents.some((ident) => names.has(ident))
}

function animationIdents(declaration: Declaration): string[] | undefined {
  if (declaration.property === 'animation') {
    return declaration.value.flatMap((item) => animationName(item.name))
  }
  if (declaration.property === 'animation-name') {
    return declaration.value.flatMap((name) => animationName(name))
  }
  if (declaration.property === 'unparsed') {
    const property = declaration.value.propertyId.property
    if (property !== 'animation' && property !== 'animation-name') {
      return undefined
    }
    return identsIn(declaration.value.value)
  }
  return undefined
}

function counterStyleIdents(declaration: Declaration): string[] | undefined {
  if (declaration.property === 'list-style') {
    return counterStyleName(declaration.value.listStyleType)
  }
  if (declaration.property === 'list-style-type') {
    return counterStyleName(declaration.value)
  }
  if (declaration.property === 'unparsed') {
    const property = declaration.value.propertyId.property
    if (property !== 'list-style' && property !== 'list-style-type') {
      return undefined
    }
    return identsIn(declaration.value.value)
  }
  return undefined
}

function animationName(name: AnimationName): string[] {
  if (name.type === 'ident' || name.type === 'string') return [name.value]
  return []
}

function counterStyleName(value: ListStyleType): string[] {
  if (value.type === 'counter-style' && value.value.type === 'name') {
    return [value.value.value]
  }
  return []
}

function identsIn(value: unknown): string[] {
  const idents: string[] = []
  collectIdents(value, idents)
  return idents
}

function collectIdents(value: unknown, into: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectIdents(item, into)
    return
  }
  if (typeof value !== 'object' || value === null) return
  if (
    'type' in value &&
    value.type === 'ident' &&
    'value' in value &&
    typeof value.value === 'string'
  ) {
    into.push(value.value)
  }
  for (const nested of Object.values(value)) collectIdents(nested, into)
}
