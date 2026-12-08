/**
 * Story-file transform: moves recognized `parameters.msw` shapes into a
 * `beforeEach({ msw })` annotation, and reports the stories it skips.
 */

import {
  type CsfFile,
  type ESTree,
  type SourceEditor,
  arrayList,
  detachedTextOf,
  lineIndent,
  loadCsf,
  objectList,
  objectProperty,
  printCsf,
  removeFromList
} from 'storybook/internal/csf-tools'
import {
  findObjectProperty,
  isDataProperty,
  itemComments,
  printCall,
  removeOwnStatement,
  statementEnd
} from './shared'

/** Why a story was left alone. The CLI phrases its guidance per reason. */
export type SkipReason = 'unrecognized-shape' | 'existing-before-each'

export interface SkippedStory {
  /** Export name of the story, or `meta`. */
  story: string
  /** Why it was left alone. */
  reason: SkipReason
}

export interface StoryTransformResult {
  /** Transformed source, or null when no changes were needed. */
  code: string | null
  /** Stories left for the user to migrate, surfaced by the CLI as warnings. */
  skippedStories: SkippedStory[]
}

export type MigrationOutcome = 'changed' | 'noop' | SkipReason

interface Csf2Annotation {
  /** The `Foo.parameters = {...}` / `Foo.story = {...}` statement. */
  stmt: ESTree.ExpressionStatement
  /** Local name of the story, as the statement assigns to it. */
  storyName: string
  /** `parameters` for CSF2, `story` for v1. */
  form: 'parameters' | 'story'
  /** The assigned object literal. */
  container: ESTree.ObjectExpression
}

interface StoryAssignment {
  /** The `Foo.field = value` statement. */
  stmt: ESTree.ExpressionStatement
  /** Local name of the story. */
  storyName: string
  /** The assigned field. */
  field: string
  /** The assigned value. */
  value: ESTree.Expression
}

/** The source of the `parameters.msw` handlers and of their comments. */
interface MswHandlers {
  /** Handler texts, each with the comments that surround it. */
  texts: string[]
  /** Comments around the `msw` key, for the generated `beforeEach`. */
  comments: string
}

export function transformStory(source: string): StoryTransformResult {
  const skipped: SkippedStory[] = []
  let parsed: CsfFile
  try {
    parsed = loadCsf(source, {
      makeTitle: (title?: string) => title || 'default'
    }).parse()
  } catch {
    return { code: null, skippedStories: [] }
  }

  const editor = parsed.editor
  let changed = false
  const record = (story: string, result: MigrationOutcome): void => {
    if (result === 'changed') changed = true
    else if (result !== 'noop') skipped.push({ story, reason: result })
  }

  // Edits are batched without committing, so every node read here stays
  // current; each target edits a disjoint span of the file.
  for (const story of parsed.objects({ meta: false })) {
    if (story.target.kind !== 'story' || !story.node) continue
    record(story.target.exportName, migrateMswOnObject(editor, story.node))
  }
  for (const meta of parsed.objects({ stories: false })) {
    if (meta.node) record('meta', migrateMswOnObject(editor, meta.node))
  }

  // Walked by hand: `objects()` skips a story whose binding is used as a value.
  const exportNames = new Map(
    parsed.stories.map((s) => [s.localName ?? s.exportName, s.exportName])
  )
  const assignments = parsed.program.body.flatMap((stmt) => {
    const assignment = asStoryAssignment(stmt)
    return assignment && exportNames.has(assignment.storyName)
      ? [assignment]
      : []
  })
  const withBeforeEach = new Set(
    assignments.flatMap((a) => (a.field === 'beforeEach' ? [a.storyName] : []))
  )
  for (const assignment of assignments) {
    const annotation = asCsf2Annotation(assignment)
    if (!annotation) continue
    record(
      exportNames.get(annotation.storyName) ?? annotation.storyName,
      migrateCsf2Annotation(
        editor,
        annotation,
        withBeforeEach.has(annotation.storyName)
      )
    )
  }

  if (!changed) {
    return { code: null, skippedStories: skipped }
  }
  return { code: printCsf(parsed).code, skippedStories: skipped }
}

/**
 * Move `parameters.msw` of an object literal into a `beforeEach({ msw })`
 * method placed before `parameters`. Writes pending edits; does not commit.
 */
