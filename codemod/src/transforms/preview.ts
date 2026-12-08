/**
 * `.storybook/preview` transform: migrates v2 wiring (`initialize`,
 * `mswLoader`, `mswDecorator`) to `mswLoader()` (CSF 3) or `addonMsw()` (CSF Next).
 */

import {
  type ConfigFile,
  type CsfMutationResult,
  type ESTree,
  type SourceEditor,
  appendToList,
  argumentList,
  arrayList,
  detachedTextOf,
  importedName,
  isCsfFactoryPreview,
  lineIndent,
  loadConfig,
  objectList,
  prependToList,
  printConfig,
  printString,
  reindent,
  removeFromList
} from 'storybook/internal/csf-tools'
import {
  type SourceList,
  ADDON_PACKAGE,
  findObjectProperty,
  itemComments,
  printCall,
  removeOwnStatement
} from './shared'
import { migrateMswOnObject } from './stories'

const CSF3_SUBPATH = 'msw-storybook-addon/csf3'
const PREVIEW_SUBPATH = 'msw-storybook-addon/preview'
const MSW_BROWSER = 'msw/browser'

export interface PreviewTransformOptions {
  /** Also migrate preview-level `parameters.msw` to `beforeEach({ msw })`. */
  migrateParameters?: boolean
}

export interface PreviewTransformResult {
  /** Transformed source, or null when unchanged or skipped (see `warnings`). */
  code: string | null
  /** Human-readable reasons for anything the codemod refused to migrate. */
  warnings: string[]
  /** Whether the preview uses `definePreview`; undefined when it did not parse. */
  csfNext?: boolean
}

interface AddonImports {
  /** Local name of `initialize`, if imported. */
  initialize?: string
  /** Local name of `mswLoader`, if imported (from the root or /csf3). */
  mswLoader?: string
  /** Local name of `mswDecorator`, if imported. */
  mswDecorator?: string
  /** Local name of the default export (`addonMsw`), if imported. */
  addonDefault?: string
  /**
   * Local name of `import * as x from 'msw-storybook-addon/preview'`, which
   * `storybook automigrate csf-factories` injects into `addons`; a no-op in v3.
   */
  previewNamespace?: string
}

/** A top-level `initialize(...)` call, with its arguments as source text. */
interface InitializeFold {
  /** The statement to remove. Only valid before the first commit. */
  stmt: ESTree.ExpressionStatement
  /** `worker.start()` options — first argument, carried verbatim. */
  options?: string
  /** Initial handlers — second argument, spread into `setupWorker(...)`. */
  handlers?: string[]
}

type EditOutcome = 'changed' | 'unchanged' | 'conflict'

/** A config edit that was refused; the file is then left alone. */
class RefusedEditError extends Error {}

export function transformPreview(
  source: string,
  options: PreviewTransformOptions = {}
): PreviewTransformResult {
  const warnings: string[] = []
  let parsed: ConfigFile
  try {
    parsed = loadConfig(source).parse()
  } catch {
    return { code: null, warnings }
  }

  try {
    return migratePreview(parsed, source, options, warnings)
  } catch (error) {
    if (!(error instanceof RefusedEditError)) throw error
    warnings.push(
      `The preview config could not be edited (${error.message}); you will need to migrate this file yourself.`
    )
    return { code: null, warnings, csfNext: isCsfFactoryPreview(parsed) }
  }
}

/**
 * Analysis runs on the first parse; each edit then commits, so every step
 * reads `parsed.node` / `parsed.program` afresh.
 */
