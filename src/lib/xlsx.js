/**
 * A small XLSX (Office Open XML SpreadsheetML) workbook writer.
 *
 * ---------------------------------------------------------------------------
 * Why this exists instead of a library.
 * ---------------------------------------------------------------------------
 * UniDash keeps third-party code to what it cannot do without, and a report
 * export is not that: the popular spreadsheet libraries are large, carry their
 * own dependency trees, and do a hundred things a report never asks for
 * (reading files, charts, pivot tables). What a report needs is narrow -
 * cells, a few styles, merged titles, frozen headers, filters, conditional
 * formatting and links - and that fits in one module anyone can read.
 *
 * The module is pure: no DOM, no network, no timers, nothing at import time.
 * `buildWorkbook` takes plain data and returns the bytes, so the same code
 * runs in the browser (behind a dynamic import) and under node:test.
 *
 * ---------------------------------------------------------------------------
 * What Excel is strict about, and so what this file is careful with.
 * ---------------------------------------------------------------------------
 * Excel does not reject a malformed file; it offers to "repair" it, which to
 * the person opening a report reads as "this export is broken". The things
 * that trigger a repair and are handled here:
 *
 *   - child ORDER inside <worksheet> and <styleSheet> is fixed by the schema
 *     and Excel enforces it, so every part is written in schema order;
 *   - the two mandatory fills (none, gray125) must sit at indexes 0 and 1;
 *   - characters that XML 1.0 forbids (most C0 controls) cannot appear even
 *     escaped, so they are stripped rather than escaped;
 *   - sheet names have their own rules (31 characters, no []:*?/\, unique
 *     regardless of case);
 *   - an empty <cols> or <mergeCells> element is invalid, so those are left
 *     out entirely when there is nothing to put in them.
 *
 * The container is a plain ZIP with every entry STORED (not compressed).
 * DEFLATE in the browser means CompressionStream, which is asynchronous and
 * would make every caller async for a report of a few hundred kilobytes;
 * storing keeps the writer synchronous and the files open just the same.
 */

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const NS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const NS_PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships'
const REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'

/** Excel's own limits, past which it truncates or repairs. */
const MAX_CELL_CHARS = 32767
const MAX_SHEET_NAME = 31
const MAX_LINK_CHARS = 2079

/** What a bare Date gets when its style does not say otherwise. */
const DEFAULT_DATE_FORMAT = 'yyyy-mm-dd hh:mm:ss'

/**
 * Format codes Excel knows by number. Using the built-in id for these is not
 * only shorter: a custom <numFmt> with the same code as a built-in is legal
 * but shows up twice in Excel's format list, which looks like a mistake.
 */
const BUILTIN_NUMFMTS = {
  General: 0,
  '0': 1,
  '0.00': 2,
  '#,##0': 3,
  '#,##0.00': 4,
  '0%': 9,
  '0.00%': 10,
  '@': 49,
}

// ---------------------------------------------------------------------------
// Cell references
// ---------------------------------------------------------------------------

/** Column letters from a zero-based index: 0 -> A, 25 -> Z, 26 -> AA. */
export function colName(index0) {
  // Bijective base 26 - there is no zero digit, which is why the loop
  // subtracts one before every division rather than using plain base 26.
  let n = Math.floor(index0) + 1
  let name = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    name = String.fromCharCode(65 + rem) + name
    n = Math.floor((n - 1) / 26)
  }
  return name
}

/** An A1 reference from zero-based row and column: (0, 0) -> A1. */
export function ref(row0, col0) {
  return `${colName(col0)}${Math.floor(row0) + 1}`
}