export function migrateMswOnObject(
  editor: SourceEditor,
  obj: ESTree.ObjectExpression
): MigrationOutcome {
  const parametersProp = findObjectProperty(obj, 'parameters')
  if (!parametersProp || parametersProp.value.type !== 'ObjectExpression')
    return 'noop'
  const parameters = parametersProp.value
  const mswProp = findObjectProperty(parameters, 'msw')
  if (!mswProp) return 'noop'

  const handlers = readMswHandlers(editor, parameters, mswProp)
  if (!handlers) return 'unrecognized-shape'

  // Never overwrite user code; they merge the handlers in themselves.
  if (handlers.texts.length > 0 && objectProperty(obj, 'beforeEach'))
    return 'existing-before-each'

  const parametersEmptied = parameters.properties.length === 1

  if (handlers.texts.length === 0) {
    if (parametersEmptied) {
      removeFromList(editor, objectList(editor, obj), [parametersProp])
    } else {
      removeFromList(editor, objectList(editor, parameters), [mswProp])
    }
    return 'changed'
  }

  const indent = lineIndent(editor.code, parametersProp.start)
  const method = buildBeforeEachMethod(editor, handlers, indent)
  if (parametersEmptied) {
    editor.edits.overwrite(parametersProp.start, parametersProp.end, method)
  } else {
    removeFromList(editor, objectList(editor, parameters), [mswProp])
    const onOwnLine = editor.code
      .slice(obj.start, parametersProp.start)
      .includes('\n')
    editor.edits.prependRight(
      parametersProp.start,
      `${method},${onOwnLine ? `\n${indent}` : ' '}`
    )
  }
  return 'changed'
}

function migrateCsf2Annotation(
  editor: SourceEditor,
  { stmt, storyName, form, container }: Csf2Annotation,
  hasBeforeEach: boolean
): MigrationOutcome {
  let parametersObj: ESTree.ObjectExpression
  let storyParametersProp: ESTree.ObjectProperty | undefined
  if (form === 'parameters') {
    parametersObj = container
  } else {
    storyParametersProp = findObjectProperty(container, 'parameters')
    if (
      !storyParametersProp ||
      storyParametersProp.value.type !== 'ObjectExpression'
    ) {
      return 'noop'
    }
    parametersObj = storyParametersProp.value
  }

  const mswProp = findObjectProperty(parametersObj, 'msw')
  if (!mswProp) return 'noop'

  // A v1 `Foo.story = {...}` is not read as story fields, so its keys are checked directly.
  if (
    hasBeforeEach ||
    (form === 'story' && objectProperty(container, 'beforeEach'))
  ) {
    return 'existing-before-each'
  }

  const handlers = readMswHandlers(editor, parametersObj, mswProp)
  if (!handlers) return 'unrecognized-shape'

  const parametersEmptied = parametersObj.properties.length === 1
  const statementEmptied =
    parametersEmptied &&
    (form === 'parameters' || container.properties.length === 1)

  if (statementEmptied) {
    if (handlers.texts.length === 0) {
      removeOwnStatement(editor, stmt)
    } else {
      editor.edits.overwrite(
        stmt.start,
        statementEnd(editor, stmt),
        buildBeforeEachAssignment(editor, storyName, handlers)
      )
    }
    return 'changed'
  }

  if (storyParametersProp && parametersEmptied) {
    removeFromList(editor, objectList(editor, container), [storyParametersProp])
  } else {
    removeFromList(editor, objectList(editor, parametersObj), [mswProp])
  }
  if (handlers.texts.length > 0) {
    editor.edits.appendLeft(
      statementEnd(editor, stmt),
      `\n\n${buildBeforeEachAssignment(editor, storyName, handlers)}`
    )
  }
  return 'changed'
}

/**
 * Source text of a `beforeEach` method whose first line starts at `indent`.
 *
 * @example
 * beforeEach({ msw }) {
 *   msw.use(a, b)
 * }
 */
function buildBeforeEachMethod(
  editor: SourceEditor,
  handlers: MswHandlers,
  indent: string
): string {
  const inner = indent + editor.indent
  const semi = editor.semicolons ? ';' : ''
  const use = printCall('msw.use', handlers.texts, inner, editor.indent)
  const comments = handlers.comments.replaceAll('\n', `\n${indent}`)
  return `${comments}beforeEach({ msw }) {\n${inner}${use}${semi}\n${indent}}`
}

/**
 * Source text of a top-level CSF2 `beforeEach` annotation.
 *
 * @example
 * Foo.beforeEach = ({ msw }) => {
 *   msw.use(a)
 * }
 */