function migratePreview(
  parsed: ConfigFile,
  source: string,
  options: PreviewTransformOptions,
  warnings: string[]
): PreviewTransformResult {
  const imports = collectAddonImports(parsed.program.body)
  const previewObj = parsed.node
  const isFactories = isCsfFactoryPreview(parsed)

  const analyzed = imports.initialize
    ? analyzeInitialize(parsed, imports.initialize, warnings)
    : null
  if (analyzed === 'skip') {
    return { code: null, warnings, csfNext: isFactories }
  }
  const fold = analyzed

  const usesMsw =
    imports.initialize != null ||
    imports.mswLoader != null ||
    imports.mswDecorator != null ||
    imports.addonDefault != null

  if (!previewObj) {
    if (usesMsw) {
      warnings.push(
        'Could not find the preview config object (the default export); you will need to migrate this file yourself.'
      )
    }
    return { code: null, warnings, csfNext: isFactories }
  }

  const needsSetup =
    fold != null && (fold.options != null || fold.handlers != null)
  const setupFromFold = needsSetup ? buildSetupFunction(parsed, fold) : null

  let changed = false

  if (isFactories) {
    // A setup function carried by `mswLoader(setup)` moves onto `addonMsw(setup)`.
    const loaderSetup = imports.mswLoader
      ? collectLoaderSetup(previewObj, imports.mswLoader)
      : null
    if (loaderSetup === 'conflict') {
      warnings.push(
        'Multiple `mswLoader(...)` setup functions found; you will need to migrate this file yourself.'
      )
      return { code: null, warnings, csfNext: true }
    }
    if (needsSetup && loaderSetup != null) {
      warnings.push(
        'Both `initialize(...)` options and a `mswLoader(...)` setup function exist; you will need to merge them into one setup function yourself.'
      )
      return { code: null, warnings, csfNext: true }
    }

    const { mswLoader, mswDecorator, previewNamespace } = imports
    const loaderRef =
      mswLoader != null && hasMswRef(previewObj, 'loaders', mswLoader)
        ? mswLoader
        : null
    const decoratorRef =
      mswDecorator != null && hasMswRef(previewObj, 'decorators', mswDecorator)
        ? mswDecorator
        : null
    const namespaceRef =
      previewNamespace != null &&
      findAddonsEntryIndex(previewObj, previewNamespace) !== -1
        ? previewNamespace
        : null
    const hasWiring =
      loaderRef != null ||
      decoratorRef != null ||
      namespaceRef != null ||
      fold != null

    if (!hasWiring) {
      if (options.migrateParameters) {
        if (migratePreviewParameters(parsed, warnings)) changed = true
      }
      return finish(parsed, source, changed, warnings, true)
    }

    if (fold != null) removeFoldedStatement(parsed, fold)

    // Registered before the loader is stripped, so the object keeps its layout.
    const addonResult = ensureFactoriesAddon(
      parsed,
      imports,
      setupFromFold ?? loaderSetup,
      warnings
    )
    if (addonResult === 'conflict') {
      return { code: null, warnings, csfNext: true }
    }
    changed = true

    if (loaderRef != null) stripMswRef(parsed, 'loaders', loaderRef)
    if (decoratorRef != null) stripMswRef(parsed, 'decorators', decoratorRef)

    removeSpecifiers(parsed, ['initialize', 'mswLoader', 'mswDecorator'])
    if (namespaceRef != null) removePreviewNamespaceImport(parsed, namespaceRef)
    if (needsSetup) ensureSetupWorkerImport(parsed)
  } else {
    // A stray default import alone does not justify injecting wiring.
    const usesLoaderPath =
      imports.mswLoader != null || imports.mswDecorator != null || fold != null
    if (!usesLoaderPath) {
      if (options.migrateParameters) {
        if (migratePreviewParameters(parsed, warnings)) changed = true
      }
      return finish(parsed, source, changed, warnings, false)
    }

    if (fold != null) {
      removeFoldedStatement(parsed, fold)
      changed = true
    }

    const loaderName = imports.mswLoader ?? 'mswLoader'
    const loaderResult = ensureLoaderCall(parsed, loaderName, setupFromFold)
    if (loaderResult === 'conflict') {
      warnings.push(
        '`initialize(...)` options could not be folded: the existing `mswLoader(...)` already receives a setup function. You will need to merge them yourself.'
      )
      return { code: null, warnings, csfNext: false }
    }
    if (loaderResult === 'changed') changed = true

    if (imports.mswDecorator) {
      if (stripMswRef(parsed, 'decorators', imports.mswDecorator))
        changed = true
    }

    if (removeSpecifiers(parsed, ['initialize', 'mswDecorator'])) changed = true
    if (retargetLoaderImport(parsed)) changed = true
    if (ensureLoaderImport(parsed, loaderName)) changed = true
    if (needsSetup) ensureSetupWorkerImport(parsed)
  }

  if (options.migrateParameters) {
    if (migratePreviewParameters(parsed, warnings)) changed = true
  }

  return finish(parsed, source, changed, warnings, isFactories)
}

function finish(
  parsed: ConfigFile,
  source: string,
  changed: boolean,
  warnings: string[],
  csfNext: boolean
): PreviewTransformResult {
  if (!changed) return { code: null, warnings, csfNext }
  const code = printConfig(parsed).code
  return { code: code === source ? null : code, warnings, csfNext }
}

