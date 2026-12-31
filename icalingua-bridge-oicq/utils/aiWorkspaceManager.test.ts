import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import os from 'os'
import path from 'path'
import iconv from 'iconv-lite'
import JSZip from 'jszip'
import { AiWorkspaceManager } from './aiWorkspaceManager'
import { AiWorkspaceTerminal, resetAiWorkspaceTerminal, validateWorkspaceCommand } from './aiWorkspaceTerminal'
import { AiAssistantSyncManager } from './aiAssistantSyncManager'
import { AiConfigManager } from './aiConfigManager'
import { AiAssistantRuntime } from './aiAssistantRuntime'
import type { LlmAgentTurnResult } from './aiLlmClient'

/**
 * Build a minimal, standards-compliant single-page PDF containing plain ASCII text.
 */
const buildMinimalPdfBuffer = (text: string): Buffer => {
    const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
    const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET\n`
    const objects = [
        '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
        '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
        '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
        `4 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}endstream\nendobj\n`,
        '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    ]
    let out = '%PDF-1.4\n'
    const offsets: number[] = [0]
    for (const obj of objects) {
        offsets.push(Buffer.byteLength(out, 'utf8'))
        out += obj
    }
    const xrefOffset = Buffer.byteLength(out, 'utf8')
    out += `xref\n0 ${objects.length + 1}\n`
    out += '0000000000 65535 f \n'
    for (let i = 1; i < offsets.length; i++) {
        out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
    }
    out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
    return Buffer.from(out, 'utf8')
}

const waitUntil = async (predicate: () => boolean, timeoutMs = 3000) => {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
        if (predicate()) return
        await new Promise((r) => setTimeout(r, 15))
    }
    throw new Error('Timed out waiting for condition')
}

test('AiWorkspaceManager enforces strict sandbox paths and rejects escapes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hikaria-ws-sec-'))
    try {
        const ws = new AiWorkspaceManager(tmpDir)
        await assert.rejects(() => ws.writeFile('primary', '../outside.txt', 'nope'), /禁止/)
        await assert.rejects(() => ws.writeFile('primary', 'a/../../outside.txt', 'nope'), /禁止/)
        await assert.rejects(() => ws.writeFile('primary', '/etc/passwd', 'nope'), /绝对路径/)
        await assert.rejects(() => ws.writeFile('primary', 'C:/Windows/win.ini', 'nope'), /绝对路径/)
        assert.throws(() => ws.deleteEntry('primary', ''), /不能为空/)

        // Upload collision deduplication
        const f1 = ws.saveUploadedFile('primary', 'notes.txt', Buffer.from('hello 1', 'utf8'))
        const f2 = ws.saveUploadedFile('primary', 'notes.txt', Buffer.from('hello 2', 'utf8'))
        assert.equal(f1.path, 'inbox/notes.txt')
        assert.equal(f2.path, 'inbox/notes_2.txt')

        // Separate assistantId gets its own isolated workspace
        ws.saveUploadedFile('secondary', 'secret.txt', Buffer.from('other', 'utf8'))
        const primaryList = ws.listFiles('primary')
        assert.equal(
            primaryList.entries.some((e) => e.name === 'secret.txt'),
            false,
        )
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('AiWorkspaceManager handles UTF-8 & GBK text reading, line pagination, and exact search-replace edits', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hikaria-ws-txt-'))
    try {
        const ws = new AiWorkspaceManager(tmpDir)
        const gbkContent = '项目周报\n第一条：完成沙盒工作区\n第二条：支持多种文档格式\n'
        const gbkBuf = iconv.encode(gbkContent, 'gb18030')
        const saved = ws.saveUploadedFile('primary', 'report_gbk.txt', gbkBuf)

        const readRes = await ws.readFile('primary', saved.path, { startLine: 1, endLine: 2 })
        assert.equal(readRes.encoding, 'gb18030')
        assert.equal(readRes.totalLines, 4)
        assert.equal(readRes.truncated, true)
        assert.match(readRes.content, /1\| 项目周报/)
        assert.match(readRes.content, /2\| 第一条：完成沙盒工作区/)

        const edited = ws.editTextFile('primary', saved.path, '完成沙盒工作区', '上线云端沙盒工作区')
        assert.equal(edited.replacements, 1)
        const after = await ws.readFile('primary', saved.path)
        assert.equal(after.encoding, 'gb18030')
        assert.match(after.content, /上线云端沙盒工作区/)
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('AiWorkspaceManager round-trips DOCX, XLSX, PPTX, PDF, and ZIP archives', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hikaria-ws-office-'))
    try {
        const ws = new AiWorkspaceManager(tmpDir)

        // 1. Markdown -> DOCX -> read DOCX
        const md = [
            '# 季度整理报告',
            '',
            '核心结论：**整体进度符合预期**。',
            '',
            '- 完成了文件读写工具',
            '- 支持跨端下载与转发',
            '',
            '| 模块 | 状态 |',
            '| --- | --- |',
            '| Bifröst | 已就绪 |',
            '| Hikaria | 已适配 |',
        ].join('\n')
        const docxMeta = await ws.writeFile('primary', 'output/summary.docx', md)
        assert.ok(docxMeta.size > 500)
        const docxRead = await ws.readFile('primary', 'output/summary.docx')
        assert.equal(docxRead.category, 'office')
        assert.match(docxRead.content, /季度整理报告/)
        assert.match(docxRead.content, /整体进度符合预期/)
        assert.match(docxRead.content, /Bifröst/)
        assert.match(docxRead.content, /Hikaria/)

        // 2. JSON -> XLSX -> read XLSX
        const xlsxJson = JSON.stringify({
            sheets: [
                {
                    name: '任务清单',
                    headers: ['编号', '事项', '进度'],
                    rows: [
                        [1, '接入 Word 解析', '完成'],
                        [2, '接入 Excel 生成', '完成'],
                    ],
                },
                {
                    name: '备注',
                    headers: ['说明'],
                    rows: [['所有操作均限制在沙盒工作区内']],
                },
            ],
        })
        const xlsxMeta = await ws.writeFile('primary', 'output/tasks.xlsx', xlsxJson)
        assert.ok(xlsxMeta.size > 500)
        const xlsxRead = await ws.readFile('primary', 'output/tasks.xlsx', { sheet: '备注' })
        assert.deepEqual(xlsxRead.sheets, ['任务清单', '备注'])
        assert.equal(xlsxRead.activeSheet, '备注')
        assert.match(xlsxRead.content, /所有操作均限制在沙盒工作区内/)

        // 3. Minimal PPTX -> read PPTX
        const pptZip = new JSZip()
        pptZip.file(
            'ppt/slides/slide1.xml',
            '<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Hikaria AI 演示</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
        )
        pptZip.file(
            'ppt/notesSlides/notesSlide1.xml',
            '<?xml version="1.0" encoding="UTF-8"?><p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>演讲者备注：强调安全性</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>',
        )
        const pptBuf = await pptZip.generateAsync({ type: 'nodebuffer' })
        const pptSaved = ws.saveUploadedFile('primary', 'deck.pptx', pptBuf)
        const pptRead = await ws.readFile('primary', pptSaved.path)
        assert.equal(pptRead.pageCount, 1)
        assert.match(pptRead.content, /Hikaria AI 演示/)
        assert.match(pptRead.content, /强调安全性/)

        // 4. Minimal PDF -> read PDF
        const pdfBuf = buildMinimalPdfBuffer('Hello Hikaria PDF Workspace')
        const pdfSaved = ws.saveUploadedFile('primary', 'sample.pdf', pdfBuf)
        const pdfRead = await ws.readFile('primary', pdfSaved.path)
        assert.equal(pdfRead.category, 'office')
        assert.ok((pdfRead.pageCount || 0) >= 1)
        assert.match(pdfRead.content, /Hello Hikaria PDF Workspace/)

        // 5. ZIP pack + list + inner DOCX read
        const zipMeta = await ws.packZip('primary', 'output/bundle.zip', ['output/summary.docx', 'output/tasks.xlsx'])
        assert.equal(zipMeta.mimeType, 'application/zip')
        const zipList = await ws.readFile('primary', 'output/bundle.zip')
        assert.equal(zipList.category, 'archive')
        assert.ok(zipList.zipEntries?.some((e) => e.path === 'summary.docx'))
        const zipInner = await ws.readFile('primary', 'output/bundle.zip', { zipEntry: 'summary.docx' })
        assert.match(zipInner.content, /季度整理报告/)

        // 6. Search across office + download token
        const hits = await ws.searchFiles('primary', '季度整理报告')
        assert.ok(hits.some((h) => h.path === 'output/summary.docx' && h.matchType === 'content'))

        const tokenInfo = ws.createDownloadToken('primary', 'output/bundle.zip')
        assert.match(tokenInfo.downloadPath, /^\/api\/ai-workspace\/download\//)
        const resolved = ws.resolveDownloadToken(tokenInfo.token)
        assert.ok(resolved)
        assert.equal(resolved!.meta.name, 'bundle.zip')
        assert.equal(resolved!.bytes.length, zipMeta.size)
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('AiAssistantRuntime executes sandboxed workspace tools and attaches sent files to reply', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hikaria-ws-rt-'))
    try {
        const syncMgr = new AiAssistantSyncManager(path.join(tmpDir, 'ai_assistant.json'))
        const cfgMgr = new AiConfigManager(path.join(tmpDir, 'ai_config.json'))
        const wsMgr = new AiWorkspaceManager(path.join(tmpDir, 'workspace'))
        cfgMgr.saveConfig({
            version: 2,
            profiles: [
                {
                    id: 'main',
                    name: 'TestModel',
                    config: {
                        apiFormat: 'openai_compatible',
                        baseUrl: 'https://api.example.com/v1',
                        apiKey: 'sk-1',
                        model: 'test-model',
                    },
                },
            ],
            slots: { chatProfileId: 'main' },
        })

        const uploaded = wsMgr.saveUploadedFile(
            'primary',
            'raw_notes.txt',
            Buffer.from('待办1：整理文档\n待办2：输出表格', 'utf8'),
        )

        let step = 0
        const mockRunner = async (req: {
            turns: unknown[]
            tools?: Array<{ name: string }>
        }): Promise<LlmAgentTurnResult> => {
            step++
            assert.ok(req.tools?.some((t) => t.name === 'workspace_read_file'))
            if (step === 1) {
                return {
                    text: '',
                    reasoningText: '',
                    toolCalls: [
                        {
                            id: 'call_read',
                            name: 'workspace_read_file',
                            argumentsJson: JSON.stringify({ path: uploaded.path }),
                        },
                    ],
                    inputTokens: 120,
                    outputTokens: 30,
                    durationMs: 40,
                    generationDurationMs: 25,
                }
            }
            if (step === 2) {
                return {
                    text: '',
                    reasoningText: '',
                    toolCalls: [
                        {
                            id: 'call_write',
                            name: 'workspace_write_file',
                            argumentsJson: JSON.stringify({
                                path: 'output/organized.docx',
                                content: '# 整理结果\n\n- 待办1：整理文档\n- 待办2：输出表格',
                            }),
                        },
                        {
                            id: 'call_send',
                            name: 'workspace_send_file',
                            argumentsJson: JSON.stringify({ path: 'output/organized.docx' }),
                        },
                    ],
                    inputTokens: 180,
                    outputTokens: 60,
                    durationMs: 60,
                    generationDurationMs: 45,
                }
            }
            return {
                text: '已经为你整理完成并导出为 Word 文档 `organized.docx`，点击下方文件卡片即可下载。',
                reasoningText: '',
                toolCalls: [],
                inputTokens: 200,
                outputTokens: 40,
                durationMs: 30,
                generationDurationMs: 20,
            }
        }

        const runtime = new AiAssistantRuntime(syncMgr, cfgMgr, mockRunner as any, wsMgr)
        runtime.setHandlers({
            getStorage: () => null, // Workspace tools must work even without QQ storage!
            emitToAll: () => {},
        })

        const sendRes = runtime.sendMessage({
            text: '帮我把这个文件整理成 Word 发给我',
            files: [uploaded],
        })
        assert.equal(sendRes.ok, true)

        await waitUntil(() => !runtime.getRuntimeState().generating && runtime.getMessages().length >= 2)
        const msgs = runtime.getMessages()
        const userMsg = msgs.find((m) => m.role === 'user')!
        const assistantMsg = msgs.find((m) => m.role === 'assistant')!

        assert.equal(userMsg.fileAttachments.length, 1)
        assert.equal(userMsg.fileAttachments[0].path, 'inbox/raw_notes.txt')
        assert.equal(assistantMsg.fileAttachments.length, 1)
        assert.equal(assistantMsg.fileAttachments[0].path, 'output/organized.docx')
        assert.equal(assistantMsg.fileAttachments[0].name, 'organized.docx')
        assert.equal(assistantMsg.toolTraces.length, 3)
        assert.ok(assistantMsg.toolTraces.every((t) => t.status === 'done'))
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('AiAssistantRuntime supports image-only/multimodal chat, multi-turn image memory, and workspace_view_image', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hikaria-ws-vis-'))
    try {
        const syncMgr = new AiAssistantSyncManager(path.join(tmpDir, 'ai_assistant.json'))
        const cfgMgr = new AiConfigManager(path.join(tmpDir, 'ai_config.json'))
        const wsMgr = new AiWorkspaceManager(path.join(tmpDir, 'workspace'))
        cfgMgr.saveConfig({
            version: 2,
            profiles: [
                {
                    id: 'main',
                    name: 'VisionModel',
                    config: {
                        apiFormat: 'openai_compatible',
                        baseUrl: 'https://api.example.com/v1',
                        apiKey: 'sk-1',
                        model: 'gpt-4o',
                    },
                },
            ],
            slots: { chatProfileId: 'main' },
        })

        // 1x1 valid PNG
        const pngBuf = Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
            'base64',
        )
        const savedImg = wsMgr.saveUploadedFile('primary', 'chart.png', pngBuf)

        const seenTurnImages: number[] = []
        let callIdx = 0
        const mockRunner = async (req: {
            turns: Array<{ role: string; text?: string; images?: unknown[] }>
        }): Promise<LlmAgentTurnResult> => {
            callIdx++
            const imgTotal = req.turns.reduce((acc, t) => acc + (t.images?.length || 0), 0)
            seenTurnImages.push(imgTotal)
            if (callIdx === 1) {
                return {
                    text: '这是一张 1x1 像素的测试图片。',
                    reasoningText: '',
                    toolCalls: [],
                    inputTokens: 100,
                    outputTokens: 20,
                    durationMs: 20,
                    generationDurationMs: 15,
                }
            }
            if (callIdx === 2) {
                // Follow-up turn should still include the previous image from history, and invoke workspace_view_image
                return {
                    text: '',
                    reasoningText: '',
                    toolCalls: [
                        {
                            id: 'call_view',
                            name: 'workspace_view_image',
                            argumentsJson: JSON.stringify({ path: savedImg.path }),
                        },
                    ],
                    inputTokens: 120,
                    outputTokens: 20,
                    durationMs: 20,
                    generationDurationMs: 15,
                }
            }
            return {
                text: '已结合上一轮图片和工作区图片完成分析。',
                reasoningText: '',
                toolCalls: [],
                inputTokens: 150,
                outputTokens: 25,
                durationMs: 20,
                generationDurationMs: 15,
            }
        }

        const runtime = new AiAssistantRuntime(syncMgr, cfgMgr, mockRunner as any, wsMgr)
        runtime.setHandlers({ getStorage: () => null, emitToAll: () => {} })

        // Turn 1: image-only message
        const r1 = runtime.sendMessage({
            text: '',
            images: [
                {
                    label: 'photo.png',
                    mimeType: 'image/png',
                    base64Data: pngBuf.toString('base64'),
                    width: 800,
                    height: 600,
                },
            ],
        })
        assert.equal(r1.ok, true)
        await waitUntil(() => !runtime.getRuntimeState().generating && runtime.getMessages().length >= 2)
        const firstUser = runtime.getMessages().find((m) => m.role === 'user')!
        assert.equal(firstUser.content, '')
        assert.equal(firstUser.imagePreviews.length, 1)
        assert.equal(firstUser.imagePreviews[0].width, 800)
        assert.equal(firstUser.imagePreviews[0].height, 600)

        // Turn 2: text follow-up referencing previous image + workspace_view_image
        const r2 = runtime.sendMessage({ text: '再看看工作区里的 chart.png 和刚才那张图对比一下' })
        assert.equal(r2.ok, true)
        await waitUntil(() => !runtime.getRuntimeState().generating && runtime.getMessages().length >= 4)

        // Call 1 saw 1 image (direct); Call 2 saw 1 image (multi-turn history memory); Call 3 saw 2 images (history + workspace_view_image)!
        assert.deepEqual(seenTurnImages, [1, 1, 2])
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test('AiWorkspaceTerminal enforces sandbox guards, strips env secrets, and runs chained workspace commands', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hikaria-ws-term-'))
    const prevSecret = process.env.HIKARIA_TEST_SECRET_TOKEN
    process.env.HIKARIA_TEST_SECRET_TOKEN = 'super-secret-value-123'
    try {
        const wsMgr = new AiWorkspaceManager(path.join(tmpDir, 'workspace'))
        const term = new AiWorkspaceTerminal(wsMgr)
        const wsRoot = wsMgr.ensureWorkspaceDirForExec('primary', '').root

        // Dangerous / escape commands must be rejected statically
        assert.throws(() =>
            validateWorkspaceCommand('cat /app/data/ai_config.json', { workspaceRoot: wsRoot, relCwd: '' }),
        )
        assert.throws(() => validateWorkspaceCommand('cat ../../secret.txt', { workspaceRoot: wsRoot, relCwd: '' }))
        assert.throws(() => validateWorkspaceCommand('rm -rf /', { workspaceRoot: wsRoot, relCwd: '' }))
        assert.throws(() => validateWorkspaceCommand('cat /proc/1/environ', { workspaceRoot: wsRoot, relCwd: '' }))

        // Chained command creates output file and must not leak host process.env secrets
        const rec = await term.exec({
            assistantId: 'primary',
            command:
                'mkdir -p output && echo "hello-terminal" > output/greeting.txt && node -e "console.log(process.env.HIKARIA_TEST_SECRET_TOKEN || \'CLEAN_ENV\')"',
            source: 'assistant',
        })
        assert.equal(rec.status, 'done')
        assert.equal(rec.exitCode, 0)
        assert.match(rec.stdout, /CLEAN_ENV/)
        assert.doesNotMatch(rec.stdout, /super-secret-value-123/)

        // Output file is visible in workspace and hidden .tmp scratch dir is excluded from listFiles
        const summary = wsMgr.listFiles('primary')
        assert.ok(summary.entries.some((e) => e.path === 'output/greeting.txt'))
        assert.ok(!summary.entries.some((e) => e.name === '.tmp'))
        assert.equal(term.getState('primary').records.length, 1)

        // End-to-end runtime invokes workspace_exec and sends the generated file
        resetAiWorkspaceTerminal()
        const syncMgr = new AiAssistantSyncManager(path.join(tmpDir, 'ai_assistant.json'))
        const cfgMgr = new AiConfigManager(path.join(tmpDir, 'ai_config.json'))
        cfgMgr.saveConfig({
            version: 2,
            profiles: [
                {
                    id: 'main',
                    name: 'TestModel',
                    config: {
                        apiFormat: 'openai_compatible',
                        baseUrl: 'https://api.example.com/v1',
                        apiKey: 'sk-1',
                        model: 'gpt-4o-mini',
                    },
                },
            ],
            slots: { chatProfileId: 'main' },
        })
        let step = 0
        const mockRunner = async (): Promise<LlmAgentTurnResult> => {
            step++
            if (step === 1) {
                return {
                    text: '',
                    reasoningText: '',
                    toolCalls: [
                        {
                            id: 'call_exec',
                            name: 'workspace_exec',
                            argumentsJson: JSON.stringify({
                                command:
                                    'mkdir -p output && echo "sum=42" > output/result.txt && cat output/result.txt',
                            }),
                        },
                    ],
                    inputTokens: 100,
                    outputTokens: 20,
                    durationMs: 15,
                    generationDurationMs: 10,
                }
            }
            if (step === 2) {
                return {
                    text: '',
                    reasoningText: '',
                    toolCalls: [
                        {
                            id: 'call_send',
                            name: 'workspace_send_file',
                            argumentsJson: JSON.stringify({ path: 'output/result.txt' }),
                        },
                    ],
                    inputTokens: 120,
                    outputTokens: 15,
                    durationMs: 15,
                    generationDurationMs: 10,
                }
            }
            return {
                text: '已通过终端执行计算并生成 `output/result.txt` 发送给你。',
                reasoningText: '',
                toolCalls: [],
                inputTokens: 140,
                outputTokens: 20,
                durationMs: 15,
                generationDurationMs: 10,
            }
        }
        const runtime = new AiAssistantRuntime(syncMgr, cfgMgr, mockRunner as any, wsMgr)
        runtime.setHandlers({ getStorage: () => null, emitToAll: () => {} })
        const sent = runtime.sendMessage({ text: '帮我用终端生成结果文件' })
        assert.equal(sent.ok, true)
        await waitUntil(() => !runtime.getRuntimeState().generating && runtime.getMessages().length >= 2)

        const assistantMsg = runtime.getMessages().find((m) => m.role === 'assistant')!
        assert.equal(assistantMsg.fileAttachments.length, 1)
        assert.equal(assistantMsg.fileAttachments[0].path, 'output/result.txt')
        assert.ok(assistantMsg.toolTraces.some((t) => t.toolName === 'workspace_exec' && t.status === 'done'))
    } finally {
        resetAiWorkspaceTerminal()
        if (prevSecret === undefined) delete process.env.HIKARIA_TEST_SECRET_TOKEN
        else process.env.HIKARIA_TEST_SECRET_TOKEN = prevSecret
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})
