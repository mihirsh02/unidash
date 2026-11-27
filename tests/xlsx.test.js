import assert from 'node:assert/strict'
import { test } from 'node:test'
import { crc32 } from 'node:zlib'

import { buildWorkbook, colName, ref, XLSX_MIME } from '../src/lib/xlsx.js'

// Whether Excel opens a file without offering to repair it can only be seen
// in Excel; what can be pinned here is everything that decides it - the
// container, the parts that must exist, and the XML each feature produces.

/**
 * A reader for exactly what the writer produces: STORED entries, found
 * through the central directory the way real unzippers find them, so a wrong
 * offset or size in the directory fails here rather than in Excel.
 */
function unzip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const eocd = bytes.length - 22
  assert.equal(view.getUint32(eocd, true), 0x06054b50, 'end of central directory record')
  const count = view.getUint16(eocd + 10, true)
  const cdSize = view.getUint32(eocd + 12, true)
  let at = view.getUint32(eocd + 16, true)
  assert.equal(at + cdSize, eocd, 'central directory ends where the end record starts')

  const decoder = new TextDecoder()
  const entries = new Map()
  for (let i = 0; i < count; i += 1) {
    assert.equal(view.getUint32(at, true), 0x02014b50)
    const flags = view.getUint16(at + 8, true)
    const method = view.getUint16(at + 10, true)
    const crc = view.getUint32(at + 16, true)
    const size = view.getUint32(at + 20, true)
    const nameLen = view.getUint16(at + 28, true)
    const extraLen = view.getUint16(at + 30, true)
    const commentLen = view.getUint16(at + 32, true)
    const offset = view.getUint32(at + 42, true)
    const name = decoder.decode(bytes.subarray(at + 46, at + 46 + nameLen))
    at += 46 + nameLen + extraLen + commentLen

    assert.equal(view.getUint32(offset, true), 0x04034b50, `local header for ${name}`)
    assert.equal(view.getUint32(offset + 14, true), crc, `local and central CRC agree for ${name}`)
    const localName = view.getUint16(offset + 26, true)
    const localExtra = view.getUint16(offset + 28, true)
    const start = offset + 30 + localName + localExtra
    const data = bytes.subarray(start, start + size)
    entries.set(name, { flags, method, crc, data, text: decoder.decode(data) })
  }
  return entries
}

function part(bytes, name) {
  const entry = unzip(bytes).get(name)
  assert.ok(entry, `${name} is in the package`)
  return entry.text
}

const one = (rows, extra = {}) => buildWorkbook({ sheets: [{ name: 'S', rows, ...extra }] })