/** Unwrap a path edit's result, refusing the whole file when it was refused. */
function check(result: CsfMutationResult): boolean {
  if (!result.ok) throw new RefusedEditError(result.diagnostic.message)
  return result.changed
}


function collectAddonImports(body: ESTree.Program['body']): AddonImports {
  const out: AddonImports = {}
  for (const stmt of body) {
    if (stmt.type !== 'ImportDeclaration') continue
    const src = stmt.source.value
    if (src === PREVIEW_SUBPATH) {
      for (const spec of stmt.specifiers) {
        if (spec.type === 'ImportNamespaceSpecifier') {
          out.previewNamespace = spec.local.name
        }
      }
      continue
    }
    if (src !== ADDON_PACKAGE && src !== CSF3_SUBPATH) continue
    for (const spec of stmt.specifiers) {
      if (spec.type === 'ImportDefaultSpecifier') {
        out.addonDefault = spec.local.name
      } else if (spec.type === 'ImportSpecifier') {
        const name = importedName(spec.imported)
        if (name === 'initialize') out.initialize = spec.local.name
        if (name === 'mswLoader') out.mswLoader = spec.local.name
        if (name === 'mswDecorator') out.mswDecorator = spec.local.name
      }
    }
  }
  return out
}

/** Remove named addon imports; emptied declarations go with them. */
function removeSpecifiers(parsed: ConfigFile, names: string[]): boolean {
  const fromRoot = check(parsed.removeImport(names, ADDON_PACKAGE))
  const fromCsf3 = check(parsed.removeImport(names, CSF3_SUBPATH))
  return fromRoot || fromCsf3
}

/** Move a root-package `mswLoader` import onto the /csf3 subpath. */
function retargetLoaderImport(parsed: ConfigFile): boolean {
  let changed = false
  let found = findNamedImport(parsed, ADDON_PACKAGE, 'mswLoader')
  while (found) {
    const { declaration, specifier } = found
    if (declaration.specifiers.length === 1) {
      // Only specifier: retarget in place so the import keeps its position.
      const quote = declaration.source.raw?.[0] ?? parsed.editor.quote
      parsed.editor.edits.overwrite(
        declaration.source.start,
        declaration.source.end,
        printString(CSF3_SUBPATH, quote)
      )
      parsed.editor.commit()
    } else {
      check(parsed.removeImport(['mswLoader'], ADDON_PACKAGE))
      const binding = loaderBinding(specifier.local.name)
      check(parsed.setImport([binding], CSF3_SUBPATH))
    }
    changed = true
    found = findNamedImport(parsed, ADDON_PACKAGE, 'mswLoader')
  }
  return changed
}

function ensureLoaderImport(parsed: ConfigFile, localName: string): boolean {
  if (findNamedImport(parsed, CSF3_SUBPATH, 'mswLoader')) return false
  return check(parsed.setImport([loaderBinding(localName)], CSF3_SUBPATH))
}

function ensureSetupWorkerImport(parsed: ConfigFile): void {
  check(parsed.setImport(['setupWorker'], MSW_BROWSER))
}

/** Drop `import * as x from 'msw-storybook-addon/preview'` once its `addons` entry is replaced. */
function removePreviewNamespaceImport(parsed: ConfigFile, name: string): void {
  check(parsed.removeImport({ namespace: name }, PREVIEW_SUBPATH))
}

function loaderBinding(localName: string): string {
  return localName === 'mswLoader' ? 'mswLoader' : `mswLoader as ${localName}`
}

function findNamedImport(
  parsed: ConfigFile,
  source: string,
  name: string
):
  | { declaration: ESTree.ImportDeclaration; specifier: ESTree.ImportSpecifier }
  | undefined {
  for (const stmt of parsed.program.body) {
    if (stmt.type !== 'ImportDeclaration' || stmt.source.value !== source)
      continue
    for (const specifier of stmt.specifiers) {
      if (
        specifier.type === 'ImportSpecifier' &&
        importedName(specifier.imported) === name
      ) {
        return { declaration: stmt, specifier }
      }
    }
  }
  return undefined
}