/** 'A4:F30' -> '$A$4:$F$30', for defined names, which want absolute refs. */
function absoluteRange(range) {
  return String(range)
    .split(':')
    .map((part) => part.replace(/^\$?([A-Za-z]+)\$?(\d+)$/, (_, c, r) => `$${c.toUpperCase()}$${r}`))
    .join(':')
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

/**
 * Characters XML 1.0 does not allow at all - not even as &#x1; - plus lone
 * surrogate halves, which have no UTF-8 encoding. Tab, LF and CR are legal.
 */
const ILLEGAL_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g // eslint-disable-line no-control-regex

function cleanText(value) {
  return String(value).replace(ILLEGAL_XML, '')
}

function escapeXml(value) {
  return cleanText(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * Text for a cell. Beyond escaping, two Excel-specific things:
 *
 * Excel reads `_xHHHH_` in cell text as an escaped character - a literal
 * "_x0041_" in a hostname or a path would come back as "A". Escaping the
 * underscore itself (`_x005F_`) is how Excel's own writer keeps it literal.
 *
 * And a cell holds at most 32767 characters; past that Excel repairs the
 * file, so the text is cut, taking care not to split a surrogate pair.
 */
function cellText(value) {
  let text = cleanText(value).replace(/_x([0-9A-Fa-f]{4})_/g, '_x005F_x$1_')
  if (text.length > MAX_CELL_CHARS) {
    let end = MAX_CELL_CHARS
    const code = text.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end -= 1
    text = text.slice(0, end)
  }
  return text
}

/** A <t> element, marked to keep its whitespace when there is any to lose. */
function textElement(text) {
  const preserve = /^\s|\s$|\n|\t|\s{2}/.test(text) ? ' xml:space="preserve"' : ''
  return `<t${preserve}>${escapeXml(text)}</t>`
}

/** 'rrggbb' or '#RRGGBB' -> 'FFRRGGBB' (opaque ARGB); null when not a colour. */
function argb(hex) {
  if (typeof hex !== 'string') return null
  const h = hex.replace(/^#/, '').toUpperCase()
  if (/^[0-9A-F]{6}$/.test(h)) return `FF${h}`
  if (/^[0-9A-F]{8}$/.test(h)) return h
  return null
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

/**
 * A Date as an Excel serial: days since 1899-12-30, time as the fraction.
 *
 * The epoch is the 30th, not the 31st, because Excel keeps Lotus 1-2-3's bug
 * of treating 1900 as a leap year; counting from the 30th absorbs the phantom
 * 29 February for every date after 1900-03-01, which is all a monitoring
 * report will ever hold. 25569 is the serial of 1970-01-01.
 *
 * The serial is taken in UTC, because the rest of UniDash's exports state
 * times in UTC; a spreadsheet cell has no time zone to carry the difference.
 */
function dateSerial(date) {
  return date.getTime() / 86400000 + 25569
}

/** Numbers as XML text; never NaN or Infinity, which Excel cannot read. */
function numberText(n) {
  return Object.is(n, -0) ? '0' : String(n)
}

function safeLink(url) {
  if (typeof url !== 'string' || url.length > MAX_LINK_CHARS) return null
  if (!/^https?:\/\//i.test(url)) return null
  try {
    // Parsing rejects things that merely start with the scheme ("http://"
    // alone, spaces in the host) that Excel would store and then fail on.
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? url : null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------

/**
 * Collects the distinct fonts, fills, borders, number formats and cell
 * formats a workbook uses, so that a thousand bold header cells share one
 * <xf> instead of writing a thousand. Each table is keyed by the XML it will
 * produce, which makes "the same" mean exactly "renders the same".
 */
class StyleTable {
  constructor() {
    this.fonts = ['<font><sz val="11"/><name val="Calibri"/><family val="2"/></font>']
    // Both are required at exactly these positions; Excel repairs a file
    // whose first two fills are anything else.
    this.fills = [
      '<fill><patternFill patternType="none"/></fill>',
      '<fill><patternFill patternType="gray125"/></fill>',
    ]
    this.borders = ['<border><left/><right/><top/><bottom/><diagonal/></border>']
    this.numFmts = [] // { id, code }
    this.xfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>']
    this.index = new Map() // table name + xml -> index
    this.styleCache = new Map() // JSON of a style object -> xf index
  }

  intern(table, xml) {
    const key = `${table}\u0000${xml}`
    let at = this.index.get(key)
    if (at === undefined) {
      const list = this[table]
      at = list.indexOf(xml)
      if (at < 0) {
        list.push(xml)
        at = list.length - 1
      }
      this.index.set(key, at)
    }
    return at
  }

  fontId(style) {
    const { bold, italic, underline, size, color, font } = style
    const rgb = argb(color)
    if (!bold && !italic && !underline && size == null && !rgb && !font) return 0
    const sz = Number.isFinite(Number(size)) && Number(size) > 0 ? Number(size) : 11
    const xml =
      '<font>' +
      (bold ? '<b/>' : '') +
      (italic ? '<i/>' : '') +
      (underline ? `<u${underline === 'double' ? ' val="double"' : ''}/>` : '') +
      `<sz val="${sz}"/>` +
      (rgb ? `<color rgb="${rgb}"/>` : '') +
      `<name val="${escapeXml(font || 'Calibri')}"/>` +
      '<family val="2"/>' +
      '</font>'
    return this.intern('fonts', xml)
  }

  fillId(style) {
    const rgb = argb(style.fill)
    if (!rgb) return 0
    return this.intern(
      'fills',
      `<fill><patternFill patternType="solid"><fgColor rgb="${rgb}"/><bgColor indexed="64"/></patternFill></fill>`
    )
  }

  borderId(style) {
    const sides = borderSides(style.border)
    if (!sides) return 0
    const color = sides.color ? `<color rgb="${sides.color}"/>` : ''
    // Schema order is left, right, top, bottom, diagonal.
    const side = (name) =>
      !sides[name]
        ? `<${name}/>`
        : color
          ? `<${name} style="${sides[name]}">${color}</${name}>`
          : `<${name} style="${sides[name]}"/>`
    const xml = `<border>${side('left')}${side('right')}${side('top')}${side('bottom')}<diagonal/></border>`
    return xml === this.borders[0] ? 0 : this.intern('borders', xml)
  }

  numFmtId(code) {
    if (code == null || code === '') return 0
    const text = cleanText(code)
    if (Object.hasOwn(BUILTIN_NUMFMTS, text)) return BUILTIN_NUMFMTS[text]
    const known = this.numFmts.find((f) => f.code === text)
    if (known) return known.id
    // 164 is the first id Excel leaves free for workbook-defined formats.
    const id = 164 + this.numFmts.length
    this.numFmts.push({ id, code: text })
    return id
  }

  /** The cellXfs index for a style object; 0 for none. */
  xfId(style) {
    if (!style) return 0
    const cacheKey = JSON.stringify(style)
    const cached = this.styleCache.get(cacheKey)
    if (cached !== undefined) return cached

    const fontId = this.fontId(style)
    const fillId = this.fillId(style)
    const borderId = this.borderId(style)
    const numFmtId = this.numFmtId(style.numFmt)
    const alignment = alignmentXml(style)

    let xml = `<xf numFmtId="${numFmtId}" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}" xfId="0"`
    if (numFmtId) xml += ' applyNumberFormat="1"'
    if (fontId) xml += ' applyFont="1"'
    if (fillId) xml += ' applyFill="1"'
    if (borderId) xml += ' applyBorder="1"'
    if (alignment) xml += ` applyAlignment="1">${alignment}</xf>`
    else xml += '/>'

    const at = this.intern('xfs', xml)
    this.styleCache.set(cacheKey, at)
    return at
  }

  xml() {
    const list = (name, items) => `<${name} count="${items.length}">${items.join('')}</${name}>`
    const numFmts = this.numFmts.length
      ? list(
          'numFmts',
          this.numFmts.map((f) => `<numFmt numFmtId="${f.id}" formatCode="${escapeXml(f.code)}"/>`)
        )
      : ''
    return (
      XML_HEAD +
      `<styleSheet xmlns="${NS_MAIN}">` +
      numFmts +
      list('fonts', this.fonts) +
      list('fills', this.fills) +
      list('borders', this.borders) +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      list('cellXfs', this.xfs) +
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
      '<dxfs count="0"/>' +
      '<tableStyles count="0" defaultTableStyle="TableStyleMedium2" defaultPivotStyle="PivotStyleLight16"/>' +
      '</styleSheet>'
    )
  }
}

const BORDER_STYLES = new Set(['thin', 'medium', 'thick', 'dashed', 'dotted', 'double', 'hair'])

/** The border shorthands, expanded to per-side styles. */
function borderSides(border) {
  if (!border) return null
  if (border === 'thin') return { left: 'thin', right: 'thin', top: 'thin', bottom: 'thin' }
  if (border === 'medium') return { left: 'medium', right: 'medium', top: 'medium', bottom: 'medium' }
  if (border === 'bottom') return { bottom: 'thin' }
  if (border === 'top') return { top: 'thin' }
  if (border === 'medium-bottom') return { bottom: 'medium' }
  if (typeof border !== 'object') return null
  const sides = {}
  for (const name of ['left', 'right', 'top', 'bottom']) {
    const value = border[name] === true ? 'thin' : border[name]
    if (BORDER_STYLES.has(value)) sides[name] = value
  }
  const color = argb(border.color)
  if (color) sides.color = color
  return sides
}

const HORIZONTAL = new Set(['left', 'center', 'right', 'general', 'fill', 'justify', 'distributed'])
const VERTICAL = { top: 'top', center: 'center', middle: 'center', bottom: 'bottom' }

function alignmentXml(style) {
  const attrs = []
  let horizontal = HORIZONTAL.has(style.align) ? style.align : null
  const indent = Number(style.indent)
  // Excel ignores an indent unless the text is aligned to a side, so an
  // indent on its own means "left, indented".
  if (indent > 0 && !horizontal) horizontal = 'left'
  if (horizontal) attrs.push(`horizontal="${horizontal}"`)
  if (VERTICAL[style.valign]) attrs.push(`vertical="${VERTICAL[style.valign]}"`)
  if (style.wrap) attrs.push('wrapText="1"')
  if (indent > 0) attrs.push(`indent="${Math.round(indent)}"`)
  return attrs.length ? `<alignment ${attrs.join(' ')}/>` : ''
}

// ---------------------------------------------------------------------------
// Shared strings
// ---------------------------------------------------------------------------

class SharedStrings {
  constructor() {
    this.list = []
    this.index = new Map()
    this.count = 0
  }

  add(text) {
    this.count += 1
    let at = this.index.get(text)
    if (at === undefined) {
      at = this.list.length
      this.list.push(text)
      this.index.set(text, at)
    }
    return at
  }

  xml() {
    return (
      XML_HEAD +
      `<sst xmlns="${NS_MAIN}" count="${this.count}" uniqueCount="${this.list.length}">` +
      this.list.map((t) => `<si>${textElement(t)}</si>`).join('') +
      '</sst>'
    )
  }
}

// ---------------------------------------------------------------------------
// Sheet names
// ---------------------------------------------------------------------------

/**
 * Names Excel will accept, unique across the workbook.
 *
 * Uniqueness is case-insensitive in Excel - "Alerts" and "ALERTS" collide -
 * and "History" is reserved (it is the change-tracking sheet), so both are
 * handled by suffixing " (2)", " (3)" and cutting the base to keep the whole
 * within 31 characters.
 */
function sheetNames(sheets) {
  const taken = new Set(['history'])
  return sheets.map((sheet, i) => {
    let base = cleanText(sheet?.name ?? '')
      .replace(/[[\]:*?/\\]/g, '')
      .replace(/[\r\n\t]/g, ' ')
      .trim()
      // A leading or trailing apostrophe clashes with the quoting of sheet
      // names in formulas, and Excel refuses it.
      .replace(/^'+|'+$/g, '')
      .trim()
    if (!base) base = `Sheet${i + 1}`
    base = base.slice(0, MAX_SHEET_NAME).trim()
    let name = base
    for (let n = 2; taken.has(name.toLowerCase()); n += 1) {
      const suffix = ` (${n})`
      name = base.slice(0, MAX_SHEET_NAME - suffix.length).trimEnd() + suffix
    }
    taken.add(name.toLowerCase())
    return name
  })
}

/** A sheet name as it appears in a formula or defined name. */
function quotedSheet(name) {
  return `'${name.replace(/'/g, "''")}'`
}

// ---------------------------------------------------------------------------
// Worksheets
// ---------------------------------------------------------------------------

function isCellObject(cell) {
  return cell !== null && typeof cell === 'object' && !(cell instanceof Date)
}

/**
 * One <c> element, or '' for a cell that has nothing to write.
 *
 * `rowStyle` applies only to cells without a style of their own; a cell
 * object's style replaces it rather than merging, so a highlighted cell in a
 * styled row says exactly what it looks like.
 */
function cellXml(cell, address, rowStyle, ctx) {
  const object = isCellObject(cell)
  let value = object ? cell.v : cell
  let style = object && cell.style ? cell.style : rowStyle
  const formula = object && typeof cell.formula === 'string' && cell.formula ? cell.formula : null

  if (object && cell.link) {
    const url = safeLink(cell.link)
    if (url) {
      ctx.links.push({ address, url })
      // Links look like links unless the caller said otherwise.
      if (!cell.style) style = { ...(rowStyle || {}), color: '0563C1', underline: true }
    }
  }

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) value = null
    else {
      if (!style?.numFmt) style = { ...(style || {}), numFmt: DEFAULT_DATE_FORMAT }
      value = dateSerial(value)
    }
  }

  const s = ctx.styles.xfId(style)
  const sAttr = s ? ` s="${s}"` : ''
  const f = formula ? `<f>${escapeXml(formula.replace(/^=/, ''))}</f>` : ''

  if (typeof value === 'number' && Number.isFinite(value)) {
    return `<c r="${address}"${sAttr}>${f}<v>${numberText(value)}</v></c>`
  }
  if (typeof value === 'boolean') {
    return `<c r="${address}"${sAttr} t="b">${f}<v>${value ? 1 : 0}</v></c>`
  }
  if (typeof value === 'string' || (value != null && typeof value !== 'number')) {
    const text = cellText(value)
    // A formula's cached text result is written inline (t="str"); only plain
    // text goes to the shared table. A string starting with "=" is never a
    // formula here - it is text, which is the safe reading of report data.
    if (formula) return `<c r="${address}"${sAttr} t="str">${f}<v>${escapeXml(text)}</v></c>`
    return `<c r="${address}"${sAttr} t="s"><v>${ctx.strings.add(text)}</v></c>`
  }
  if (formula) return `<c r="${address}"${sAttr}>${f}</c>`
  // Empty but styled - a header fill running across a blank column - still
  // needs a cell to carry the style.
  return s ? `<c r="${address}"${sAttr}/>` : ''
}

/**
 * A column width as Excel stores it.
 *
 * The number in <col width> is not the number Excel shows: it includes five
 * pixels of cell padding, measured in the default font's digit width (7px for
 * Calibri 11). Excel's own writer adds that padding, so a column the caller
 * asks to be 26 characters wide shows as 26 in Excel rather than 25.22. (The
 * padding is fixed in pixels, so on a scaled display Excel reports a width a
 * fraction off either way; this is the closest a file can get.)
 */
function excelWidth(chars) {
  const stored = Math.floor(((Math.min(chars, 255) * 7 + 5) / 7) * 256) / 256
  return Math.min(stored, 255)
}

function normaliseRow(row) {
  if (Array.isArray(row)) return { cells: row }
  if (row && typeof row === 'object') {
    return { cells: Array.isArray(row.cells) ? row.cells : [], height: row.height, style: row.style }
  }
  return { cells: [] }
}

function paneXml(freeze) {
  const rows = Math.max(0, Math.floor(Number(freeze?.rows) || 0))
  const cols = Math.max(0, Math.floor(Number(freeze?.cols) || 0))
  if (!rows && !cols) return ''
  const topLeft = ref(rows, cols)
  const pane = rows && cols ? 'bottomRight' : rows ? 'bottomLeft' : 'topRight'
  return (
    '<pane' +
    (cols ? ` xSplit="${cols}"` : '') +
    (rows ? ` ySplit="${rows}"` : '') +
    ` topLeftCell="${topLeft}" activePane="${pane}" state="frozen"/>` +
    `<selection pane="${pane}" activeCell="${topLeft}" sqref="${topLeft}"/>`
  )
}

const RANGE = /^\$?[A-Z]{1,3}\$?\d+(:\$?[A-Z]{1,3}\$?\d+)?$/

function validRange(range) {
  return typeof range === 'string' && RANGE.test(range.toUpperCase())
}

function conditionalXml(sheet) {
  let priority = 0
  const blocks = []
  for (const bar of sheet.dataBars || []) {
    if (!validRange(bar?.range)) continue
    const color = argb(bar.color) || 'FF638EC6'
    const cfvo = (value, fallback) =>
      Number.isFinite(value) ? `<cfvo type="num" val="${numberText(value)}"/>` : `<cfvo type="${fallback}"/>`
    priority += 1
    blocks.push(
      `<conditionalFormatting sqref="${bar.range.toUpperCase()}">` +
        `<cfRule type="dataBar" priority="${priority}"><dataBar>` +
        cfvo(bar.min, 'min') +
        cfvo(bar.max, 'max') +
        `<color rgb="${color}"/>` +
        '</dataBar></cfRule></conditionalFormatting>'
    )
  }
  for (const scale of sheet.colorScales || []) {
    if (!validRange(scale?.range)) continue
    const low = argb(scale.low) || 'FF63BE7B'
    const high = argb(scale.high) || 'FFF8696B'
    const mid = argb(scale.mid)
    priority += 1
    blocks.push(
      `<conditionalFormatting sqref="${scale.range.toUpperCase()}">` +
        `<cfRule type="colorScale" priority="${priority}"><colorScale>` +
        '<cfvo type="min"/>' +
        (mid ? '<cfvo type="percentile" val="50"/>' : '') +
        '<cfvo type="max"/>' +
        `<color rgb="${low}"/>` +
        (mid ? `<color rgb="${mid}"/>` : '') +
        `<color rgb="${high}"/>` +
        '</colorScale></cfRule></conditionalFormatting>'
    )
  }
  return blocks.join('')
}

/**
 * One worksheet's XML and its relationships. Children are emitted in the
 * order CT_Worksheet defines; Excel treats any other order as corruption.
 */
function worksheetXml(sheet, index, ctx) {
  const rows = (sheet.rows || []).map(normaliseRow)
  const local = { ...ctx, links: [] }

  let maxRow = -1
  let maxCol = -1
  const rowXml = []
  rows.forEach((row, r) => {
    const cells = []
    for (let c = 0; c < row.cells.length; c += 1) {
      const xml = cellXml(row.cells[c], ref(r, c), row.style, local)
      if (xml) {
        cells.push(xml)
        if (c > maxCol) maxCol = c
      }
    }
    const height = Number(row.height)
    const ht = height > 0 ? ` ht="${height}" customHeight="1"` : ''
    if (cells.length || ht) {
      rowXml.push(`<row r="${r + 1}"${ht}>${cells.join('')}</row>`)
      maxRow = r
    }
  })

  const tab = argb(sheet.tabColor)
  const fit = Boolean(sheet.landscape)
  const sheetPr =
    tab || fit
      ? '<sheetPr>' +
        (tab ? `<tabColor rgb="${tab}"/>` : '') +
        (fit ? '<pageSetUpPr fitToPage="1"/>' : '') +
        '</sheetPr>'
      : ''

  const dimension = maxRow >= 0 && maxCol >= 0 ? `A1:${ref(maxRow, maxCol)}` : 'A1'

  const cols = (sheet.columns || [])
    .map((col, i) => {
      const width = Number(col?.width)
      return width > 0
        ? `<col min="${i + 1}" max="${i + 1}" width="${excelWidth(width)}" customWidth="1"/>`
        : ''
    })
    .join('')

  const merges = (sheet.merges || []).filter((m) => validRange(m) && m.includes(':'))
  const autoFilter = validRange(sheet.autoFilter) ? sheet.autoFilter.toUpperCase() : null

  let rels = ''
  let hyperlinks = ''
  if (local.links.length) {
    rels =
      XML_HEAD +
      `<Relationships xmlns="${NS_PKG_REL}">` +
      local.links
        .map(
          (l, i) =>
            `<Relationship Id="rId${i + 1}" Type="${REL_TYPE}/hyperlink" Target="${escapeXml(l.url)}" TargetMode="External"/>`
        )
        .join('') +
      '</Relationships>'
    hyperlinks =
      '<hyperlinks>' +
      local.links.map((l, i) => `<hyperlink ref="${l.address}" r:id="rId${i + 1}"/>`).join('') +
      '</hyperlinks>'
  }

  const xml =
    XML_HEAD +
    `<worksheet xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">` +
    sheetPr +
    `<dimension ref="${dimension}"/>` +
    `<sheetViews><sheetView${index === 0 ? ' tabSelected="1"' : ''} workbookViewId="0">` +
    paneXml(sheet.freeze) +
    '</sheetView></sheetViews>' +
    '<sheetFormatPr defaultRowHeight="15"/>' +
    (cols ? `<cols>${cols}</cols>` : '') +
    (rowXml.length ? `<sheetData>${rowXml.join('')}</sheetData>` : '<sheetData/>') +
    (autoFilter ? `<autoFilter ref="${autoFilter}"/>` : '') +
    (merges.length
      ? `<mergeCells count="${merges.length}">${merges.map((m) => `<mergeCell ref="${m.toUpperCase()}"/>`).join('')}</mergeCells>`
      : '') +
    conditionalXml(sheet) +
    hyperlinks +
    '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>' +
    (fit ? '<pageSetup orientation="landscape" fitToWidth="1" fitToHeight="0"/>' : '') +
    '</worksheet>'

  return { xml, rels, autoFilter }
}

// ---------------------------------------------------------------------------
// Package parts
// ---------------------------------------------------------------------------

/** W3CDTF without milliseconds, which is what Office writes and reads. */
function w3cdtf(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date()
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function contentTypesXml(sheetCount) {
  const sheets = Array.from(
    { length: sheetCount },
    (_, i) =>
      `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
  ).join('')
  return (
    XML_HEAD +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    sheets +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>' +
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
    '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>' +
    '</Types>'
  )
}

function rootRelsXml() {
  return (
    XML_HEAD +
    `<Relationships xmlns="${NS_PKG_REL}">` +
    `<Relationship Id="rId1" Type="${REL_TYPE}/officeDocument" Target="xl/workbook.xml"/>` +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
    `<Relationship Id="rId3" Type="${REL_TYPE}/extended-properties" Target="docProps/app.xml"/>` +
    '</Relationships>'
  )
}

function coreXml({ title, creator, created }) {
  const when = w3cdtf(created)
  return (
    XML_HEAD +
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ' +
    'xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
    (title ? `<dc:title>${escapeXml(title)}</dc:title>` : '') +
    (creator ? `<dc:creator>${escapeXml(creator)}</dc:creator>` : '') +
    (creator ? `<cp:lastModifiedBy>${escapeXml(creator)}</cp:lastModifiedBy>` : '') +
    `<dcterms:created xsi:type="dcterms:W3CDTF">${when}</dcterms:created>` +
    `<dcterms:modified xsi:type="dcterms:W3CDTF">${when}</dcterms:modified>` +
    '</cp:coreProperties>'
  )
}

function appXml(names) {
  return (
    XML_HEAD +
    '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" ' +
    'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">' +
    '<Application>UniDash</Application>' +
    '<DocSecurity>0</DocSecurity>' +
    '<ScaleCrop>false</ScaleCrop>' +
    '<HeadingPairs><vt:vector size="2" baseType="variant">' +
    '<vt:variant><vt:lpstr>Worksheets</vt:lpstr></vt:variant>' +
    `<vt:variant><vt:i4>${names.length}</vt:i4></vt:variant>` +
    '</vt:vector></HeadingPairs>' +
    `<TitlesOfParts><vt:vector size="${names.length}" baseType="lpstr">` +
    names.map((n) => `<vt:lpstr>${escapeXml(n)}</vt:lpstr>`).join('') +
    '</vt:vector></TitlesOfParts>' +
    '<LinksUpToDate>false</LinksUpToDate>' +
    '<SharedDoc>false</SharedDoc>' +
    '<HyperlinksChanged>false</HyperlinksChanged>' +
    '<AppVersion>16.0300</AppVersion>' +
    '</Properties>'
  )
}

function workbookXml(names, filters, hasFormulas) {
  const sheets = names
    .map((n, i) => `<sheet name="${escapeXml(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
    .join('')
  // Excel writes this hidden name for every filtered sheet. It opens a file
  // without one, but LibreOffice and older Excel builds only show the filter
  // buttons reliably when it is there.
  const defined = filters
    .map((range, i) =>
      range
        ? `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">${escapeXml(
            `${quotedSheet(names[i])}!${absoluteRange(range)}`
          )}</definedName>`
        : ''
    )
    .join('')
  return (
    XML_HEAD +
    `<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">` +
    '<workbookPr/>' +
    '<bookViews><workbookView activeTab="0"/></bookViews>' +
    `<sheets>${sheets}</sheets>` +
    (defined ? `<definedNames>${defined}</definedNames>` : '') +
    // Cached formula values are whatever the caller supplied; asking for a
    // full calculation on load means Excel never shows a stale one.
    `<calcPr calcId="191029"${hasFormulas ? ' fullCalcOnLoad="1"' : ''}/>` +
    '</workbook>'
  )
}

function workbookRelsXml(sheetCount) {
  const sheets = Array.from(
    { length: sheetCount },
    (_, i) =>
      `<Relationship Id="rId${i + 1}" Type="${REL_TYPE}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`
  ).join('')
  return (
    XML_HEAD +
    `<Relationships xmlns="${NS_PKG_REL}">` +
    sheets +
    `<Relationship Id="rId${sheetCount + 1}" Type="${REL_TYPE}/styles" Target="styles.xml"/>` +
    `<Relationship Id="rId${sheetCount + 2}" Type="${REL_TYPE}/sharedStrings" Target="sharedStrings.xml"/>` +
    '</Relationships>'
  )
}

// ---------------------------------------------------------------------------
// ZIP (STORE only)
// ---------------------------------------------------------------------------

let CRC_TABLE = null

/** CRC-32 (IEEE 802.3, reflected), table built on first use - not at import. */
function crc32(bytes) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256)
    for (let n = 0; n < 256; n += 1) {
      let c = n
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      CRC_TABLE[n] = c >>> 0
    }
  }
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i += 1) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

/** MS-DOS date and time words. The format cannot express years before 1980. */
function dosDateTime(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date()
  const year = Math.min(Math.max(d.getFullYear(), 1980), 2107)
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  }
}

/**
 * A ZIP archive of STORED entries: a local header and the data for each file,
 * then the central directory, then the end record. Bit 11 marks file names
 * as UTF-8; all the names here are ASCII, but saying so costs nothing.
 */
function zip(files, when) {
  const encoder = new TextEncoder()
  const { time, date } = dosDateTime(when)
  const entries = files.map(({ name, data }) => {
    const nameBytes = encoder.encode(name)
    const body = typeof data === 'string' ? encoder.encode(data) : data
    return { nameBytes, body, crc: crc32(body) }
  })

  const localSize = entries.reduce((sum, e) => sum + 30 + e.nameBytes.length + e.body.length, 0)
  const centralSize = entries.reduce((sum, e) => sum + 46 + e.nameBytes.length, 0)
  const out = new Uint8Array(localSize + centralSize + 22)
  const view = new DataView(out.buffer)
  let at = 0
  const u16 = (v) => {
    view.setUint16(at, v, true)
    at += 2
  }
  const u32 = (v) => {
    view.setUint32(at, v >>> 0, true)
    at += 4
  }
  const bytes = (b) => {
    out.set(b, at)
    at += b.length
  }

  const offsets = []
  for (const e of entries) {
    offsets.push(at)
    u32(0x04034b50)
    u16(20) // version needed: 2.0
    u16(0x0800) // UTF-8 names
    u16(0) // STORE
    u16(time)
    u16(date)
    u32(e.crc)
    u32(e.body.length)
    u32(e.body.length)
    u16(e.nameBytes.length)
    u16(0)
    bytes(e.nameBytes)
    bytes(e.body)
  }

  const centralStart = at
  entries.forEach((e, i) => {
    u32(0x02014b50)
    u16(20) // made by: 2.0, MS-DOS attributes
    u16(20)
    u16(0x0800)
    u16(0)
    u16(time)
    u16(date)
    u32(e.crc)
    u32(e.body.length)
    u32(e.body.length)
    u16(e.nameBytes.length)
    u16(0) // extra
    u16(0) // comment
    u16(0) // disk
    u16(0) // internal attributes
    u32(0) // external attributes
    u32(offsets[i])
    bytes(e.nameBytes)
  })

  u32(0x06054b50)
  u16(0)
  u16(0)
  u16(entries.length)
  u16(entries.length)
  u32(centralSize)
  u32(centralStart)
  u16(0)
  return out
}

// ---------------------------------------------------------------------------
// The workbook
// ---------------------------------------------------------------------------

function hasFormula(sheet) {
  return (sheet.rows || []).some((row) => {
    const cells = Array.isArray(row) ? row : row?.cells || []
    return cells.some((c) => isCellObject(c) && typeof c.formula === 'string' && c.formula)
  })
}

/**
 * Build an .xlsx from plain data and return its bytes.
 *
 * `sheets` is a list of { name, columns, rows, merges, freeze, autoFilter,
 * tabColor, dataBars, colorScales, landscape }; see the tests for each shape.
 * A workbook must have at least one sheet, so an empty list produces one
 * blank sheet rather than a file Excel refuses.
 */
export function buildWorkbook({ sheets, title, creator = 'UniDash', created = new Date() } = {}) {
  const list = Array.isArray(sheets) && sheets.length ? sheets : [{ name: 'Sheet1', rows: [] }]
  const names = sheetNames(list)
  const ctx = { styles: new StyleTable(), strings: new SharedStrings() }

  const built = list.map((sheet, i) => worksheetXml(sheet || {}, i, ctx))
  const files = [
    { name: '[Content_Types].xml', data: contentTypesXml(list.length) },
    { name: '_rels/.rels', data: rootRelsXml() },
    { name: 'docProps/core.xml', data: coreXml({ title, creator, created }) },
    { name: 'docProps/app.xml', data: appXml(names) },
    {
      name: 'xl/workbook.xml',
      data: workbookXml(
        names,
        built.map((b) => b.autoFilter),
        list.some((s) => s && hasFormula(s))
      ),
    },
    { name: 'xl/_rels/workbook.xml.rels', data: workbookRelsXml(list.length) },
    { name: 'xl/styles.xml', data: ctx.styles.xml() },
    { name: 'xl/sharedStrings.xml', data: ctx.strings.xml() },
  ]
  built.forEach((b, i) => {
    files.push({ name: `xl/worksheets/sheet${i + 1}.xml`, data: b.xml })
    if (b.rels) files.push({ name: `xl/worksheets/_rels/sheet${i + 1}.xml.rels`, data: b.rels })
  })
  return zip(files, created)
}
