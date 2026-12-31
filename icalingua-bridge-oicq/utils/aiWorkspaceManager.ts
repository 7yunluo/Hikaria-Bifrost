import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import iconv from 'iconv-lite'
import JSZip from 'jszip'
import ExcelJS from 'exceljs'
import {
    AlignmentType,
    BorderStyle,
    Document,
    HeadingLevel,
    Packer,
    Paragraph,
    ShadingType,
    Table,
    TableCell,
    TableRow,
    TextRun,
    WidthType,
} from 'docx'
import { PRIMARY_AI_ASSISTANT_ID, type SyncedAiFileAttachment } from './aiAssistantSyncManager'

export type { SyncedAiFileAttachment }

export type AiWorkspaceEntryCategory = 'text' | 'office' | 'archive' | 'image' | 'binary'

export type AiWorkspaceEntry = {
    path: string
    name: string
    kind: 'file' | 'dir'
    size: number
    mimeType: string
    updatedAt: number
    category: AiWorkspaceEntryCategory
}

export type AiWorkspaceReadResult = {
    path: string
    name: string
    size: number
    mimeType: string
    category: AiWorkspaceEntryCategory
    encoding?: string
    formatNote?: string
    sheets?: string[]
    activeSheet?: string
    pageCount?: number
    zipEntries?: Array<{ path: string; isDir: boolean; size: number }>
    totalLines: number
    startLine: number
    endLine: number
    truncated: boolean
    content: string
}

export type AiWorkspaceSearchHit = {
    path: string
    matchType: 'filename' | 'content'
    lineNumber?: number
    snippet: string
}

export type AiWorkspaceSummary = {
    assistantId: string
    totalFiles: number
    totalBytes: number
    maxBytes: number
    entries: AiWorkspaceEntry[]
}

export type AiWorkspaceUpdateEvent = {
    assistantId: string
    revision: number
    updatedAt: number
}

type DownloadTokenRecord = {
    assistantId: string
    relPath: string
    expiresAt: number
}

const MAX_SINGLE_FILE_BYTES = 25 * 1024 * 1024 // 25 MiB
const MAX_WORKSPACE_BYTES = 500 * 1024 * 1024 // 500 MiB
const MAX_WORKSPACE_FILES = 2_000
const MAX_ZIP_ENTRY_BYTES = 10 * 1024 * 1024 // 10 MiB ZIP bomb guard
const MAX_ZIP_ENTRIES_LIST = 500
const MAX_READ_CHARS_DEFAULT = 18_000
const MAX_READ_LINES_DEFAULT = 250
const DOWNLOAD_TOKEN_TTL_MS = 15 * 60 * 1000

const TEXT_EXTENSIONS = new Set([
    '.txt',
    '.md',
    '.markdown',
    '.json',
    '.jsonl',
    '.yaml',
    '.yml',
    '.xml',
    '.csv',
    '.tsv',
    '.log',
    '.ini',
    '.cfg',
    '.conf',
    '.toml',
    '.env',
    '.html',
    '.htm',
    '.css',
    '.scss',
    '.less',
    '.js',
    '.mjs',
    '.cjs',
    '.jsx',
    '.ts',
    '.mts',
    '.cts',
    '.tsx',
    '.kt',
    '.kts',
    '.java',
    '.py',
    '.rs',
    '.go',
    '.c',
    '.h',
    '.cpp',
    '.hpp',
    '.cs',
    '.rb',
    '.php',
    '.swift',
    '.sql',
    '.sh',
    '.bash',
    '.zsh',
    '.ps1',
    '.bat',
    '.cmd',
    '.gradle',
    '.properties',
    '.gitignore',
    '.dockerfile',
    '.svg',
])

const OFFICE_EXTENSIONS = new Set(['.docx', '.xlsx', '.xlsm', '.pdf', '.pptx'])
const ARCHIVE_EXTENSIONS = new Set(['.zip'])
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.heic', '.heif'])

const MIME_BY_EXT: Record<string, string> = {
    '.txt': 'text/plain; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8',
    '.markdown': 'text/markdown; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.jsonl': 'application/x-ndjson; charset=utf-8',
    '.yaml': 'application/yaml; charset=utf-8',
    '.yml': 'application/yaml; charset=utf-8',
    '.xml': 'application/xml; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8',
    '.tsv': 'text/tab-separated-values; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.ts': 'text/typescript; charset=utf-8',
    '.py': 'text/x-python; charset=utf-8',
    '.kt': 'text/x-kotlin; charset=utf-8',
    '.java': 'text/x-java-source; charset=utf-8',
    '.log': 'text/plain; charset=utf-8',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.xlsm': 'application/vnd.ms-excel.sheet.macroEnabled.12',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.pdf': 'application/pdf',
    '.zip': 'application/zip',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
}

export const sanitizeWorkspaceAssistantId = (raw?: string): string => {
    const clean = String(raw || PRIMARY_AI_ASSISTANT_ID)
        .trim()
        .replace(/[^a-zA-Z0-9_-]/g, '')
    return clean || PRIMARY_AI_ASSISTANT_ID
}

export const inferMimeTypeFromFileName = (fileName: string, fallback = 'application/octet-stream'): string => {
    const ext = path.extname(fileName || '').toLowerCase()
    return MIME_BY_EXT[ext] || fallback
}

export const detectEntryCategory = (fileName: string, mimeType = ''): AiWorkspaceEntryCategory => {
    const ext = path.extname(fileName || '').toLowerCase()
    const base = path.basename(fileName || '').toLowerCase()
    if (OFFICE_EXTENSIONS.has(ext)) return 'office'
    if (ARCHIVE_EXTENSIONS.has(ext)) return 'archive'
    if (IMAGE_EXTENSIONS.has(ext) || mimeType.toLowerCase().startsWith('image/')) return 'image'
    if (
        TEXT_EXTENSIONS.has(ext) ||
        base === 'dockerfile' ||
        base === 'makefile' ||
        base === 'readme' ||
        base === 'license' ||
        mimeType.toLowerCase().startsWith('text/') ||
        mimeType.toLowerCase().includes('json') ||
        mimeType.toLowerCase().includes('xml') ||
        mimeType.toLowerCase().includes('yaml')
    ) {
        return 'text'
    }
    return 'binary'
}

export const normalizeWorkspaceRelPath = (rawPath: string, allowEmpty = false): string => {
    const trimmed = String(rawPath || '')
        .replace(/\\/g, '/')
        .trim()
    if (!trimmed || trimmed === '.' || trimmed === './') {
        if (allowEmpty) return ''
        throw new Error('文件路径不能为空')
    }
    if (trimmed.includes('\0')) {
        throw new Error('文件路径包含非法字符')
    }
    if (trimmed.startsWith('/') || /^[a-zA-Z]:/.test(trimmed)) {
        throw new Error('只允许使用工作区内的相对路径，不允许绝对路径')
    }
    const rawSegments = trimmed.split('/')
    const cleanSegments: string[] = []
    for (const seg of rawSegments) {
        if (!seg || seg === '.') continue
        if (seg === '..') {
            throw new Error('文件路径不允许越出助手工作区（禁止包含 ..）')
        }
        if (/[\x00-\x1f<>:"|?*]/.test(seg)) {
            throw new Error(`文件名包含非法字符：${seg}`)
        }
        cleanSegments.push(seg)
    }
    if (cleanSegments.length === 0) {
        if (allowEmpty) return ''
        throw new Error('文件路径不能为空')
    }
    if (cleanSegments.length > 12) {
        throw new Error('目录层级过深（最多 12 层）')
    }
    const normalized = cleanSegments.join('/')
    if (normalized.length > 240) {
        throw new Error('文件路径过长（最多 240 字符）')
    }
    return normalized
}

export const sanitizeUploadFileName = (rawName: string): string => {
    const base = path.basename(String(rawName || '').replace(/\\/g, '/')).trim()
    const cleaned = base.replace(/[\x00-\x1f<>:"|?*]/g, '_').replace(/^\.+/, '')
    if (!cleaned) return `file_${Date.now()}.bin`
    return cleaned.length > 140 ? `${cleaned.slice(0, 110)}${path.extname(cleaned).slice(0, 24)}` : cleaned
}

const isLikelyBinaryBuffer = (buf: Buffer): boolean => {
    const sampleLen = Math.min(buf.length, 4096)
    if (sampleLen === 0) return false
    // Check UTF-16 BOM
    if ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff)) {
        return false
    }
    let nullCount = 0
    let suspiciousControl = 0
    for (let i = 0; i < sampleLen; i++) {
        const b = buf[i]
        if (b === 0) nullCount++
        else if (b < 7 || (b > 14 && b < 32 && b !== 27)) suspiciousControl++
    }
    if (nullCount > 0) return true
    return suspiciousControl / sampleLen > 0.15
}

export const decodeTextBufferAuto = (buf: Buffer): { text: string; encoding: string } => {
    if (buf.length === 0) return { text: '', encoding: 'utf-8' }
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
        return { text: buf.subarray(3).toString('utf-8'), encoding: 'utf-8-bom' }
    }
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
        return { text: iconv.decode(buf.subarray(2), 'utf16-le'), encoding: 'utf-16le' }
    }
    if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
        return { text: iconv.decode(buf.subarray(2), 'utf16-be'), encoding: 'utf-16be' }
    }
    try {
        const strictUtf8 = new TextDecoder('utf-8', { fatal: true }).decode(buf)
        return { text: strictUtf8, encoding: 'utf-8' }
    } catch {
        const gbk = iconv.decode(buf, 'gb18030')
        return { text: gbk, encoding: 'gb18030' }
    }
}