function analyzeInitialize(
  parsed: ConfigFile,
  localName: string,
  warnings: string[]
): InitializeFold | null | 'skip' {
  const calls: { stmt: ESTree.ExpressionStatement; call: ESTree.CallExpression }[] =
    []
  for (const stmt of parsed.program.body) {
    if (
      stmt.type === 'ExpressionStatement' &&
      stmt.expression.type === 'CallExpression' &&
      stmt.expression.callee.type === 'Identifier' &&
      stmt.expression.callee.name === localName
    ) {
      calls.push({ stmt, call: stmt.expression })
    }
  }

  // Any other reference (captured return value, conditional call, passing
  // the function around) cannot be rewritten faithfully.
  const binding = parsed.editor.scopes.program.lookup(localName)
  const callees = new Set<ESTree.Node>(calls.map(({ call }) => call.callee))
  const otherReferences = (binding?.references ?? []).filter(
    (ref) => !callees.has(ref)
  )
  if (otherReferences.length > 0) {
    warnings.push(
      `\`${localName}\` is used in a way the codemod cannot rewrite (e.g. its return value is captured, or it is called conditionally). You will need to migrate this file yourself — see the "initialize is removed" section of the migration guide.`
    )
    return 'skip'
  }

  if (calls.length === 0) return null

  if (calls.length > 1) {
    warnings.push(
      `Multiple \`${localName}(...)\` calls found; you will need to migrate this file yourself.`
    )
    return 'skip'
  }

  const { stmt, call } = calls[0]
  const args = call.arguments

  if (args.some((a) => a.type === 'SpreadElement')) {
    warnings.push(
      `\`${localName}(...)\` receives arguments the codemod cannot carry over (e.g. spreads); you will need to migrate this file yourself.`
    )
    return 'skip'
  }
  if (args.length > 2) {
    warnings.push(
      `\`${localName}(...)\` receives more than two arguments; you will need to migrate this file yourself.`
    )
    return 'skip'
  }

  const [options, handlers] = args
  return {
    stmt,
    options: options ? detachedTextOf(options) : undefined,
    handlers: handlers ? initialHandlerTexts(parsed, handlers) : undefined
  }
}

/**
 * Arguments for `setupWorker(...)`, with their comments: an array's
 * elements, or a spread of anything else.
 *
 * @example
 * initialize(options, [a, b]) // setupWorker(a, b)
 * initialize(options, shared) // setupWorker(...shared)
 */
function initialHandlerTexts(
  parsed: ConfigFile,
  handlers: ESTree.Node
): string[] {
  if (handlers.type !== 'ArrayExpression') {
    return [`...${detachedTextOf(handlers)}`]
  }
  const { editor } = parsed
  const list = arrayList(editor, handlers)
  return handlers.elements.flatMap((el) =>
    el ? [itemComments(editor, list, el) + detachedTextOf(el)] : []
  )
}

/** Must run before any other edit: `fold.stmt` belongs to the first parse. */
function removeFoldedStatement(parsed: ConfigFile, fold: InitializeFold): void {
  removeOwnStatement(parsed.editor, fold.stmt)
  parsed.editor.commit()
}

/**
 * Source text of the setup function `initialize(...)` folds into.
 *
 * @example
 * async () => {
 *   const worker = setupWorker(...initialHandlers)
 *   await worker.start(options)
 *   return worker
 * }
 */
function buildSetupFunction(parsed: ConfigFile, fold: InitializeFold): string {
  const { indent } = parsed.editor
  const semi = parsed.editor.semicolons ? ';' : ''
  const handlers = fold.handlers ?? []
  const options = fold.options ? reindent(fold.options, '', indent) : ''
  return [
    'async () => {',
    `${indent}${printCall('const worker = setupWorker', handlers, indent, indent)}${semi}`,
    `${indent}await worker.start(${options})${semi}`,
    `${indent}return worker${semi}`,
    '}'
  ].join('\n')
}