test('colName and ref count in bijective base 26', () => {
  assert.equal(colName(0), 'A')
  assert.equal(colName(25), 'Z')
  assert.equal(colName(26), 'AA')
  assert.equal(colName(701), 'ZZ')
  assert.equal(colName(702), 'AAA')
  assert.equal(colName(16383), 'XFD') // Excel's last column
  assert.equal(ref(0, 0), 'A1')
  assert.equal(ref(9, 27), 'AB10')
  assert.equal(XLSX_MIME, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
})

test('the package has every required part, stored, with UTF-8 names and correct CRCs', () => {
  const bytes = one([['x']])
  assert.ok(bytes instanceof Uint8Array)
  // "PK\x03\x04" - and [Content_Types].xml first, as Office writes it.
  assert.deepEqual([...bytes.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04])
  const entries = unzip(bytes)
  assert.equal([...entries.keys()][0], '[Content_Types].xml')
  for (const name of [
    '[Content_Types].xml',
    '_rels/.rels',
    'docProps/core.xml',
    'docProps/app.xml',
    'xl/workbook.xml',
    'xl/_rels/workbook.xml.rels',
    'xl/styles.xml',
    'xl/sharedStrings.xml',
    'xl/worksheets/sheet1.xml',
  ]) {
    assert.ok(entries.has(name), name)
  }
  for (const [name, e] of entries) {
    assert.equal(e.method, 0, `${name} is stored`)
    assert.equal(e.flags & 0x0800, 0x0800, `${name} has the UTF-8 flag`)
    assert.equal(e.crc, crc32(e.data), `${name} CRC matches zlib`)
    assert.ok(e.text.startsWith('<?xml version="1.0" encoding="UTF-8"'), `${name} is XML`)
  }
})

test('the CRC is right over a large, varied body too', () => {
  // Enough text that every table entry is exercised many times over.
  const rows = Array.from({ length: 400 }, (_, i) => [`row ${i} \u00e9\u4e2d\ud83d\ude00`, i * 1.5, i % 2 === 0])
  for (const [name, e] of unzip(one(rows))) assert.equal(e.crc, crc32(e.data), name)
})

test('the DOS timestamp comes from created', () => {
  const created = new Date(2026, 8, 26, 14, 30, 42) // local time, as ZIP stores it
  const bytes = buildWorkbook({ sheets: [{ name: 'S', rows: [] }], created })
  const view = new DataView(bytes.buffer)
  const time = view.getUint16(10, true)
  const date = view.getUint16(12, true)
  assert.equal(time >> 11, 14)
  assert.equal((time >> 5) & 63, 30)
  assert.equal((time & 31) * 2, 42)
  assert.equal((date >> 9) + 1980, 2026)
  assert.equal((date >> 5) & 15, 9)
  assert.equal(date & 31, 26)
})

test('core properties carry title, creator and a W3CDTF created date', () => {
  const bytes = buildWorkbook({
    sheets: [{ name: 'S', rows: [] }],
    title: 'Fleet <report> & "more"',
    created: new Date('2026-09-26T08:15:30.123Z'),
  })
  const core = part(bytes, 'docProps/core.xml')
  assert.match(core, /<dc:title>Fleet &lt;report&gt; &amp; &quot;more&quot;<\/dc:title>/)
  assert.match(core, /<dc:creator>UniDash<\/dc:creator>/)
  assert.match(core, /<dcterms:created xsi:type="dcterms:W3CDTF">2026-09-26T08:15:30Z<\/dcterms:created>/)
})

test('strings are shared, escaped, deduplicated and keep their edge whitespace', () => {
  const bytes = one([['a & b <c>', '  padded  ', 'a & b <c>', 'plain']])
  const sst = part(bytes, 'xl/sharedStrings.xml')
  assert.match(sst, /count="4" uniqueCount="3"/)
  assert.match(sst, /<si><t>a &amp; b &lt;c&gt;<\/t><\/si>/)
  assert.match(sst, /<si><t xml:space="preserve"> {2}padded {2}<\/t><\/si>/)
  const sheet = part(bytes, 'xl/worksheets/sheet1.xml')
  assert.match(sheet, /<c r="A1" t="s"><v>0<\/v><\/c>/)
  assert.match(sheet, /<c r="C1" t="s"><v>0<\/v><\/c>/)
  assert.match(sheet, /<c r="D1" t="s"><v>2<\/v><\/c>/)
})

test('characters XML forbids are stripped; tab, newline and CR survive', () => {
  const sst = part(one([['a\u0000b\u0007c\u001Fd\u000Be\tf\ng\rh\uFFFEi\uD800j']]), 'xl/sharedStrings.xml')
  assert.match(sst, /<t xml:space="preserve">abcde\tf\ng\rhij<\/t>/)
})

test('text that looks like a formula stays text', () => {
  const bytes = one([['=SUM(A1:A2)', '+1', '-cmd', '@x']])
  const sheet = part(bytes, 'xl/worksheets/sheet1.xml')
  assert.doesNotMatch(sheet, /<f>/)
  assert.match(part(bytes, 'xl/sharedStrings.xml'), /<t>=SUM\(A1:A2\)<\/t>/)
})

test("Excel's _xHHHH_ escape in text is itself escaped", () => {
  assert.match(part(one([['host_x0041_1']]), 'xl/sharedStrings.xml'), /<t>host_x005F_x0041_1<\/t>/)
})

test('a very long string is capped at 32767 characters', () => {
  const sst = part(one([['x'.repeat(40000)]]), 'xl/sharedStrings.xml')
  const text = sst.match(/<t>(x+)<\/t>/)[1]
  assert.equal(text.length, 32767)
})

test('numbers, booleans and the values that are not numbers', () => {
  const sheet = part(one([[1.5, -0, NaN, Infinity, true, false, null, undefined, 7]]), 'xl/worksheets/sheet1.xml')
  assert.match(sheet, /<c r="A1"><v>1.5<\/v><\/c>/)
  assert.match(sheet, /<c r="B1"><v>0<\/v><\/c>/)
  assert.doesNotMatch(sheet, /r="C1"|r="D1"|r="G1"|r="H1"|NaN|Infinity/)
  assert.match(sheet, /<c r="E1" t="b"><v>1<\/v><\/c>/)
  assert.match(sheet, /<c r="F1" t="b"><v>0<\/v><\/c>/)
  assert.match(sheet, /<c r="I1"><v>7<\/v><\/c>/)
  assert.match(sheet, /<dimension ref="A1:I1"\/>/)
})

test('dates become 1900-system serials with a date-time format', () => {
  const bytes = one([
    [new Date('2026-09-26T00:00:00Z'), new Date('2026-09-26T12:00:00Z')],
    [{ v: new Date('1900-03-01T00:00:00Z'), style: { numFmt: 'yyyy-mm-dd' } }],
  ])
  const sheet = part(bytes, 'xl/worksheets/sheet1.xml')
  const serial = (cell) => Number(sheet.match(new RegExp(`<c r="${cell}"[^>]*><v>([^<]+)</v>`))[1])
  assert.equal(serial('A1'), 46291)
  assert.equal(serial('B1'), 46291.5)
  assert.equal(serial('A2'), 61) // Excel's serial for 1 March 1900
  const styles = part(bytes, 'xl/styles.xml')
  assert.match(styles, /<numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm:ss"\/>/)
  assert.match(styles, /<numFmt numFmtId="165" formatCode="yyyy-mm-dd"\/>/)
  // Both date cells in row 1 share one xf that applies format 164.
  const s = sheet.match(/<c r="A1" s="(\d+)"/)[1]
  assert.match(sheet, new RegExp(`<c r="B1" s="${s}"`))
})

test('an invalid Date is an empty cell, not NaN', () => {
  assert.doesNotMatch(part(one([[new Date('nope')]]), 'xl/worksheets/sheet1.xml'), /<c /)
})

test('styles are deduplicated and the mandatory defaults are in place', () => {
  const header = { bold: true, fill: '1F2937', color: 'FFFFFF', border: 'bottom' }
  const bytes = one([
    [{ v: 'a', style: header }, { v: 'b', style: { ...header } }, { v: 'c', style: header }],
    [{ v: 1, style: { numFmt: '0.0' } }, { v: 2, style: { numFmt: '0.0' } }, { v: 0.5, style: { numFmt: '0%' } }],
    [{ v: 1, style: { numFmt: '#,##0' } }, { v: 'x', style: { bold: true } }],
  ])
  const styles = part(bytes, 'xl/styles.xml')
  const sheet = part(bytes, 'xl/worksheets/sheet1.xml')

  assert.match(styles, /<fills count="3"><fill><patternFill patternType="none"\/><\/fill><fill><patternFill patternType="gray125"\/><\/fill>/)
  assert.match(styles, /<patternFill patternType="solid"><fgColor rgb="FF1F2937"\/>/)
  // One bold white font for the header, one bold plain font; the default first.
  assert.match(styles, /<fonts count="3"><font><sz val="11"\/><name val="Calibri"\/>/)
  assert.match(styles, /<font><b\/><sz val="11"\/><color rgb="FFFFFFFF"\/><name val="Calibri"\/><family val="2"\/><\/font>/)
  assert.match(styles, /<borders count="2">.*<bottom style="thin"\/>/)
  // Custom format 0.0 gets 164; 0% and #,##0 use the built-in ids.
  assert.match(styles, /<numFmts count="1"><numFmt numFmtId="164" formatCode="0.0"\/><\/numFmts>/)
  assert.match(styles, /<xf numFmtId="9" /)
  assert.match(styles, /<xf numFmtId="3" /)
  // default + header + 0.0 + 0% + #,##0 + bold
  assert.match(styles, /<cellXfs count="6">/)

  const sOf = (cell) => sheet.match(new RegExp(`<c r="${cell}" s="(\\d+)"`))[1]
  assert.equal(sOf('A1'), sOf('B1'))
  assert.equal(sOf('A1'), sOf('C1'))
  assert.equal(sOf('A2'), sOf('B2'))
  assert.notEqual(sOf('A2'), sOf('C2'))
  // styleSheet children in schema order.
  const order = ['numFmts', 'fonts', 'fills', 'borders', 'cellStyleXfs', 'cellXfs', 'cellStyles', 'dxfs', 'tableStyles']
  const positions = order.map((name) => styles.indexOf(`<${name} `))
  assert.deepEqual([...positions].sort((a, b) => a - b), positions)
})

test('a format code with quotes is escaped in the attribute', () => {
  assert.match(part(one([[{ v: 42, style: { numFmt: '0.0"%"' } }]]), 'xl/styles.xml'), /formatCode="0.0&quot;%&quot;"/)
})

test('alignment, wrap, indent and border shorthands', () => {
  const styles = part(
    one([
      [
        { v: 'a', style: { align: 'center', valign: 'top', wrap: true } },
        { v: 'b', style: { indent: 2 } },
        { v: 'c', style: { border: 'medium-bottom' } },
        { v: 'd', style: { border: { top: 'thin', left: 'medium', color: 'CCCCCC' } } },
        { v: 'e', style: { border: 'thin', italic: true, underline: true, size: 9, font: 'Consolas' } },
      ],
    ]),
    'xl/styles.xml'
  )
  assert.match(styles, /applyAlignment="1"><alignment horizontal="center" vertical="top" wrapText="1"\/><\/xf>/)
  assert.match(styles, /<alignment horizontal="left" indent="2"\/>/)
  assert.match(styles, /<border><left\/><right\/><top\/><bottom style="medium"\/><diagonal\/><\/border>/)
  assert.match(styles, /<left style="medium"><color rgb="FFCCCCCC"\/><\/left><right\/><top style="thin"><color rgb="FFCCCCCC"\/><\/top><bottom\/>/)
  assert.match(styles, /<left style="thin"\/><right style="thin"\/><top style="thin"\/><bottom style="thin"\/>/)
  assert.match(styles, /<font><i\/><u\/><sz val="9"\/><name val="Consolas"\/>/)
})

test('a row style applies to cells without their own, including empty ones', () => {
  const sheet = part(
    one([{ cells: ['a', null, { v: 'c', style: { italic: true } }], style: { bold: true }, height: 24 }]),
    'xl/worksheets/sheet1.xml'
  )
  assert.match(sheet, /<row r="1" ht="24" customHeight="1">/)
  const a = sheet.match(/<c r="A1" s="(\d+)"/)[1]
  assert.match(sheet, new RegExp(`<c r="B1" s="${a}"/>`))
  assert.notEqual(sheet.match(/<c r="C1" s="(\d+)"/)[1], a)
})

test('sheet names are sanitised, cut to 31 characters and made unique', () => {
  const bytes = buildWorkbook({
    sheets: [
      { name: 'Alerts [firing]: a/b\\c*?', rows: [] },
      { name: 'alerts firing abc', rows: [] },
      { name: 'Alerts firing abc', rows: [] },
      { name: 'A very long sheet name that goes past the limit', rows: [] },
      { name: 'A very long sheet name that goes past the limit', rows: [] },
      { name: '   ', rows: [] },
      { name: "'quoted' & <x>", rows: [] },
      { name: 'History', rows: [] },
    ],
  })
  const names = [...part(bytes, 'xl/workbook.xml').matchAll(/<sheet name="([^"]*)"/g)].map((m) => m[1])
  assert.deepEqual(names, [
    'Alerts firing abc',
    'alerts firing abc (2)',
    'Alerts firing abc (3)',
    'A very long sheet name that goe',
    'A very long sheet name that (2)',
    'Sheet6',
    "quoted' &amp; &lt;x&gt;", // edge apostrophes dropped, the inner one kept
    'History (2)',
  ])
  for (const n of names) assert.ok(n.replace(/&\w+;/g, '_').length <= 31, n)
  const app = part(bytes, 'docProps/app.xml')
  assert.match(app, /<vt:i4>8<\/vt:i4>/)
})

test('an empty sheet list still produces a workbook with one sheet', () => {
  const bytes = buildWorkbook({ sheets: [] })
  assert.match(part(bytes, 'xl/workbook.xml'), /<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"\/><\/sheets>/)
  assert.match(part(bytes, 'xl/worksheets/sheet1.xml'), /<sheetData\/>/)
})

test('merges, frozen panes, columns and autofilter', () => {
  const bytes = buildWorkbook({
    sheets: [
      {
        name: 'Fleet',
        columns: [{ width: 28 }, {}, { width: 12.5 }],
        rows: [['Title'], [], ['a', 'b', 'c']],
        merges: ['A1:F1', 'bogus'],
        freeze: { rows: 3 },
        autoFilter: 'A3:C10',
      },
      { name: "Bob's", rows: [['x']], freeze: { rows: 1, cols: 2 }, autoFilter: 'A1:B2' },
      { name: 'Cols', rows: [['x']], freeze: { cols: 1 } },
    ],
  })
  const s1 = part(bytes, 'xl/worksheets/sheet1.xml')
  assert.match(s1, /<mergeCells count="1"><mergeCell ref="A1:F1"\/><\/mergeCells>/)
  assert.match(s1, /<pane ySplit="3" topLeftCell="A4" activePane="bottomLeft" state="frozen"\/><selection pane="bottomLeft" activeCell="A4" sqref="A4"\/>/)
  // Stored widths carry Excel's cell padding, so 28 reads back as 28 in Excel.
  assert.match(
    s1,
    /<cols><col min="1" max="1" width="28.7109375" customWidth="1"\/><col min="3" max="3" width="13.2109375" customWidth="1"\/><\/cols>/
  )
  assert.match(s1, /<autoFilter ref="A3:C10"\/>/)
  assert.match(s1, /<sheetView tabSelected="1" workbookViewId="0">/)

  const s2 = part(bytes, 'xl/worksheets/sheet2.xml')
  assert.match(s2, /<pane xSplit="2" ySplit="1" topLeftCell="C2" activePane="bottomRight" state="frozen"\/>/)
  assert.doesNotMatch(s2, /tabSelected/)
  assert.doesNotMatch(s2, /<cols>|<mergeCells/)
  assert.match(part(bytes, 'xl/worksheets/sheet3.xml'), /<pane xSplit="1" topLeftCell="B1" activePane="topRight" state="frozen"\/>/)

  const wb = part(bytes, 'xl/workbook.xml')
  assert.match(wb, /<definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">'Fleet'!\$A\$3:\$C\$10<\/definedName>/)
  assert.match(wb, /<definedName name="_xlnm._FilterDatabase" localSheetId="1" hidden="1">'Bob''s'!\$A\$1:\$B\$2<\/definedName>/)
  assert.doesNotMatch(wb, /localSheetId="2"/)
})

test('worksheet children are in the order Excel requires', () => {
  const sheet = part(
    buildWorkbook({
      sheets: [
        {
          name: 'All',
          tabColor: '3FD68B',
          landscape: true,
          columns: [{ width: 10 }],
          rows: [['t'], ['h'], [{ v: 'link', link: 'https://example.com/' }], [50]],
          merges: ['A1:B1'],
          freeze: { rows: 2 },
          autoFilter: 'A2:A4',
          dataBars: [{ range: 'A4:A4', color: '5AA9FF', min: 0, max: 100 }],
          colorScales: [{ range: 'A4:A4', low: '3FD68B', mid: 'FFB454', high: 'E7656E' }],
        },
      ],
    }),
    'xl/worksheets/sheet1.xml'
  )
  const order = [
    '<sheetPr>',
    '<dimension ',
    '<sheetViews>',
    '<sheetFormatPr ',
    '<cols>',
    '<sheetData>',
    '<autoFilter ',
    '<mergeCells ',
    '<conditionalFormatting ',
    '<hyperlinks>',
    '<pageMargins ',
    '<pageSetup ',
  ]
  const positions = order.map((tag) => sheet.indexOf(tag))
  for (const [i, p] of positions.entries()) assert.ok(p > 0, `${order[i]} present`)
  assert.deepEqual([...positions].sort((a, b) => a - b), positions)
  assert.match(sheet, /<sheetPr><tabColor rgb="FF3FD68B"\/><pageSetUpPr fitToPage="1"\/><\/sheetPr>/)
  assert.match(sheet, /<pageSetup orientation="landscape" fitToWidth="1" fitToHeight="0"\/>/)
})

test('data bars and colour scales', () => {
  const sheet = part(
    one([[1]], {
      dataBars: [
        { range: 'E5:E20', color: '5AA9FF', min: 0, max: 100 },
        { range: 'F5:F20' },
      ],
      colorScales: [{ range: 'G5:G20', low: '3FD68B', mid: 'FFB454', high: 'E7656E' }],
    }),
    'xl/worksheets/sheet1.xml'
  )
  assert.match(
    sheet,
    /<conditionalFormatting sqref="E5:E20"><cfRule type="dataBar" priority="1"><dataBar><cfvo type="num" val="0"\/><cfvo type="num" val="100"\/><color rgb="FF5AA9FF"\/><\/dataBar><\/cfRule><\/conditionalFormatting>/
  )
  assert.match(sheet, /sqref="F5:F20"><cfRule type="dataBar" priority="2"><dataBar><cfvo type="min"\/><cfvo type="max"\/>/)
  assert.match(
    sheet,
    /sqref="G5:G20"><cfRule type="colorScale" priority="3"><colorScale><cfvo type="min"\/><cfvo type="percentile" val="50"\/><cfvo type="max"\/><color rgb="FF3FD68B"\/><color rgb="FFFFB454"\/><color rgb="FFE7656E"\/><\/colorScale>/
  )
})

test('hyperlinks get a relationship; only http(s) links are kept', () => {
  const bytes = buildWorkbook({
    sheets: [
      {
        name: 'Links',
        rows: [
          [
            { v: 'ok', link: 'https://unidash.example/servers/a?x=1&y=2' },
            { v: 'js', link: 'javascript:alert(1)' },
            { v: 'file', link: 'file:///C:/x' },
            { v: 'plain', link: 'http://host/' },
          ],
        ],
      },
      { name: 'None', rows: [['x']] },
    ],
  })
  const entries = unzip(bytes)
  const rels = entries.get('xl/worksheets/_rels/sheet1.xml.rels').text
  assert.match(
    rels,
    /<Relationship Id="rId1" Type="http:\/\/schemas.openxmlformats.org\/officeDocument\/2006\/relationships\/hyperlink" Target="https:\/\/unidash.example\/servers\/a\?x=1&amp;y=2" TargetMode="External"\/>/
  )
  assert.match(rels, /Id="rId2"[^>]*Target="http:\/\/host\/"/)
  assert.doesNotMatch(rels, /javascript|file:/)
  const sheet = entries.get('xl/worksheets/sheet1.xml').text
  assert.match(sheet, /<hyperlinks><hyperlink ref="A1" r:id="rId1"\/><hyperlink ref="D1" r:id="rId2"\/><\/hyperlinks>/)
  assert.match(sheet, /xmlns:r="http:\/\/schemas.openxmlformats.org\/officeDocument\/2006\/relationships"/)
  assert.ok(!entries.has('xl/worksheets/_rels/sheet2.xml.rels'))
  // The linked cell looks like a link; the refused one does not.
  const styles = entries.get('xl/styles.xml').text
  assert.match(styles, /<font><u\/><sz val="11"\/><color rgb="FF0563C1"\/>/)
  assert.doesNotMatch(sheet, /<c r="B1" s=/)
})

test('formulas carry their cached value and ask for recalculation', () => {
  const bytes = one([[1, 2, { formula: 'SUM(A1:B1)', v: 3 }, { formula: '=A1&"x"', v: '1x' }]])
  const sheet = part(bytes, 'xl/worksheets/sheet1.xml')
  assert.match(sheet, /<c r="C1"><f>SUM\(A1:B1\)<\/f><v>3<\/v><\/c>/)
  assert.match(sheet, /<c r="D1" t="str"><f>A1&amp;&quot;x&quot;<\/f><v>1x<\/v><\/c>/)
  assert.match(part(bytes, 'xl/workbook.xml'), /fullCalcOnLoad="1"/)
  assert.doesNotMatch(part(one([[1]]), 'xl/workbook.xml'), /fullCalcOnLoad/)
})

test('content types and workbook relationships list every sheet', () => {
  const bytes = buildWorkbook({ sheets: [{ name: 'A', rows: [] }, { name: 'B', rows: [] }] })
  const types = part(bytes, '[Content_Types].xml')
  assert.match(types, /PartName="\/xl\/worksheets\/sheet1.xml"/)
  assert.match(types, /PartName="\/xl\/worksheets\/sheet2.xml"/)
  const rels = part(bytes, 'xl/_rels/workbook.xml.rels')
  assert.match(rels, /Id="rId2"[^>]*Target="worksheets\/sheet2.xml"/)
  assert.match(rels, /Id="rId3"[^>]*Target="styles.xml"/)
  assert.match(rels, /Id="rId4"[^>]*Target="sharedStrings.xml"/)
})