const decodeXmlEntities = (raw: string): string =>
    raw
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
            const cp = parseInt(hex, 16)
            return Number.isFinite(cp) ? String.fromCodePoint(cp) : ''
        })
        .replace(/&#(\d+);/g, (_m, dec) => {
            const cp = parseInt(dec, 10)
            return Number.isFinite(cp) ? String.fromCodePoint(cp) : ''
        })

const extractWordParagraphText = (pXml: string): string => {
    // Handle breaks and tabs before extracting <w:t> runs
    const normalized = pXml.replace(/<w:tab\b[^>]*\/>/g, '\t').replace(/<w:(?:br|cr)\b[^>]*\/>/g, '\n')
    const pieces: string[] = []
    const tRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g
    let m: RegExpExecArray | null
    while ((m = tRe.exec(normalized)) !== null) {
        pieces.push(decodeXmlEntities(m[1]))
    }
    const text = pieces.join('').trim()
    if (!text) return ''
    const headingMatch = /<w:pStyle\b[^>]*w:val="Heading(\d)"/i.exec(pXml)
    if (headingMatch) {
        const level = Math.min(6, Math.max(1, Number(headingMatch[1])))
        return `${'#'.repeat(level)} ${text}`
    }
    const listMatch = /<w:numPr\b/.test(pXml)
    if (listMatch) return `- ${text}`
    return text
}

const extractWordTableMarkdown = (tblXml: string): string => {
    const rows: string[][] = []
    const trRe = /<w:tr\b[\s\S]*?<\/w:tr>/g
    let trMatch: RegExpExecArray | null
    while ((trMatch = trRe.exec(tblXml)) !== null) {
        const rowCells: string[] = []
        const tcRe = /<w:tc\b[\s\S]*?<\/w:tc>/g
        let tcMatch: RegExpExecArray | null
        while ((tcMatch = tcRe.exec(trMatch[0])) !== null) {
            const pTexts: string[] = []
            const pRe = /<w:p\b[\s\S]*?<\/w:p>/g
            let pMatch: RegExpExecArray | null
            while ((pMatch = pRe.exec(tcMatch[0])) !== null) {
                const t = extractWordParagraphText(pMatch[0]).replace(/^- /, '')
                if (t) pTexts.push(t)
            }
            rowCells.push(pTexts.join(' ').replace(/\|/g, '\\|').replace(/\r?\n/g, ' '))
        }
        if (rowCells.length > 0) rows.push(rowCells)
    }
    if (rows.length === 0) return ''
    const colCount = Math.max(...rows.map((r) => r.length))
    const padRow = (r: string[]) => {
        const cells = [...r]
        while (cells.length < colCount) cells.push('')
        return `| ${cells.join(' | ')} |`
    }
    const lines = [padRow(rows[0]), `| ${Array(colCount).fill('---').join(' | ')} |`]
    for (let i = 1; i < rows.length; i++) {
        lines.push(padRow(rows[i]))
    }
    return lines.join('\n')
}

export const extractDocxToMarkdown = async (buf: Buffer): Promise<string> => {
    const zip = await JSZip.loadAsync(buf)
    const docEntry = zip.file('word/document.xml')
    if (!docEntry) throw new Error('无效的 .docx 文件（缺少 word/document.xml）')
    const xml = await docEntry.async('string')
    const bodyMatch = /<w:body\b[^>]*>([\s\S]*?)<\/w:body>/.exec(xml)
    const body = bodyMatch ? bodyMatch[1] : xml
    const blocks: string[] = []

    // Walk top-level <w:p> and <w:tbl> in order
    let pos = 0
    while (pos < body.length) {
        const nextP = body.indexOf('<w:p', pos)
        const nextTbl = body.indexOf('<w:tbl', pos)
        const validP = nextP >= 0 && (body[nextP + 4] === '>' || body[nextP + 4] === ' ' || body[nextP + 4] === '/')
        const validTbl =
            nextTbl >= 0 && (body[nextTbl + 6] === '>' || body[nextTbl + 6] === ' ' || body[nextTbl + 6] === '/')

        let pick: 'p' | 'tbl' | null = null
        let start = -1
        if (validP && validTbl) {
            if (nextP < nextTbl) {
                pick = 'p'
                start = nextP
            } else {
                pick = 'tbl'
                start = nextTbl
            }
        } else if (validP) {
            pick = 'p'
            start = nextP
        } else if (validTbl) {
            pick = 'tbl'
            start = nextTbl
        } else {
            if (nextP < 0 && nextTbl < 0) break
            pos = Math.min(nextP >= 0 ? nextP : body.length, nextTbl >= 0 ? nextTbl : body.length) + 4
            continue
        }

        if (pick === 'p') {
            const selfClose = body.indexOf('/>', start)
            const tagClose = body.indexOf('>', start)
            if (selfClose >= 0 && selfClose < tagClose) {
                pos = selfClose + 2
                continue
            }
            const endTag = body.indexOf('</w:p>', start)
            if (endTag < 0) break
            const chunk = body.slice(start, endTag + 6)
            const text = extractWordParagraphText(chunk)
            if (text) blocks.push(text)
            pos = endTag + 6
        } else {
            // Find matching </w:tbl> accounting for nested tables
            let depth = 0
            let scan = start
            let endIdx = -1
            while (scan < body.length) {
                const openIdx = body.indexOf('<w:tbl', scan)
                const closeIdx = body.indexOf('</w:tbl>', scan)
                if (closeIdx < 0) break
                if (openIdx >= 0 && openIdx < closeIdx && (body[openIdx + 6] === '>' || body[openIdx + 6] === ' ')) {
                    depth++
                    scan = openIdx + 6
                } else {
                    depth--
                    scan = closeIdx + 8
                    if (depth <= 0) {
                        endIdx = scan
                        break
                    }
                }
            }
            if (endIdx < 0) break
            const chunk = body.slice(start, endIdx)
            const mdTable = extractWordTableMarkdown(chunk)
            if (mdTable) blocks.push(mdTable)
            pos = endIdx
        }
    }
    return blocks.join('\n\n')
}

const formatExcelCellValue = (val: ExcelJS.CellValue): string => {
    if (val === null || val === undefined) return ''
    if (typeof val === 'string') return val
    if (typeof val === 'number' || typeof val === 'boolean') return String(val)
    if (val instanceof Date) {
        const yyyy = val.getFullYear()
        const mm = String(val.getMonth() + 1).padStart(2, '0')
        const dd = String(val.getDate()).padStart(2, '0')
        return `${yyyy}-${mm}-${dd}`
    }
    if (typeof val === 'object') {
        const anyVal = val as unknown as Record<string, unknown>
        if ('result' in anyVal && anyVal.result !== undefined && anyVal.result !== null) {
            return formatExcelCellValue(anyVal.result as ExcelJS.CellValue)
        }
        if ('richText' in anyVal && Array.isArray(anyVal.richText)) {
            return (anyVal.richText as Array<{ text?: string }>).map((r) => r.text || '').join('')
        }
        if ('text' in anyVal && typeof anyVal.text === 'string') {
            return anyVal.text
        }
        if ('formula' in anyVal && typeof anyVal.formula === 'string') {
            return `=${anyVal.formula}`
        }
    }
    return String(val)
}

export const extractXlsxToMarkdown = async (
    buf: Buffer,
    requestedSheet?: string,
): Promise<{ content: string; sheets: string[]; activeSheet: string }> => {
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(buf as unknown as ArrayBuffer)
    const sheets = workbook.worksheets.map((ws) => ws.name)
    if (sheets.length === 0) {
        return { content: '（空 Excel 工作簿）', sheets: [], activeSheet: '' }
    }
    const targetName = requestedSheet?.trim()
    const ws =
        (targetName
            ? workbook.worksheets.find((s) => s.name === targetName) ||
              workbook.worksheets.find((s) => s.name.toLowerCase() === targetName.toLowerCase())
            : workbook.worksheets[0]) || workbook.worksheets[0]

    const rows: string[][] = []
    let maxCols = 0
    ws.eachRow({ includeEmpty: false }, (row) => {
        const vals: string[] = []
        const colCount = row.cellCount
        for (let c = 1; c <= colCount; c++) {
            const cellStr = formatExcelCellValue(row.getCell(c).value)
                .replace(/\|/g, '\\|')
                .replace(/\r?\n/g, ' ')
                .trim()
            vals.push(cellStr)
        }
        while (vals.length > 0 && vals[vals.length - 1] === '') vals.pop()
        if (vals.length > 0) {
            maxCols = Math.max(maxCols, vals.length)
            rows.push(vals)
        }
    })
    if (rows.length === 0) {
        return {
            content: `# Sheet: ${ws.name}\n\n（该工作表为空）`,
            sheets,
            activeSheet: ws.name,
        }
    }
    const padRow = (r: string[]) => {
        const out = [...r]
        while (out.length < maxCols) out.push('')
        return `| ${out.join(' | ')} |`
    }
    const lines = [
        `# Sheet: ${ws.name} (${rows.length} 行 × ${maxCols} 列)`,
        '',
        padRow(rows[0]),
        `| ${Array(maxCols).fill('---').join(' | ')} |`,
    ]
    for (let i = 1; i < rows.length; i++) {
        lines.push(padRow(rows[i]))
    }
    return {
        content: lines.join('\n'),
        sheets,
        activeSheet: ws.name,
    }
}