function ensureLoaderCall(
  parsed: ConfigFile,
  loaderName: string,
  setupFn: string | null
): EditOutcome {
  const callText = `${loaderName}(${setupFn ?? ''})`
  const loadersProp = findObjectProperty(previewNode(parsed), 'loaders')

  if (!loadersProp) {
    // Callers only get here when the file used the addon.
    prependProperty(parsed, `loaders: [${callText}]`)
    return 'changed'
  }

  const value = loadersProp.value
  if (isIdentifierNamed(value, loaderName)) {
    replaceNode(parsed, value, `[${callText}]`)
    return 'changed'
  }
  if (value.type !== 'ArrayExpression') return 'unchanged'

  for (const el of value.elements) {
    if (el == null) continue
    if (isIdentifierNamed(el, loaderName)) {
      replaceNode(parsed, el, callText)
      return 'changed'
    }
    if (isCallTo(el, loaderName)) {
      if (!setupFn) return 'unchanged'
      if (el.arguments.length > 0) return 'conflict'
      appendArgument(parsed, el, setupFn)
      return 'changed'
    }
  }

  editList(parsed, value, (editor, list) =>
    appendToList(editor, list, [callText])
  )
  return 'changed'
}

/** Whether `propName` holds `refName` or a call to it, alone or in an array. */
function hasMswRef(
  obj: ESTree.ObjectExpression,
  propName: string,
  refName: string
): boolean {
  const prop = findObjectProperty(obj, propName)
  if (!prop) return false
  if (isIdentifierNamed(prop.value, refName)) return true
  return (
    prop.value.type === 'ArrayExpression' &&
    prop.value.elements.some((el) => el != null && isMswRef(el, refName))
  )
}

/** Drop `refName` entries from `propName`, and the property once they were all it held. */
function stripMswRef(
  parsed: ConfigFile,
  propName: string,
  refName: string
): boolean {
  const prop = findObjectProperty(previewNode(parsed), propName)
  if (!prop) return false
  const value = prop.value

  if (isIdentifierNamed(value, refName)) {
    removeProperty(parsed, prop)
    return true
  }
  if (value.type !== 'ArrayExpression') return false

  const refs = value.elements.filter(
    (el): el is ESTree.Expression | ESTree.SpreadElement =>
      el != null && isMswRef(el, refName)
  )
  if (refs.length === 0) return false
  if (refs.length === value.elements.length) {
    removeProperty(parsed, prop)
  } else {
    editList(parsed, value, (editor, list) =>
      removeFromList(editor, list, refs)
    )
  }
  return true
}

function ensureFactoriesAddon(
  parsed: ConfigFile,
  imports: AddonImports,
  setupFn: string | null,
  warnings: string[]
): EditOutcome {
  let localName = imports.addonDefault

  const addonsArray = (): ESTree.ArrayExpression | null => {
    const prop = findObjectProperty(previewNode(parsed), 'addons')
    return prop?.value.type === 'ArrayExpression' ? prop.value : null
  }
  const namespaceEntry = (): ESTree.Node | null => {
    const addons = addonsArray()
    const name = imports.previewNamespace
    if (!addons || !name) return null
    const entry = addons.elements.find(
      (el) => el != null && isIdentifierNamed(el, name)
    )
    return entry ?? null
  }
  const removeNamespaceEntry = (): boolean => {
    const addons = addonsArray()
    const entry = namespaceEntry()
    if (!addons || !entry) return false
    editList(parsed, addons, (editor, list) =>
      removeFromList(editor, list, [entry])
    )
    return true
  }

  // Conflict detection runs before any mutation.
  const existing = localName ? addonsArray() : null
  if (localName && existing) {
    for (const el of existing.elements) {
      if (el == null) continue
      const isBare = isIdentifierNamed(el, localName)
      const isCall = isCallTo(el, localName)
      if (!isBare && !isCall) continue
      if (setupFn && isCall) {
        if (el.arguments.length > 0) {
          warnings.push(
            'A setup function could not be folded: the existing `addonMsw(...)` already receives one. You will need to merge them yourself.'
          )
          return 'conflict'
        }
        appendArgument(parsed, el, setupFn)
        removeNamespaceEntry()
        return 'changed'
      }
      // Registered and nothing to fold; a leftover namespace entry still goes.
      return removeNamespaceEntry() ? 'changed' : 'unchanged'
    }
  }

  if (!localName) {
    localName = 'addonMsw'
    check(parsed.setImport(localName, ADDON_PACKAGE))
  }

  const callText = `${localName}(${setupFn ?? ''})`

  // The entry `storybook automigrate csf-factories` injects is replaced in place.
  const entry = namespaceEntry()
  if (entry) {
    replaceNode(parsed, entry, callText)
    return 'changed'
  }

  if (!findObjectProperty(previewNode(parsed), 'addons')) {
    prependProperty(parsed, `addons: [${callText}]`)
    return 'changed'
  }
  const addons = addonsArray()
  if (!addons) {
    warnings.push(
      '`addons` in definePreview is not an array literal; you will need to register `addonMsw()` yourself.'
    )
    return 'conflict'
  }
  editList(parsed, addons, (editor, list) =>
    prependToList(editor, list, [callText])
  )
  return 'changed'
}

