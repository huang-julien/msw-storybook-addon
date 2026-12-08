/** Source helpers shared by the migrate transforms. */

import {
  type ESTree,
  type SourceEditor,
  detachedTextOf,
  itemText,
  reindent,
  removeStatement,
  staticKey
} from 'storybook/internal/csf-tools'

/** A comma-separated source list, as `objectList` / `arrayList` return it. */
export type SourceList = Parameters<typeof itemText>[1]

/** The package name the transforms import from and register. */
export const ADDON_PACKAGE = 'msw-storybook-addon'

/** Line width past which a generated call puts each argument on its line. */
const MAX_LINE_WIDTH = 80

/** The first non-method `name: value` property of an object literal. */
export function findObjectProperty(
  obj: ESTree.ObjectExpression,
  name: string
): ESTree.ObjectProperty | undefined {
  for (const prop of obj.properties) {
    if (isDataProperty(prop) && staticKey(prop) === name) return prop
  }
  return undefined
}

/** A plain `key: value` property, not a method, getter, setter or spread. */
export function isDataProperty(
  prop: ESTree.ObjectExpression['properties'][number]
): prop is ESTree.ObjectProperty {
  return prop.type === 'Property' && prop.kind === 'init' && !prop.method
}

/**
 * The comments leading and trailing a list item, as `itemText` places them
 * above it, so they can travel with the item's text.
 *
 * @example
 * // `[ // a\n x, // b\n ]` gives for `x`:
 * '// a\n// b\n'
 */
export function itemComments(
  editor: SourceEditor,
  list: SourceList,
  item: ESTree.Node
): string {
  const text = itemText(editor, list, item)
  const own = detachedTextOf(item)
  return text.endsWith(own) ? text.slice(0, text.length - own.length) : ''
}

/**
 * `callee(...args)` for a call whose line starts at `indent`: on one line
 * when it fits, else one argument per line, one `step` deeper.
 */
export function printCall(
  callee: string,
  args: string[],
  indent: string,
  step: string
): string {
  const oneLine = `${callee}(${args.join(', ')})`
  const fits =
    !oneLine.includes('\n') && indent.length + oneLine.length <= MAX_LINE_WIDTH
  const compact = args.length <= 1 || fits
  if (compact && !args.some(startsWithComment)) {
    return reindent(oneLine, '', indent)
  }
  const argIndent = indent + step
  const lines = args.map((a) => argIndent + reindent(a, '', argIndent))
  return `${callee}(\n${lines.join(',\n')}\n${indent})`
}

/**
 * End of a statement's own text. A leading-`;` ASI guard of the next line is
 * parsed as this statement's terminator, so it is left out.
 *
 * @example
 * initialize()
 * ;[a].forEach(f) // `;` guards `[a]`, it does not end `initialize()`
 */
export function statementEnd(
  editor: SourceEditor,
  stmt: ESTree.ExpressionStatement
): number {
  const { code } = editor
  const semicolon = stmt.end - 1
  if (code[semicolon] !== ';') return stmt.end
  return code.slice(stmt.expression.end, semicolon).includes('\n')
    ? stmt.expression.end
    : stmt.end
}

/** `removeStatement` that keeps an ASI guard the statement absorbed. */
export function removeOwnStatement(
  editor: SourceEditor,
  stmt: ESTree.ExpressionStatement
): void {
  const end = statementEnd(editor, stmt)
  removeStatement(editor, end === stmt.end ? stmt : { start: stmt.start, end })
}

function startsWithComment(text: string): boolean {
  return text.startsWith('//') || text.startsWith('/*')
}