function buildBeforeEachAssignment(
  editor: SourceEditor,
  storyName: string,
  handlers: MswHandlers
): string {
  const semi = editor.semicolons ? ';' : ''
  const use = printCall('msw.use', handlers.texts, editor.indent, editor.indent)
  return `${handlers.comments}${storyName}.beforeEach = ({ msw }) => {\n${editor.indent}${use}${semi}\n}${semi}`
}

/** `extractHandlers` of an `msw` property, with the comments around its key. */
function readMswHandlers(
  editor: SourceEditor,
  parameters: ESTree.ObjectExpression,
  mswProp: ESTree.ObjectProperty
): MswHandlers | null {
  const texts = extractHandlers(editor, mswProp.value)
  if (!texts) return null
  const comments = itemComments(editor, objectList(editor, parameters), mswProp)
  return { texts, comments }
}

/**
 * The handler texts to spread into `msw.use(...)`, each with its comments,
 * or null for a shape the codemod does not recognize.
 *
 * @example
 * extractHandlers(`[a, ...b]`) // ['a', '...b']
 * extractHandlers(`{ handlers: [a] }`) // ['a']
 * extractHandlers(`{ handlers: { x: a, y: [b] } }`) // ['a', 'b']
 * extractHandlers(`getHandlers()`) // null
 */
function extractHandlers(
  editor: SourceEditor,
  value: ESTree.Node
): string[] | null {
  if (value.type === 'ArrayExpression') {
    return collectArrayElements(editor, value)
  }
  if (value.type !== 'ObjectExpression') return null

  const handlersProp = findObjectProperty(value, 'handlers')
  if (!handlersProp) return null
  const hv = handlersProp.value
  if (hv.type === 'ArrayExpression') return collectArrayElements(editor, hv)
  if (hv.type !== 'ObjectExpression') return null

  const acc: string[] = []
  for (const prop of hv.properties) {
    if (!isDataProperty(prop)) return null
    const comments = itemComments(editor, objectList(editor, hv), prop)
    if (prop.value.type === 'ArrayExpression') {
      const elems = collectArrayElements(editor, prop.value)
      if (!elems) return null
      if (elems.length > 0) elems[0] = comments + elems[0]
      acc.push(...elems)
    } else if (isHandlerLikeExpression(prop.value)) {
      acc.push(comments + detachedTextOf(prop.value))
    } else {
      return null
    }
  }
  return acc
}

function collectArrayElements(
  editor: SourceEditor,
  arr: ESTree.ArrayExpression
): string[] | null {
  const list = arrayList(editor, arr)
  const acc: string[] = []
  for (const el of arr.elements) {
    if (el === null) return null
    if (el.type !== 'SpreadElement' && !isHandlerLikeExpression(el)) return null
    acc.push(itemComments(editor, list, el) + detachedTextOf(el))
  }
  return acc
}

/** Rejects primitive literals, which cannot be request handlers. */
function isHandlerLikeExpression(node: ESTree.Node): boolean {
  if (node.type !== 'Literal') return true
  const kind = typeof node.value
  return kind !== 'string' && kind !== 'number' && kind !== 'boolean'
}

/**
 * A top-level assignment to a field of a story.
 *
 * @example
 * Foo.parameters = { msw: [...] }
 * Foo['beforeEach'] = () => {}
 */
function asStoryAssignment(stmt: ESTree.Node): StoryAssignment | null {
  if (stmt.type !== 'ExpressionStatement') return null
  const expr = stmt.expression
  if (expr.type !== 'AssignmentExpression' || expr.operator !== '=') return null
  const left = expr.left
  if (left.type !== 'MemberExpression' || left.object.type !== 'Identifier')
    return null
  const field = left.computed
    ? left.property.type === 'Literal' && left.property.value
    : left.property.type === 'Identifier' && left.property.name
  if (typeof field !== 'string') return null
  return { stmt, storyName: left.object.name, field, value: expr.right }
}

/**
 * A story assignment that can carry `parameters.msw`.
 *
 * @example
 * Foo.parameters = { msw: [...] }
 * Foo.story = { parameters: { msw: [...] } } // v1
 */
function asCsf2Annotation({
  stmt,
  storyName,
  field,
  value
}: StoryAssignment): Csf2Annotation | null {
  if (field !== 'parameters' && field !== 'story') return null
  if (value.type !== 'ObjectExpression') return null
  return { stmt, storyName, form: field, container: value }
}