export const extractPptxToMarkdown = async (buf: Buffer): Promise<{ content: string; pageCount: number }> => {
    const zip = await JSZip.loadAsync(buf)
    const slideFiles = Object.keys(zip.files)
        .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
        .sort((a, b) => {
            const na = Number(a.match(/slide(\d+)\.xml$/i)?.[1] || 0)
            const nb = Number(b.match(/slide(\d+)\.xml$/i)?.[1] || 0)
            return na - nb
        })
    if (slideFiles.length === 0) {
        throw new Error('无效的 .pptx 文件（未找到幻灯片内容）')
    }
    const extractAText = (xml: string): string[] => {
        const paragraphs: string[] = []
        const pRe = /<a:p\b[\s\S]*?<\/a:p>/g
        let pm: RegExpExecArray | null
        while ((pm = pRe.exec(xml)) !== null) {
            const runs: string[] = []
            const tRe = /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g
            let tm: RegExpExecArray | null
            while ((tm = tRe.exec(pm[0])) !== null) {
                runs.push(decodeXmlEntities(tm[1]))
            }
            const line = runs.join('').trim()
            if (line) paragraphs.push(line)
        }
        return paragraphs
    }
    const sections: string[] = []
    for (let idx = 0; idx < slideFiles.length; idx++) {
        const slideXml = await zip.file(slideFiles[idx])!.async('string')
        const slideNum = idx + 1
        const paras = extractAText(slideXml)
        const notesEntry = zip.file(`ppt/notesSlides/notesSlide${slideNum}.xml`)
        const noteParas = notesEntry ? extractAText(await notesEntry.async('string')) : []
        const lines = [`## 第 ${slideNum} 页`]
        if (paras.length > 0) lines.push(paras.join('\n'))
        else lines.push('（无文字内容）')
        if (noteParas.length > 0) {
            lines.push(`> 备注：${noteParas.join(' ')}`)
        }
        sections.push(lines.join('\n'))
    }
    return {
        content: sections.join('\n\n'),
        pageCount: slideFiles.length,
    }
}

export const extractPdfToText = async (buf: Buffer): Promise<{ content: string; pageCount: number }> => {
    // Support both pdf-parse v1 (default function export) and v2 ({ PDFParse } class)
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pdfParseMod = require('pdf-parse')
    if (typeof pdfParseMod === 'function') {
        const data = await pdfParseMod(buf)
        return {
            content: String(data?.text || '').trim(),
            pageCount: Number(data?.numpages || 0),
        }
    }
    const PDFParseCtor = pdfParseMod?.PDFParse || pdfParseMod?.default?.PDFParse
    if (typeof PDFParseCtor === 'function') {
        const parser = new PDFParseCtor({ data: new Uint8Array(buf) })
        try {
            const res = await parser.getText()
            const text = String(res?.text || '').trim()
            const pages = Number(res?.total || (Array.isArray(res?.pages) ? res.pages.length : 0))
            return { content: text, pageCount: pages }
        } finally {
            if (typeof parser.destroy === 'function') {
                await parser.destroy().catch(() => undefined)
            }
        }
    }
    if (typeof pdfParseMod?.default === 'function') {
        const data = await pdfParseMod.default(buf)
        return {
            content: String(data?.text || '').trim(),
            pageCount: Number(data?.numpages || 0),
        }
    }
    throw new Error('PDF 解析模块不可用')
}

const parseInlineMarkdownRuns = (text: string): TextRun[] => {
    const runs: TextRun[] = []
    const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g
    let lastIdx = 0
    let match: RegExpExecArray | null
    while ((match = tokenRe.exec(text)) !== null) {
        if (match.index > lastIdx) {
            runs.push(new TextRun({ text: text.slice(lastIdx, match.index) }))
        }
        const tok = match[0]
        if (tok.startsWith('**') && tok.endsWith('**')) {
            runs.push(new TextRun({ text: tok.slice(2, -2), bold: true }))
        } else if (tok.startsWith('`') && tok.endsWith('`')) {
            runs.push(
                new TextRun({
                    text: tok.slice(1, -1),
                    font: 'Consolas',
                    shading: { type: ShadingType.CLEAR, fill: 'F1F5F9', color: 'auto' },
                }),
            )
        } else if (tok.startsWith('*') && tok.endsWith('*')) {
            runs.push(new TextRun({ text: tok.slice(1, -1), italics: true }))
        } else {
            runs.push(new TextRun({ text: tok }))
        }
        lastIdx = match.index + tok.length
    }
    if (lastIdx < text.length) {
        runs.push(new TextRun({ text: text.slice(lastIdx) }))
    }
    if (runs.length === 0) {
        runs.push(new TextRun({ text: '' }))
    }
    return runs
}

const isMarkdownTableRow = (line: string): boolean => {
    const t = line.trim()
    return t.startsWith('|') && t.endsWith('|') && t.length > 2
}

const isMarkdownTableSeparator = (line: string): boolean => {
    const t = line.trim()
    if (!t.startsWith('|') || !t.endsWith('|')) return false
    const cells = t
        .slice(1, -1)
        .split('|')
        .map((c) => c.trim())
    return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c))
}

const parseMarkdownTableRow = (line: string): string[] =>
    line
        .trim()
        .slice(1, -1)
        .split('|')
        .map((c) => c.trim().replace(/\\\|/g, '|'))

export const buildDocxBufferFromMarkdown = async (markdown: string): Promise<Buffer> => {
    const lines = markdown.replace(/\r\n/g, '\n').split('\n')
    const children: Array<Paragraph | Table> = []
    let i = 0
    while (i < lines.length) {
        const line = lines[i]
        const trimmed = line.trim()
        if (!trimmed) {
            i++
            continue
        }
        // Fenced code block
        if (trimmed.startsWith('```')) {
            i++
            const codeLines: string[] = []
            while (i < lines.length && !lines[i].trim().startsWith('```')) {
                codeLines.push(lines[i])
                i++
            }
            if (i < lines.length) i++
            for (const cl of codeLines) {
                children.push(
                    new Paragraph({
                        children: [new TextRun({ text: cl || ' ', font: 'Consolas', size: 19 })],
                        shading: { type: ShadingType.CLEAR, fill: 'F8FAFC', color: 'auto' },
                        spacing: { before: 20, after: 20 },
                    }),
                )
            }
            continue
        }
        // Markdown table
        if (isMarkdownTableRow(line) && i + 1 < lines.length && isMarkdownTableSeparator(lines[i + 1])) {
            const headers = parseMarkdownTableRow(line)
            i += 2
            const dataRows: string[][] = []
            while (i < lines.length && isMarkdownTableRow(lines[i])) {
                dataRows.push(parseMarkdownTableRow(lines[i]))
                i++
            }
            const colCount = Math.max(headers.length, ...dataRows.map((r) => r.length), 1)
            const tableBorder = { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' }
            const borders = {
                top: tableBorder,
                bottom: tableBorder,
                left: tableBorder,
                right: tableBorder,
            }
            const makeRow = (cells: string[], isHeader: boolean) => {
                const padded = [...cells]
                while (padded.length < colCount) padded.push('')
                return new TableRow({
                    tableHeader: isHeader,
                    children: padded.map(
                        (text) =>
                            new TableCell({
                                borders,
                                shading: isHeader
                                    ? { type: ShadingType.CLEAR, fill: 'E2E8F0', color: 'auto' }
                                    : undefined,
                                margins: { top: 80, bottom: 80, left: 120, right: 120 },
                                children: [
                                    new Paragraph({
                                        alignment: AlignmentType.LEFT,
                                        children: isHeader
                                            ? [new TextRun({ text, bold: true })]
                                            : parseInlineMarkdownRuns(text),
                                    }),
                                ],
                            }),
                    ),
                })
            }
            children.push(
                new Table({
                    width: { size: 100, type: WidthType.PERCENTAGE },
                    rows: [makeRow(headers, true), ...dataRows.map((r) => makeRow(r, false))],
                }),
            )
            continue
        }
        // Headings
        const hMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed)
        if (hMatch) {
            const level = hMatch[1].length
            const heading =
                level === 1
                    ? HeadingLevel.HEADING_1
                    : level === 2
                      ? HeadingLevel.HEADING_2
                      : level === 3
                        ? HeadingLevel.HEADING_3
                        : HeadingLevel.HEADING_4
            children.push(
                new Paragraph({
                    heading,
                    children: parseInlineMarkdownRuns(hMatch[2].trim()),
                    spacing: { before: 180, after: 80 },
                }),
            )
            i++
            continue
        }
        // Bullet list
        const bulletMatch = /^[-*+]\s+(.+)$/.exec(trimmed)
        if (bulletMatch) {
            children.push(
                new Paragraph({
                    bullet: { level: 0 },
                    children: parseInlineMarkdownRuns(bulletMatch[1].trim()),
                    spacing: { before: 40, after: 40 },
                }),
            )
            i++
            continue
        }
        // Blockquote
        const quoteMatch = /^>\s?(.*)$/.exec(trimmed)
        if (quoteMatch) {
            children.push(
                new Paragraph({
                    indent: { left: 360 },
                    shading: { type: ShadingType.CLEAR, fill: 'F8FAFC', color: 'auto' },
                    children: parseInlineMarkdownRuns(quoteMatch[1].trim()),
                    spacing: { before: 60, after: 60 },
                }),
            )
            i++
            continue
        }
        // Regular paragraph
        children.push(
            new Paragraph({
                children: parseInlineMarkdownRuns(trimmed),
                spacing: { before: 60, after: 80 },
            }),
        )
        i++
    }

    const doc = new Document({
        sections: [
            {
                children: children.length > 0 ? children : [new Paragraph({ children: [new TextRun('')] })],
            },
        ],
    })
    return Buffer.from(await Packer.toBuffer(doc))
}