/** Setup function text carried by `mswLoader(setup)` entries in `loaders`. */
function collectLoaderSetup(
  previewObj: ESTree.ObjectExpression,
  loaderName: string
): string | null | 'conflict' {
  const prop = findObjectProperty(previewObj, 'loaders')
  if (!prop) return null

  const candidates =
    prop.value.type === 'ArrayExpression' ? prop.value.elements : [prop.value]
  const calls = candidates.filter(
    (el): el is ESTree.CallExpression =>
      el != null && isCallTo(el, loaderName) && el.arguments.length > 0
  )

  if (calls.length === 0) return null
  if (calls.length > 1 || calls[0].arguments.length > 1) return 'conflict'
  const arg = calls[0].arguments[0]
  return arg.type === 'SpreadElement' ? 'conflict' : detachedTextOf(arg)
}

/** Index of a bare-identifier entry in `addons: [...]`, or -1. */
function findAddonsEntryIndex(
  previewObj: ESTree.ObjectExpression,
  name: string
): number {
  const prop = findObjectProperty(previewObj, 'addons')
  if (!prop || prop.value.type !== 'ArrayExpression') return -1
  return prop.value.elements.findIndex(
    (el) => el != null && isIdentifierNamed(el, name)
  )
}

function migratePreviewParameters(
  parsed: ConfigFile,
  warnings: string[]
): boolean {
  const outcome = migrateMswOnObject(parsed.editor, previewNode(parsed))
  if (outcome === 'unrecognized-shape') {
    warnings.push(
      'Preview-level `parameters.msw` has a shape the codemod does not recognize; you will need to migrate it to `beforeEach({ msw })` yourself.'
    )
  } else if (outcome === 'existing-before-each') {
    warnings.push(
      'The preview already defines `beforeEach`; you will need to move the `parameters.msw` handlers into it yourself.'
    )
  }
  if (outcome !== 'changed') return false
  parsed.editor.commit()
  return true
}

/** The config object of the current parse; it exists once analysis passed. */
function previewNode(parsed: ConfigFile): ESTree.ObjectExpression {
  const { node } = parsed
  if (!node) throw new RefusedEditError('the config object is gone')
  return node
}

/**
 * Config edits go through the text helpers, not the path API: they touch only
 * the object's own properties, so a spread beside them is no reason to refuse.
 *
 * @example
 * export default { ...base, loaders: [mswLoader] }
 */
function prependProperty(parsed: ConfigFile, text: string): void {
  const { editor } = parsed
  prependToList(editor, objectList(editor, previewNode(parsed)), [text])
  editor.commit()
}

function removeProperty(parsed: ConfigFile, prop: ESTree.ObjectProperty): void {
  const { editor } = parsed
  removeFromList(editor, objectList(editor, previewNode(parsed)), [prop])
  editor.commit()
}

/** Overwrite a node with source text written at column 0. */
function replaceNode(
  parsed: ConfigFile,
  node: ESTree.Node,
  text: string
): void {
  const { editor } = parsed
  const indented = reindent(text, '', lineIndent(editor.code, node.start))
  editor.edits.overwrite(node.start, node.end, indented)
  editor.commit()
}

function appendArgument(
  parsed: ConfigFile,
  call: ESTree.CallExpression,
  text: string
): void {
  const { editor } = parsed
  appendToList(editor, argumentList(editor, call), [text])
  editor.commit()
}

function editList(
  parsed: ConfigFile,
  array: ESTree.ArrayExpression,
  edit: (editor: SourceEditor, list: SourceList) => void
): void {
  const { editor } = parsed
  edit(editor, arrayList(editor, array))
  editor.commit()
}

function isIdentifierNamed(node: ESTree.Node, name: string): boolean {
  return node.type === 'Identifier' && node.name === name
}

function isCallTo(
  node: ESTree.Node,
  name: string
): node is ESTree.CallExpression {
  return node.type === 'CallExpression' && isIdentifierNamed(node.callee, name)
}

function isMswRef(node: ESTree.Node, name: string): boolean {
  return isIdentifierNamed(node, name) || isCallTo(node, name)
}
