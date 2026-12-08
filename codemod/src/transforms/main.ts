/**
 * `.storybook/main` transform: registers `msw-storybook-addon` in `addons`,
 * following the resolver convention of the existing entries.
 */

import {
  type ConfigFile,
  type ESTree,
  isStringLiteral,
  loadConfig,
  parseExpression,
  printConfig,
  printString
} from 'storybook/internal/csf-tools'
import { ADDON_PACKAGE, findObjectProperty } from './shared'

export function transformMain(source: string): string | null {
  let parsed: ConfigFile
  try {
    parsed = loadConfig(source).parse()
  } catch {
    return null
  }

  if (!parsed.node) return null

  const addonsProp = findObjectProperty(parsed.node, 'addons')
  if (!addonsProp) {
    return appendAddon(parsed, ADDON_PACKAGE)
  }

  // Refuse rather than guess for e.g. a shared list variable.
  if (addonsProp.value.type !== 'ArrayExpression') return null
  const addons = addonsProp.value

  if (alreadyHasAddon(addons)) return null

  // pnpm setups wrap entries in a resolver (`getAbsolutePath('addon')`); a
  // plain string would not resolve there, so the new entry follows suit.
  const wrapper = detectWrapperName(addons)
  if (wrapper) {
    const arg = printString(ADDON_PACKAGE, parsed.editor.quote)
    return appendAddon(parsed, parseExpression(`${wrapper}(${arg})`))
  }
  return appendAddon(parsed, ADDON_PACKAGE)
}

function appendAddon(
  parsed: ConfigFile,
  entry: string | ESTree.Expression
): string | null {
  if (!parsed.append(['addons'], entry).ok) return null
  return printConfig(parsed).code
}

/**
 * The addon package an `addons` entry refers to.
 *
 * @example
 * 'pkg'
 * getAbsolutePath('pkg')
 * { name: 'pkg' }
 * { name: getAbsolutePath('pkg') }
 */
function resolveAddonName(el: ESTree.Node): string | null {
  if (isStringLiteral(el)) return el.value
  const wrapped = wrappedAddon(el)
  if (wrapped) return wrapped.name
  if (el.type === 'ObjectExpression') {
    const name = findObjectProperty(el, 'name')
    if (name) return resolveAddonName(name.value)
  }
  return null
}

function alreadyHasAddon(arr: ESTree.ArrayExpression): boolean {
  return arr.elements.some(
    (el) => el != null && resolveAddonName(el) === ADDON_PACKAGE
  )
}

/** The resolver function name used by existing entries, if any. */
function detectWrapperName(arr: ESTree.ArrayExpression): string | null {
  for (const el of arr.elements) {
    const wrapped = el && wrappedAddon(el)
    if (wrapped) return wrapped.callee
  }
  return null
}

/** `resolver('pkg')`: any single-string-argument call on an identifier. */
function wrappedAddon(
  el: ESTree.Node
): { callee: string; name: string } | null {
  if (
    el.type === 'CallExpression' &&
    el.callee.type === 'Identifier' &&
    el.arguments.length === 1 &&
    isStringLiteral(el.arguments[0])
  ) {
    return { callee: el.callee.name, name: el.arguments[0].value }
  }
  return null
}