const parseCsvRows = (raw: string): string[][] => {
    const rows: string[][] = []
    let row: string[] = []
    let field = ''
    let inQuotes = false
    const src = raw.replace(/\r\n/g, '\n')
    for (let i = 0; i < src.length; i++) {
        const ch = src[i]
        if (inQuotes) {
            if (ch === '"' && src[i + 1] === '"') {
                field += '"'
                i++
            } else if (ch === '"') {
                inQuotes = false
            } else {
                field += ch
            }
        } else {
            if (ch === '"') {
                inQuotes = true
            } else if (ch === ',') {
                row.push(field.trim())
                field = ''
            } else if (ch === '\n') {
                row.push(field.trim())
                if (row.some((c) => c.length > 0)) rows.push(row)
                row = []
                field = ''
            } else {
                field += ch
            }
        }
    }
    row.push(field.trim())
    if (row.some((c) => c.length > 0)) rows.push(row)
    return rows
}

type StructuredSheetSpec = {
    name: string
    headers?: unknown[]
    rows: unknown[][]
}

const parseStructuredSheetsInput = (rawContent: string): StructuredSheetSpec[] => {
    const trimmed = rawContent.trim()
    if (!trimmed) {
        return [{ name: 'Sheet1', rows: [] }]
    }
    // 1. Try JSON payload
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
            const parsed = JSON.parse(trimmed)
            if (Array.isArray(parsed)) {
                if (parsed.length > 0 && Array.isArray(parsed[0])) {
                    return [{ name: 'Sheet1', rows: parsed as unknown[][] }]
                }
                if (parsed.length > 0 && typeof parsed[0] === 'object' && parsed[0] !== null) {
                    const headers = Array.from(
                        new Set(parsed.flatMap((obj) => Object.keys(obj as Record<string, unknown>))),
                    )
                    const rows = parsed.map((obj) => headers.map((h) => (obj as Record<string, unknown>)[h] ?? ''))
                    return [{ name: 'Sheet1', headers, rows }]
                }
            } else if (parsed && typeof parsed === 'object') {
                const obj = parsed as Record<string, unknown>
                if (Array.isArray(obj.sheets)) {
                    const sheets: StructuredSheetSpec[] = []
                    for (let idx = 0; idx < obj.sheets.length; idx++) {
                        const s = obj.sheets[idx] as Record<string, unknown>
                        if (!s || typeof s !== 'object') continue
                        const name = String(s.name || `Sheet${idx + 1}`)
                            .replace(/[\\/*?:[\]]/g, '_')
                            .slice(0, 31)
                        const headers = Array.isArray(s.headers) ? s.headers : undefined
                        const rows = Array.isArray(s.rows)
                            ? (s.rows as unknown[]).map((r) => (Array.isArray(r) ? r : [r]))
                            : []
                        sheets.push({ name: name || `Sheet${idx + 1}`, headers, rows })
                    }
                    if (sheets.length > 0) return sheets
                }
                if (Array.isArray(obj.rows)) {
                    const name = String(obj.name || 'Sheet1')
                        .replace(/[\\/*?:[\]]/g, '_')
                        .slice(0, 31)
                    const headers = Array.isArray(obj.headers) ? obj.headers : undefined
                    const rows = (obj.rows as unknown[]).map((r) => (Array.isArray(r) ? r : [r]))
                    return [{ name: name || 'Sheet1', headers, rows }]
                }
            }
        } catch {
            // Fall through to Markdown table / CSV parsing
        }
    }
    // 2. Try Markdown table(s)
    const lines = trimmed.split(/\r?\n/)
    const mdSheets: StructuredSheetSpec[] = []
    let currentTitle = 'Sheet1'
    let idx = 0
    while (idx < lines.length) {
        const heading = /^#+\s+(.+)$/.exec(lines[idx].trim())
        if (heading) {
            currentTitle =
                heading[1]
                    .replace(/[\\/*?:[\]]/g, '_')
                    .trim()
                    .slice(0, 31) || `Sheet${mdSheets.length + 1}`
            idx++
            continue
        }
        if (isMarkdownTableRow(lines[idx]) && idx + 1 < lines.length && isMarkdownTableSeparator(lines[idx + 1])) {
            const headers = parseMarkdownTableRow(lines[idx])
            idx += 2
            const rows: string[][] = []
            while (idx < lines.length && isMarkdownTableRow(lines[idx])) {
                rows.push(parseMarkdownTableRow(lines[idx]))
                idx++
            }
            mdSheets.push({ name: currentTitle, headers, rows })
            currentTitle = `Sheet${mdSheets.length + 1}`
            continue
        }
        idx++
    }
    if (mdSheets.length > 0) return mdSheets

    // 3. Fallback: CSV
    const csvRows = parseCsvRows(trimmed)
    if (csvRows.length === 0) return [{ name: 'Sheet1', rows: [] }]
    return [{ name: 'Sheet1', headers: csvRows[0], rows: csvRows.slice(1) }]
}

export const buildXlsxBufferFromContent = async (rawContent: string): Promise<Buffer> => {
    const specs = parseStructuredSheetsInput(rawContent)
    const wb = new ExcelJS.Workbook()
    wb.creator = 'Hikaria AI Assistant'
    wb.created = new Date()

    const usedNames = new Set<string>()
    for (let sIdx = 0; sIdx < specs.length; sIdx++) {
        const spec = specs[sIdx]
        let sheetName = (spec.name || `Sheet${sIdx + 1}`)
            .replace(/[\\/*?:[\]]/g, '_')
            .trim()
            .slice(0, 31)
        if (!sheetName) sheetName = `Sheet${sIdx + 1}`
        let uniqueName = sheetName
        let suffix = 2
        while (usedNames.has(uniqueName.toLowerCase())) {
            const tag = `_${suffix++}`
            uniqueName = `${sheetName.slice(0, 31 - tag.length)}${tag}`
        }
        usedNames.add(uniqueName.toLowerCase())

        const ws = wb.addWorksheet(uniqueName)
        const allRows: unknown[][] = []
        if (spec.headers && spec.headers.length > 0) {
            allRows.push(spec.headers)
        }
        for (const r of spec.rows) {
            allRows.push(r)
        }

        const colWidths: number[] = []
        allRows.forEach((rowVals, rIdx) => {
            const added = ws.addRow(rowVals.map((v) => (v === null || v === undefined ? '' : v)))
            rowVals.forEach((v, cIdx) => {
                const str = String(v ?? '')
                // Approximate CJK width = 2
                let width = 0
                for (const ch of str) width += ch.charCodeAt(0) > 255 ? 2 : 1
                colWidths[cIdx] = Math.min(48, Math.max(colWidths[cIdx] || 10, width + 3))
            })
            if (rIdx === 0 && spec.headers && spec.headers.length > 0) {
                added.font = { bold: true }
                added.fill = {
                    type: 'pattern',
                    pattern: 'solid',
                    fgColor: { argb: 'FFE2E8F0' },
                }
            }
        })
        colWidths.forEach((w, cIdx) => {
            ws.getColumn(cIdx + 1).width = w
        })
        if (spec.headers && spec.headers.length > 0) {
            ws.views = [{ state: 'frozen', ySplit: 1 }]
        }
    }

    const arrayBuf = await wb.xlsx.writeBuffer()
    return Buffer.from(arrayBuf)
}

const paginateTextLines = (
    fullText: string,
    startLineRaw?: number,
    endLineRaw?: number,
    maxChars = MAX_READ_CHARS_DEFAULT,
): { content: string; totalLines: number; startLine: number; endLine: number; truncated: boolean } => {
    const lines = fullText.replace(/\r\n/g, '\n').split('\n')
    const totalLines = lines.length
    const startLine = Math.min(totalLines, Math.max(1, Math.round(Number(startLineRaw || 1))))
    const defaultEnd = Math.min(totalLines, startLine + MAX_READ_LINES_DEFAULT - 1)
    const requestedEnd =
        endLineRaw !== undefined && Number.isFinite(Number(endLineRaw))
            ? Math.min(totalLines, Math.max(startLine, Math.round(Number(endLineRaw))))
            : defaultEnd

    const out: string[] = []
    let chars = 0
    let actualEnd = startLine - 1
    let truncated = requestedEnd < totalLines

    for (let ln = startLine; ln <= requestedEnd; ln++) {
        const formatted = `${ln}| ${lines[ln - 1]}`
        if (out.length > 0 && chars + formatted.length + 1 > maxChars) {
            truncated = true
            break
        }
        out.push(formatted.length > maxChars ? `${formatted.slice(0, maxChars)}…` : formatted)
        chars += formatted.length + 1
        actualEnd = ln
    }
    return {
        content: out.join('\n'),
        totalLines,
        startLine,
        endLine: Math.max(startLine, actualEnd),
        truncated,
    }
}

export class AiWorkspaceManager {
    private readonly rootDir: string
    private revision = 0
    private downloadTokens = new Map<string, DownloadTokenRecord>()
    private broadcastHandler: ((event: AiWorkspaceUpdateEvent) => void) | null = null

    constructor(rootDir?: string) {
        this.rootDir = path.resolve(rootDir || path.join('data', 'ai_workspace'))
    }

    setBroadcastHandler(handler: ((event: AiWorkspaceUpdateEvent) => void) | null) {
        this.broadcastHandler = handler
    }

    getRootDir(): string {
        return this.rootDir
    }

    private ensureAssistantRoot(assistantId?: string): { aid: string; root: string } {
        const aid = sanitizeWorkspaceAssistantId(assistantId)
        const root = path.resolve(this.rootDir, aid)
        if (!fs.existsSync(root)) {
            fs.mkdirSync(root, { recursive: true })
        }
        return { aid, root }
    }

    private resolveSafePath(
        assistantId: string | undefined,
        rawRelPath: string,
        allowEmpty = false,
    ): { aid: string; root: string; relPath: string; absPath: string } {
        const { aid, root } = this.ensureAssistantRoot(assistantId)
        const relPath = normalizeWorkspaceRelPath(rawRelPath, allowEmpty)
        const absPath = relPath ? path.resolve(root, relPath) : root
        const relativeBack = path.relative(root, absPath)
        if (relativeBack.startsWith('..') || path.isAbsolute(relativeBack)) {
            throw new Error('文件路径越出助手工作区范围')
        }
        // Reject symlinks on any existing path component inside workspace
        if (relPath) {
            let cursor = root
            for (const seg of relPath.split('/')) {
                cursor = path.join(cursor, seg)
                if (fs.existsSync(cursor)) {
                    const st = fs.lstatSync(cursor)
                    if (st.isSymbolicLink()) {
                        throw new Error('工作区禁止访问符号链接')
                    }
                } else {
                    break
                }
            }
        }
        return { aid, root, relPath, absPath }
    }

    private notifyChanged(assistantId: string) {
        this.revision += 1
        this.broadcastHandler?.({
            assistantId,
            revision: this.revision,
            updatedAt: Date.now(),
        })
    }

    private computeQuotaStats(root: string): { totalFiles: number; totalBytes: number } {
        let totalFiles = 0
        let totalBytes = 0
        const walk = (dir: string) => {
            let items: fs.Dirent[]
            try {
                items = fs.readdirSync(dir, { withFileTypes: true })
            } catch {
                return
            }
            for (const item of items) {
                if (item.isSymbolicLink()) continue
                const full = path.join(dir, item.name)
                if (item.isDirectory()) {
                    walk(full)
                } else if (item.isFile()) {
                    totalFiles++
                    try {
                        totalBytes += fs.statSync(full).size
                    } catch {
                        // ignore race
                    }
                }
            }
        }
        walk(root)
        return { totalFiles, totalBytes }
    }

    private assertQuotaAllows(root: string, additionalBytes: number, addingNewFile: boolean) {
        if (additionalBytes > MAX_SINGLE_FILE_BYTES) {
            throw new Error(`单文件大小不能超过 ${Math.round(MAX_SINGLE_FILE_BYTES / (1024 * 1024))} MB`)
        }
        const stats = this.computeQuotaStats(root)
        if (addingNewFile && stats.totalFiles >= MAX_WORKSPACE_FILES) {
            throw new Error(`工作区文件数已达上限（${MAX_WORKSPACE_FILES} 个），请先清理旧文件`)
        }
        if (stats.totalBytes + additionalBytes > MAX_WORKSPACE_BYTES) {
            throw new Error(
                `工作区总容量已达上限（${Math.round(MAX_WORKSPACE_BYTES / (1024 * 1024))} MB），请先清理旧文件`,
            )
        }
    }

    listFiles(assistantId?: string, dirRelPath = ''): AiWorkspaceSummary {
        const { aid, root, absPath } = this.resolveSafePath(assistantId, dirRelPath, true)
        const entries: AiWorkspaceEntry[] = []
        let totalFiles = 0
        let totalBytes = 0

        const walk = (dir: string, relPrefix: string) => {
            if (!fs.existsSync(dir)) return
            let items: fs.Dirent[]
            try {
                items = fs.readdirSync(dir, { withFileTypes: true })
            } catch {
                return
            }
            for (const item of items) {
                if (item.isSymbolicLink()) continue
                if (!relPrefix && item.name === '.tmp') continue
                const full = path.join(dir, item.name)
                const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name
                if (item.isDirectory()) {
                    const st = fs.statSync(full)
                    entries.push({
                        path: rel,
                        name: item.name,
                        kind: 'dir',
                        size: 0,
                        mimeType: 'inode/directory',
                        updatedAt: Math.round(st.mtimeMs),
                        category: 'binary',
                    })
                    walk(full, rel)
                } else if (item.isFile()) {
                    const st = fs.statSync(full)
                    const mimeType = inferMimeTypeFromFileName(item.name)
                    totalFiles++
                    totalBytes += st.size
                    entries.push({
                        path: rel,
                        name: item.name,
                        kind: 'file',
                        size: st.size,
                        mimeType,
                        updatedAt: Math.round(st.mtimeMs),
                        category: detectEntryCategory(item.name, mimeType),
                    })
                }
            }
        }

        const baseRel = normalizeWorkspaceRelPath(dirRelPath, true)
        if (fs.existsSync(absPath) && fs.statSync(absPath).isDirectory()) {
            walk(absPath, baseRel)
        }
        entries.sort((a, b) => {
            if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
            return b.updatedAt - a.updatedAt || a.path.localeCompare(b.path)
        })
        return {
            assistantId: aid,
            totalFiles,
            totalBytes,
            maxBytes: MAX_WORKSPACE_BYTES,
            entries,
        }
    }

    saveUploadedFile(
        assistantId: string | undefined,
        fileName: string,
        bytes: Buffer,
        options?: { targetDir?: string; mimeType?: string },
    ): SyncedAiFileAttachment {
        const cleanName = sanitizeUploadFileName(fileName)
        const targetDir = normalizeWorkspaceRelPath(options?.targetDir || 'inbox', true)
        const { aid, root } = this.ensureAssistantRoot(assistantId)
        this.assertQuotaAllows(root, bytes.length, true)

        const dirAbs = targetDir ? path.resolve(root, targetDir) : root
        if (!fs.existsSync(dirAbs)) {
            fs.mkdirSync(dirAbs, { recursive: true })
        }

        const ext = path.extname(cleanName)
        const stem = ext ? cleanName.slice(0, -ext.length) : cleanName
        let candidateName = cleanName
        let counter = 2
        while (fs.existsSync(path.join(dirAbs, candidateName))) {
            candidateName = `${stem}_${counter++}${ext}`
        }

        const relPath = targetDir ? `${targetDir}/${candidateName}` : candidateName
        const { absPath } = this.resolveSafePath(aid, relPath, false)
        fs.writeFileSync(absPath, bytes)
        this.notifyChanged(aid)

        return {
            path: relPath,
            name: candidateName,
            size: bytes.length,
            mimeType: options?.mimeType?.trim() || inferMimeTypeFromFileName(candidateName),
        }
    }

    getFileMeta(assistantId: string | undefined, rawRelPath: string): SyncedAiFileAttachment {
        const { relPath, absPath } = this.resolveSafePath(assistantId, rawRelPath, false)
        if (!fs.existsSync(absPath)) {
            throw new Error(`文件不存在：${relPath}`)
        }
        const st = fs.statSync(absPath)
        if (!st.isFile()) {
            throw new Error(`路径不是文件：${relPath}`)
        }
        const name = path.basename(relPath)
        return {
            path: relPath,
            name,
            size: st.size,
            mimeType: inferMimeTypeFromFileName(name),
        }
    }

    readRawFile(assistantId: string | undefined, rawRelPath: string): { bytes: Buffer; meta: SyncedAiFileAttachment } {
        const { relPath, absPath } = this.resolveSafePath(assistantId, rawRelPath, false)
        if (!fs.existsSync(absPath)) {
            const err: NodeJS.ErrnoException = new Error(`文件不存在：${relPath}`)
            err.code = 'ENOENT'
            throw err
        }
        const st = fs.statSync(absPath)
        if (!st.isFile()) {
            throw new Error(`路径不是文件：${relPath}`)
        }
        const name = path.basename(relPath)
        return {
            bytes: fs.readFileSync(absPath),
            meta: {
                path: relPath,
                name,
                size: st.size,
                mimeType: inferMimeTypeFromFileName(name),
            },
        }
    }

    private async parseBufferToReadable(params: {
        relPath: string
        fileName: string
        buf: Buffer
        startLine?: number
        endLine?: number
        sheet?: string
        zipEntry?: string
    }): Promise<AiWorkspaceReadResult> {
        const { relPath, fileName, buf, startLine, endLine, sheet, zipEntry } = params
        const ext = path.extname(fileName).toLowerCase()
        const mimeType = inferMimeTypeFromFileName(fileName)
        const category = detectEntryCategory(fileName, mimeType)

        if (ext === '.zip') {
            const zip = await JSZip.loadAsync(buf)
            const entries: Array<{ path: string; isDir: boolean; size: number }> = []
            for (const [entryName, entry] of Object.entries(zip.files)) {
                if (entries.length >= MAX_ZIP_ENTRIES_LIST) break
                const rawAny = entry as unknown as { _data?: { uncompressedSize?: number } }
                const size = Number(rawAny._data?.uncompressedSize || 0)
                entries.push({ path: entryName, isDir: entry.dir, size })
            }
            if (zipEntry && zipEntry.trim()) {
                const targetEntryName = zipEntry.trim().replace(/\\/g, '/').replace(/^\/+/, '')
                const found = zip.file(targetEntryName)
                if (!found) {
                    throw new Error(`ZIP 压缩包内未找到文件：${targetEntryName}`)
                }
                const entryBuf = await found.async('nodebuffer')
                if (entryBuf.length > MAX_ZIP_ENTRY_BYTES) {
                    throw new Error(`ZIP 内文件过大（超过 ${Math.round(MAX_ZIP_ENTRY_BYTES / (1024 * 1024))} MB 限制）`)
                }
                return this.parseBufferToReadable({
                    relPath: `${relPath}!/${targetEntryName}`,
                    fileName: path.basename(targetEntryName),
                    buf: entryBuf,
                    startLine,
                    endLine,
                    sheet,
                })
            }
            const listing = entries
                .map((e) => (e.isDir ? `[DIR]  ${e.path}` : `[FILE] ${e.path} (${e.size} B)`))
                .join('\n')
            const paged = paginateTextLines(listing || '（空 ZIP 压缩包）', startLine, endLine)
            return {
                path: relPath,
                name: fileName,
                size: buf.length,
                mimeType,
                category: 'archive',
                formatNote: `ZIP 压缩包共 ${entries.length} 项；可传 zip_entry 参数读取其中指定文件`,
                zipEntries: entries,
                ...paged,
            }
        }

        if (ext === '.docx') {
            const md = await extractDocxToMarkdown(buf)
            const paged = paginateTextLines(md || '（空 Word 文档）', startLine, endLine)
            return {
                path: relPath,
                name: fileName,
                size: buf.length,
                mimeType,
                category: 'office',
                formatNote: '已从 Word (.docx) 解析正文与表格为 Markdown',
                ...paged,
            }
        }

        if (ext === '.xlsx' || ext === '.xlsm') {
            const parsed = await extractXlsxToMarkdown(buf, sheet)
            const paged = paginateTextLines(parsed.content, startLine, endLine)
            return {
                path: relPath,
                name: fileName,
                size: buf.length,
                mimeType,
                category: 'office',
                formatNote: `Excel 工作簿共 ${parsed.sheets.length} 个工作表：${parsed.sheets.join('、')}`,
                sheets: parsed.sheets,
                activeSheet: parsed.activeSheet,
                ...paged,
            }
        }

        if (ext === '.pptx') {
            const parsed = await extractPptxToMarkdown(buf)
            const paged = paginateTextLines(parsed.content, startLine, endLine)
            return {
                path: relPath,
                name: fileName,
                size: buf.length,
                mimeType,
                category: 'office',
                formatNote: `PowerPoint 共 ${parsed.pageCount} 页幻灯片`,
                pageCount: parsed.pageCount,
                ...paged,
            }
        }

        if (ext === '.pdf') {
            const parsed = await extractPdfToText(buf)
            const paged = paginateTextLines(
                parsed.content || '（未能从 PDF 提取出文字，可能是纯扫描图片型 PDF）',
                startLine,
                endLine,
            )
            return {
                path: relPath,
                name: fileName,
                size: buf.length,
                mimeType,
                category: 'office',
                formatNote: `PDF 文档共 ${parsed.pageCount} 页`,
                pageCount: parsed.pageCount,
                ...paged,
            }
        }

        if (category === 'image') {
            return {
                path: relPath,
                name: fileName,
                size: buf.length,
                mimeType,
                category: 'image',
                formatNote: '图片文件，可调用 workspace_view_image 查看图片视觉内容',
                totalLines: 0,
                startLine: 1,
                endLine: 1,
                truncated: false,
                content: `[图片文件: ${relPath}, ${buf.length} bytes, ${mimeType}；可调用 workspace_view_image 查看画面]`,
            }
        }

        if (isLikelyBinaryBuffer(buf)) {
            return {
                path: relPath,
                name: fileName,
                size: buf.length,
                mimeType,
                category: 'binary',
                formatNote: '二进制文件，无法按纯文本直接读取',
                totalLines: 0,
                startLine: 1,
                endLine: 1,
                truncated: false,
                content: `[二进制文件: ${relPath}, ${buf.length} bytes, ${mimeType}]`,
            }
        }

        const { text, encoding } = decodeTextBufferAuto(buf)
        const paged = paginateTextLines(text, startLine, endLine)
        return {
            path: relPath,
            name: fileName,
            size: buf.length,
            mimeType,
            category: 'text',
            encoding,
            ...paged,
        }
    }

    async readFile(
        assistantId: string | undefined,
        rawRelPath: string,
        options?: { startLine?: number; endLine?: number; sheet?: string; zipEntry?: string },
    ): Promise<AiWorkspaceReadResult> {
        const { relPath, absPath } = this.resolveSafePath(assistantId, rawRelPath, false)
        if (!fs.existsSync(absPath)) {
            throw new Error(`文件不存在：${relPath}`)
        }
        const st = fs.statSync(absPath)
        if (!st.isFile()) {
            throw new Error(`路径不是文件：${relPath}`)
        }
        if (st.size > MAX_SINGLE_FILE_BYTES) {
            throw new Error(`文件过大（${st.size} bytes），超过读取上限`)
        }
        const buf = fs.readFileSync(absPath)
        return this.parseBufferToReadable({
            relPath,
            fileName: path.basename(relPath),
            buf,
            startLine: options?.startLine,
            endLine: options?.endLine,
            sheet: options?.sheet,
            zipEntry: options?.zipEntry,
        })
    }

    async readImageForVision(
        assistantId: string | undefined,
        rawRelPath: string,
        zipEntry?: string,
    ): Promise<{ path: string; name: string; mimeType: string; size: number; base64Data: string }> {
        const MAX_VISION_IMAGE_BYTES = 4 * 1024 * 1024
        const { relPath, absPath } = this.resolveSafePath(assistantId, rawRelPath, false)
        if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
            throw new Error(`文件不存在：${relPath}`)
        }
        let targetName = path.basename(relPath)
        let effectivePath = relPath
        let buf: Buffer
        if (zipEntry && zipEntry.trim() && path.extname(relPath).toLowerCase() === '.zip') {
            const zip = await JSZip.loadAsync(fs.readFileSync(absPath))
            const entryClean = zipEntry.trim().replace(/\\/g, '/').replace(/^\/+/, '')
            const found = zip.file(entryClean)
            if (!found) throw new Error(`ZIP 压缩包内未找到图片：${entryClean}`)
            buf = await found.async('nodebuffer')
            targetName = path.basename(entryClean)
            effectivePath = `${relPath}!/${entryClean}`
        } else {
            buf = fs.readFileSync(absPath)
        }
        if (buf.length === 0) throw new Error(`图片文件为空：${effectivePath}`)
        if (buf.length > MAX_VISION_IMAGE_BYTES) {
            throw new Error(
                `图片体积过大（${Math.round((buf.length / (1024 * 1024)) * 10) / 10} MB，单张视觉查看上限 4 MB）`,
            )
        }
        const ext = path.extname(targetName).toLowerCase()
        let mimeType = inferMimeTypeFromFileName(targetName)
        if (!mimeType.startsWith('image/') || ext === '.svg') {
            // Sniff magic bytes (PNG / JPEG / GIF / WEBP)
            if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
                mimeType = 'image/png'
            } else if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
                mimeType = 'image/jpeg'
            } else if (buf.length >= 4 && buf.slice(0, 4).toString('ascii') === 'GIF8') {
                mimeType = 'image/gif'
            } else if (
                buf.length >= 12 &&
                buf.slice(0, 4).toString('ascii') === 'RIFF' &&
                buf.slice(8, 12).toString('ascii') === 'WEBP'
            ) {
                mimeType = 'image/webp'
            } else {
                throw new Error(`文件不是支持视觉查看的位图图片（PNG/JPEG/WebP/GIF）：${effectivePath}`)
            }
        }
        return {
            path: effectivePath,
            name: targetName,
            mimeType,
            size: buf.length,
            base64Data: buf.toString('base64'),
        }
    }

    async writeFile(
        assistantId: string | undefined,
        rawRelPath: string,
        content: string,
        options?: { encoding?: string; overwrite?: boolean },
    ): Promise<SyncedAiFileAttachment> {
        const { aid, root, relPath, absPath } = this.resolveSafePath(assistantId, rawRelPath, false)
        const exists = fs.existsSync(absPath)
        if (exists && options?.overwrite === false) {
            throw new Error(`目标文件已存在且禁止覆写：${relPath}`)
        }

        const ext = path.extname(relPath).toLowerCase()
        let outBuf: Buffer
        if (ext === '.docx') {
            outBuf = await buildDocxBufferFromMarkdown(content)
        } else if (ext === '.xlsx') {
            outBuf = await buildXlsxBufferFromContent(content)
        } else {
            const enc = (options?.encoding || 'utf-8').trim().toLowerCase()
            if (enc === 'gbk' || enc === 'gb18030') {
                outBuf = iconv.encode(content, 'gb18030')
            } else {
                outBuf = Buffer.from(content, 'utf-8')
            }
        }

        const prevSize = exists && fs.statSync(absPath).isFile() ? fs.statSync(absPath).size : 0
        this.assertQuotaAllows(root, Math.max(0, outBuf.length - prevSize), !exists)

        const parentDir = path.dirname(absPath)
        if (!fs.existsSync(parentDir)) {
            fs.mkdirSync(parentDir, { recursive: true })
        }
        fs.writeFileSync(absPath, outBuf)
        this.notifyChanged(aid)

        const name = path.basename(relPath)
        return {
            path: relPath,
            name,
            size: outBuf.length,
            mimeType: inferMimeTypeFromFileName(name),
        }
    }

    editTextFile(
        assistantId: string | undefined,
        rawRelPath: string,
        oldText: string,
        newText: string,
        replaceAll = false,
    ): { file: SyncedAiFileAttachment; replacements: number } {
        if (!oldText) {
            throw new Error('old_text 不能为空')
        }
        const { aid, root, relPath, absPath } = this.resolveSafePath(assistantId, rawRelPath, false)
        if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
            throw new Error(`文件不存在：${relPath}`)
        }
        const ext = path.extname(relPath).toLowerCase()
        if (OFFICE_EXTENSIONS.has(ext) || ARCHIVE_EXTENSIONS.has(ext)) {
            throw new Error(`二进制办公/压缩文件（${ext}）不支持局部文本替换，请使用 workspace_write_file 重新生成`)
        }
        const rawBuf = fs.readFileSync(absPath)
        if (isLikelyBinaryBuffer(rawBuf)) {
            throw new Error('二进制文件不支持文本局部替换')
        }
        const { text, encoding } = decodeTextBufferAuto(rawBuf)
        // Normalize CRLF for matching if needed while preserving original newline style
        const usesCrlf = text.includes('\r\n')
        const normalizedText = usesCrlf ? text.replace(/\r\n/g, '\n') : text
        const normalizedOld = oldText.replace(/\r\n/g, '\n')
        const normalizedNew = newText.replace(/\r\n/g, '\n')

        let count = 0
        let searchFrom = 0
        while (true) {
            const idx = normalizedText.indexOf(normalizedOld, searchFrom)
            if (idx < 0) break
            count++
            searchFrom = idx + normalizedOld.length
        }
        if (count === 0) {
            throw new Error('未在文件中找到完全匹配的 old_text，请先用 workspace_read_file 确认精确原文')
        }
        if (count > 1 && !replaceAll) {
            throw new Error(`old_text 在文件中匹配到 ${count} 处，请提供更多上下文以唯一匹配，或设置 replace_all=true`)
        }

        const updatedNormalized = replaceAll
            ? normalizedText.split(normalizedOld).join(normalizedNew)
            : normalizedText.replace(normalizedOld, normalizedNew)
        const finalText = usesCrlf ? updatedNormalized.replace(/\n/g, '\r\n') : updatedNormalized
        const outBuf =
            encoding === 'gb18030'
                ? iconv.encode(finalText, 'gb18030')
                : encoding === 'utf-8-bom'
                  ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(finalText, 'utf-8')])
                  : Buffer.from(finalText, 'utf-8')

        this.assertQuotaAllows(root, Math.max(0, outBuf.length - rawBuf.length), false)
        fs.writeFileSync(absPath, outBuf)
        this.notifyChanged(aid)

        const name = path.basename(relPath)
        return {
            file: {
                path: relPath,
                name,
                size: outBuf.length,
                mimeType: inferMimeTypeFromFileName(name),
            },
            replacements: replaceAll ? count : 1,
        }
    }

    async searchFiles(
        assistantId: string | undefined,
        query: string,
        options?: { dir?: string; isRegex?: boolean; limit?: number },
    ): Promise<AiWorkspaceSearchHit[]> {
        const cleanQuery = String(query || '').trim()
        if (!cleanQuery) throw new Error('搜索关键词不能为空')
        const limit = Math.min(60, Math.max(1, Math.round(Number(options?.limit || 30))))
        const regex = options?.isRegex
            ? new RegExp(cleanQuery, 'i')
            : new RegExp(cleanQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')

        const summary = this.listFiles(assistantId, options?.dir || '')
        const hits: AiWorkspaceSearchHit[] = []

        for (const entry of summary.entries) {
            if (hits.length >= limit) break
            if (regex.test(entry.path)) {
                hits.push({
                    path: entry.path,
                    matchType: 'filename',
                    snippet: entry.kind === 'dir' ? `[目录] ${entry.path}` : `[文件] ${entry.path} (${entry.size} B)`,
                })
            }
            if (entry.kind !== 'file' || entry.size > 8 * 1024 * 1024) continue
            if (entry.category !== 'text' && entry.category !== 'office') continue

            try {
                const readRes = await this.readFile(assistantId, entry.path, { startLine: 1, endLine: 2000 })
                const lines = readRes.content.split('\n')
                let fileHitCount = 0
                for (const line of lines) {
                    if (hits.length >= limit || fileHitCount >= 5) break
                    const sepIdx = line.indexOf('| ')
                    const ln = sepIdx > 0 ? Number(line.slice(0, sepIdx)) : undefined
                    const body = sepIdx > 0 ? line.slice(sepIdx + 2) : line
                    if (regex.test(body)) {
                        hits.push({
                            path: entry.path,
                            matchType: 'content',
                            lineNumber: Number.isFinite(ln) ? ln : undefined,
                            snippet: body.trim().slice(0, 180),
                        })
                        fileHitCount++
                    }
                }
            } catch {
                // Skip unreadable files during search
            }
        }
        return hits
    }

    mkdir(assistantId: string | undefined, rawRelPath: string): { path: string } {
        const { aid, relPath, absPath } = this.resolveSafePath(assistantId, rawRelPath, false)
        fs.mkdirSync(absPath, { recursive: true })
        this.notifyChanged(aid)
        return { path: relPath }
    }

    moveOrRename(
        assistantId: string | undefined,
        rawSrcPath: string,
        rawTargetPath: string,
    ): { from: string; to: string } {
        const src = this.resolveSafePath(assistantId, rawSrcPath, false)
        const dst = this.resolveSafePath(assistantId, rawTargetPath, false)
        if (!fs.existsSync(src.absPath)) {
            throw new Error(`源路径不存在：${src.relPath}`)
        }
        if (dst.absPath === src.absPath) {
            return { from: src.relPath, to: dst.relPath }
        }
        if (dst.absPath.startsWith(`${src.absPath}${path.sep}`)) {
            throw new Error('不能把目录移动到自身内部')
        }
        const parentDir = path.dirname(dst.absPath)
        if (!fs.existsSync(parentDir)) {
            fs.mkdirSync(parentDir, { recursive: true })
        }
        fs.renameSync(src.absPath, dst.absPath)
        this.notifyChanged(src.aid)
        return { from: src.relPath, to: dst.relPath }
    }

    copyEntry(
        assistantId: string | undefined,
        rawSrcPath: string,
        rawTargetPath: string,
    ): { from: string; to: string } {
        const src = this.resolveSafePath(assistantId, rawSrcPath, false)
        const dst = this.resolveSafePath(assistantId, rawTargetPath, false)
        if (!fs.existsSync(src.absPath)) {
            throw new Error(`源路径不存在：${src.relPath}`)
        }
        const st = fs.statSync(src.absPath)
        if (st.isFile()) {
            this.assertQuotaAllows(src.root, st.size, !fs.existsSync(dst.absPath))
        }
        const parentDir = path.dirname(dst.absPath)
        if (!fs.existsSync(parentDir)) {
            fs.mkdirSync(parentDir, { recursive: true })
        }
        fs.cpSync(src.absPath, dst.absPath, { recursive: true })
        this.notifyChanged(src.aid)
        return { from: src.relPath, to: dst.relPath }
    }

    deleteEntry(assistantId: string | undefined, rawRelPath: string): { deleted: string } {
        const { aid, relPath, absPath } = this.resolveSafePath(assistantId, rawRelPath, false)
        if (!fs.existsSync(absPath)) {
            throw new Error(`路径不存在：${relPath}`)
        }
        fs.rmSync(absPath, { recursive: true, force: true })
        this.notifyChanged(aid)
        return { deleted: relPath }
    }

    clearWorkspace(assistantId?: string): { clearedFiles: number } {
        const { aid, root } = this.ensureAssistantRoot(assistantId)
        const before = this.computeQuotaStats(root).totalFiles
        for (const item of fs.readdirSync(root)) {
            fs.rmSync(path.join(root, item), { recursive: true, force: true })
        }
        this.notifyChanged(aid)
        return { clearedFiles: before }
    }

    async packZip(
        assistantId: string | undefined,
        rawTargetZipPath: string,
        rawSourcePaths: string[],
    ): Promise<SyncedAiFileAttachment> {
        const normalizedTarget = rawTargetZipPath.toLowerCase().endsWith('.zip')
            ? rawTargetZipPath
            : `${rawTargetZipPath}.zip`
        const dst = this.resolveSafePath(assistantId, normalizedTarget, false)
        const sources = rawSourcePaths.filter((p) => typeof p === 'string' && p.trim().length > 0)
        if (sources.length === 0) {
            throw new Error('打包 ZIP 至少需要指定一个源文件或目录')
        }

        const zip = new JSZip()
        let addedFiles = 0
        const addRecursive = (abs: string, zipRel: string) => {
            const st = fs.lstatSync(abs)
            if (st.isSymbolicLink()) return
            if (st.isDirectory()) {
                for (const child of fs.readdirSync(abs)) {
                    const childAbs = path.join(abs, child)
                    const childZip = zipRel ? `${zipRel}/${child}` : child
                    addRecursive(childAbs, childZip)
                }
            } else if (st.isFile()) {
                if (abs === dst.absPath) return
                zip.file(zipRel, fs.readFileSync(abs))
                addedFiles++
            }
        }

        for (const rawSrc of sources) {
            const src = this.resolveSafePath(assistantId, rawSrc, true)
            if (!fs.existsSync(src.absPath)) {
                throw new Error(`打包源路径不存在：${src.relPath || '.'}`)
            }
            const st = fs.statSync(src.absPath)
            if (st.isDirectory()) {
                const baseZip = src.relPath ? path.basename(src.relPath) : ''
                addRecursive(src.absPath, baseZip)
            } else if (st.isFile()) {
                addRecursive(src.absPath, path.basename(src.relPath))
            }
        }
        if (addedFiles === 0) {
            throw new Error('没有可打包的文件')
        }

        const zipBuf = await zip.generateAsync({
            type: 'nodebuffer',
            compression: 'DEFLATE',
            compressionOptions: { level: 6 },
        })
        const prevSize =
            fs.existsSync(dst.absPath) && fs.statSync(dst.absPath).isFile() ? fs.statSync(dst.absPath).size : 0
        this.assertQuotaAllows(dst.root, Math.max(0, zipBuf.length - prevSize), !fs.existsSync(dst.absPath))

        const parentDir = path.dirname(dst.absPath)
        if (!fs.existsSync(parentDir)) {
            fs.mkdirSync(parentDir, { recursive: true })
        }
        fs.writeFileSync(dst.absPath, zipBuf)
        this.notifyChanged(dst.aid)

        const name = path.basename(dst.relPath)
        return {
            path: dst.relPath,
            name,
            size: zipBuf.length,
            mimeType: 'application/zip',
        }
    }

    private pruneExpiredDownloadTokens(now: number) {
        for (const [token, rec] of this.downloadTokens.entries()) {
            if (rec.expiresAt <= now) {
                this.downloadTokens.delete(token)
            }
        }
    }

    createDownloadToken(
        assistantId: string | undefined,
        rawRelPath: string,
    ): { token: string; meta: SyncedAiFileAttachment; downloadPath: string } {
        const { aid, relPath } = this.resolveSafePath(assistantId, rawRelPath, false)
        const meta = this.getFileMeta(aid, relPath)
        const now = Date.now()
        this.pruneExpiredDownloadTokens(now)
        const token = crypto.randomBytes(24).toString('hex')
        this.downloadTokens.set(token, {
            assistantId: aid,
            relPath,
            expiresAt: now + DOWNLOAD_TOKEN_TTL_MS,
        })
        const encodedName = encodeURIComponent(meta.name)
        return {
            token,
            meta,
            downloadPath: `/api/ai-workspace/download/${token}/${encodedName}`,
        }
    }

    ensureWorkspaceDirForExec(
        assistantId: string | undefined,
        rawCwdRelPath = '',
    ): { aid: string; root: string; relCwd: string; absCwd: string } {
        const { aid, root, relPath, absPath } = this.resolveSafePath(assistantId, rawCwdRelPath, true)
        if (!fs.existsSync(absPath)) {
            if (!relPath) {
                fs.mkdirSync(absPath, { recursive: true })
            } else {
                throw new Error(`工作区子目录不存在：${relPath}`)
            }
        }
        const st = fs.lstatSync(absPath)
        if (st.isSymbolicLink() || !st.isDirectory()) {
            throw new Error(`目标工作目录无效：${relPath || '.'}`)
        }
        return { aid, root, relCwd: relPath, absCwd: absPath }
    }

    pruneSymlinksAndRefresh(assistantId?: string): {
        removedSymlinks: number
        totalFiles: number
        totalBytes: number
        quotaExceeded: boolean
    } {
        const { aid, root } = this.ensureAssistantRoot(assistantId)
        let removedSymlinks = 0
        const walkPrune = (dir: string) => {
            let items: fs.Dirent[]
            try {
                items = fs.readdirSync(dir, { withFileTypes: true })
            } catch {
                return
            }
            for (const item of items) {
                const full = path.join(dir, item.name)
                if (item.isSymbolicLink()) {
                    try {
                        fs.unlinkSync(full)
                        removedSymlinks++
                    } catch {
                        // ignore
                    }
                    continue
                }
                if (item.isDirectory()) {
                    walkPrune(full)
                }
            }
        }
        walkPrune(root)
        const stats = this.computeQuotaStats(root)
        this.notifyChanged(aid)
        return {
            removedSymlinks,
            totalFiles: stats.totalFiles,
            totalBytes: stats.totalBytes,
            quotaExceeded: stats.totalFiles > MAX_WORKSPACE_FILES || stats.totalBytes > MAX_WORKSPACE_BYTES,
        }
    }

    resolveDownloadToken(token: string): { bytes: Buffer; meta: SyncedAiFileAttachment } | null {
        if (!token) return null
        const now = Date.now()
        this.pruneExpiredDownloadTokens(now)
        const rec = this.downloadTokens.get(token)
        if (!rec || rec.expiresAt <= now) return null
        return this.readRawFile(rec.assistantId, rec.relPath)
    }
}

let singletonManager: AiWorkspaceManager | null = null
let singletonDir: string | null = null

export const getAiWorkspaceManager = (rootDir?: string): AiWorkspaceManager => {
    const resolved = path.resolve(rootDir || path.join('data', 'ai_workspace'))
    if (!singletonManager || singletonDir !== resolved) {
        singletonManager = new AiWorkspaceManager(resolved)
        singletonDir = resolved
    }
    return singletonManager
}

export const resetAiWorkspaceManager = () => {
    singletonManager?.setBroadcastHandler(null)
    singletonManager = null
    singletonDir = null
}
