/** Convert a rendered DOM table (or a multi-cell selection inside it) into a GFM Markdown table. */

function escapeCellText(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>').replace(/\s+/g, ' ').trim()
}

function inlineNodeToMarkdown(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return node.textContent ?? ''
  }
  if (node.nodeType !== Node.ELEMENT_NODE) {
    return ''
  }
  const el = node as HTMLElement
  const tag = el.tagName.toLowerCase()
  if (tag === 'br') return '<br>'
  if (tag === 'code' && el.parentElement?.tagName.toLowerCase() !== 'pre') {
    const raw = el.textContent ?? ''
    const ticks = raw.includes('`') ? '``' : '`'
    return `${ticks}${raw}${ticks}`
  }
  const inner = Array.from(el.childNodes).map(inlineNodeToMarkdown).join('')
  if (tag === 'strong' || tag === 'b') {
    return inner.trim() ? `**${inner}**` : inner
  }
  if (tag === 'em' || tag === 'i') {
    return inner.trim() ? `*${inner}*` : inner
  }
  if (tag === 'del' || tag === 's') {
    return inner.trim() ? `~~${inner}~~` : inner
  }
  if (tag === 'a') {
    const href = el.getAttribute('href')
    return href && inner.trim() ? `[${inner}](${href})` : inner
  }
  return inner
}

function cellToMarkdown(cell: HTMLTableCellElement): string {
  const raw = Array.from(cell.childNodes).map(inlineNodeToMarkdown).join('')
  return escapeCellText(raw)
}

function cellAlignDelimiter(cell: HTMLTableCellElement): string {
  const align = (cell.getAttribute('align') || cell.style.textAlign || '').trim().toLowerCase()
  if (align === 'center') return ':---:'
  if (align === 'right' || align === 'end') return '---:'
  if (align === 'left' || align === 'start') return ':---'
  return '---'
}

function formatRow(cells: readonly string[], columnCount: number): string {
  const padded = cells.slice(0, columnCount)
  while (padded.length < columnCount) {
    padded.push('')
  }
  return `| ${padded.join(' | ')} |`
}

export function tableRowsToMarkdown(
  headerRows: readonly HTMLTableRowElement[],
  bodyRows: readonly HTMLTableRowElement[]
): string {
  const allHeaderCells = headerRows.map((row) => Array.from(row.cells))
  const allBodyCells = bodyRows.map((row) => Array.from(row.cells))
  const firstRow = allHeaderCells[0] ?? allBodyCells[0]
  if (!firstRow || firstRow.length === 0) return ''

  const effectiveHeader = allHeaderCells.length > 0 ? allHeaderCells[0]! : allBodyCells[0]!
  const remainingBody = allHeaderCells.length > 0 ? allBodyCells : allBodyCells.slice(1)
  const colCount = Math.max(
    effectiveHeader.length,
    ...remainingBody.map((cells) => cells.length)
  )
  const delimiters = Array.from({ length: colCount }, (_, i) => {
    const cell = effectiveHeader[i]
    return cell ? cellAlignDelimiter(cell) : '---'
  })

  const lines = [
    formatRow(effectiveHeader.map(cellToMarkdown), colCount),
    formatRow(delimiters, colCount),
    ...remainingBody.map((cells) => formatRow(cells.map(cellToMarkdown), colCount))
  ]
  return lines.join('\n')
}

export function htmlTableToMarkdown(table: HTMLTableElement): string {
  const theadRows = Array.from(table.querySelectorAll<HTMLTableRowElement>('thead > tr'))
  const tbodyRows = Array.from(table.querySelectorAll<HTMLTableRowElement>('tbody > tr'))
  const tfootRows = Array.from(table.querySelectorAll<HTMLTableRowElement>('tfoot > tr'))
  if (theadRows.length === 0 && tbodyRows.length === 0) {
    const directRows = Array.from(table.querySelectorAll<HTMLTableRowElement>('tr'))
    return tableRowsToMarkdown(directRows.slice(0, 1), directRows.slice(1))
  }
  return tableRowsToMarkdown(theadRows, [...tbodyRows, ...tfootRows])
}

/**
 * If the user's current selection spans multiple cells/rows within `table`,
 * return a GFM Markdown string for that table (or null for single-cell/inline selections).
 */
export function selectedTableToMarkdown(
  table: HTMLTableElement,
  selection: Selection | null
): string | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null
  const range = selection.getRangeAt(0)
  if (!range.intersectsNode(table)) return null

  const allRows = Array.from(table.querySelectorAll<HTMLTableRowElement>('tr'))
  const touchedCells = Array.from(table.querySelectorAll('th, td')).filter((cell) =>
    range.intersectsNode(cell)
  )
  // Leave normal inline text copy untouched when selecting inside a single cell.
  if (touchedCells.length < 2) return null

  const selectedRows = allRows.filter((row) => range.intersectsNode(row))
  if (selectedRows.length === allRows.length) {
    return htmlTableToMarkdown(table)
  }
  const theadSet = new Set(Array.from(table.querySelectorAll<HTMLTableRowElement>('thead > tr')))
  const headerRows = selectedRows.filter((row) => theadSet.has(row))
  const bodyRows = selectedRows.filter((row) => !theadSet.has(row))
  return tableRowsToMarkdown(headerRows, bodyRows)
}
