export interface GeneralGrayTipPayload {
    busiType: number
    busiId: number
    ctrlFlag: number
    c2cType: number
    serviceType: number
    templId: number
    params: Record<string, string>
    content: string
    random: number
    tipsSeqId: string
    pbReservText: string
}

export interface FriendGrayTipEventData {
    post_type?: 'notice'
    notice_type?: 'friend'
    sub_type?: 'gray_tip'
    user_id: number
    time: number
    content: string
    raw_content: string
    busi_type: number
    busi_id: number
    templ_id: number
    params: Record<string, string>
    tips_seq_id: string
    random: number
    pb_reserv_text?: string
    uid_uin_map?: Record<string, number>
}

export interface GrayTipRenderOptions {
    selfUin?: number
    selfUid?: string
    peerUin?: number
    peerUid?: string
    peerName?: string
    resolveUinName?: (uin: number, fallbackName?: string) => string | undefined
    resolveUidToUin?: (uid: string) => number | undefined
}

export interface HandleOicqSsoGrayTipDeps {
    pb?: { decode: (buf: Buffer) => any }
    jce?: { decode: (buf: Buffer) => any; decodeNested: (buf: Buffer) => any }
    uid2uin?: (this: any, uid: string) => Promise<number>
}

const decodeProtoString = (raw: any): string => {
    if (raw == null) return ''
    if (Buffer.isBuffer(raw)) return raw.toString('utf8')
    if (typeof raw?.toBuffer === 'function') {
        try {
            return Buffer.from(raw.toBuffer()).toString('utf8')
        } catch {
            // fall through
        }
    }
    return String(raw)
}

const toProtoBuffer = (raw: any): Buffer | null => {
    if (!raw) return null
    if (Buffer.isBuffer(raw)) return raw
    if (raw instanceof Uint8Array) return Buffer.from(raw)
    if (typeof raw?.toBuffer === 'function') {
        try {
            const buf = raw.toBuffer()
            return Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
        } catch {
            return null
        }
    }
    return null
}

const toNonNegativeInt = (raw: any): number => {
    if (raw === undefined || raw === null) return 0
    if (typeof raw === 'bigint') {
        return raw >= 0n && raw <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(raw) : 0
    }
    if (typeof raw === 'number') {
        return Number.isSafeInteger(raw) && raw >= 0 ? raw : 0
    }
    const str = decodeProtoString(raw).trim()
    if (!str || !/^\d+$/.test(str)) return 0
    const n = Number(str)
    return Number.isSafeInteger(n) && n >= 0 ? n : 0
}

const decodeUint64String = (raw: any): string => {
    if (raw === undefined || raw === null) return ''
    if (typeof raw === 'bigint') return raw > 0n ? raw.toString() : ''
    if (typeof raw === 'number') {
        return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw).toString() : ''
    }
    const str = decodeProtoString(raw).trim()
    return /^\d+$/.test(str) && str !== '0' ? str : ''
}

const parsePositiveUin = (raw: unknown): number => {
    if (typeof raw === 'number') {
        return Number.isSafeInteger(raw) && raw >= 10000 ? raw : 0
    }
    if (typeof raw === 'bigint') {
        return raw >= 10000n && raw <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(raw) : 0
    }
    if (typeof raw === 'string') {
        const trimmed = raw.trim()
        if (/^\d{5,15}$/.test(trimmed)) {
            const n = Number(trimmed)
            if (Number.isSafeInteger(n) && n >= 10000) return n
        }
    }
    return 0
}

const isNtUid = (raw: unknown): raw is string => {
    return typeof raw === 'string' && /^u_[A-Za-z0-9_-]{6,}$/.test(raw.trim())
}

const looksLikeStructuredGrayTipText = (text: string): boolean => {
    const trimmed = text.trim()
    if (!trimmed) return false
    if (/^<\s*gtip\b/i.test(trimmed) || /^&lt;\s*gtip\b/i.test(trimmed)) return true
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
            const parsed = JSON.parse(trimmed)
            if (
                parsed &&
                typeof parsed === 'object' &&
                (Array.isArray(parsed.items) || typeof parsed.gray_tip === 'string')
            ) {
                return true
            }
        } catch {
            return false
        }
    }
    return false
}

export const parseGeneralGrayTip = (data: any): GeneralGrayTipPayload | null => {
    if (!data || typeof data !== 'object') return null
    const params: Record<string, string> = {}
    const rawParams = data[7] == null ? [] : Array.isArray(data[7]) ? data[7] : [data[7]]
    for (const entry of rawParams) {
        if (!entry || typeof entry !== 'object') continue
        const name = decodeProtoString(entry[1]).trim()
        if (!name) continue
        const value = decodeProtoString(entry[2])
        if (!(name in params) || value) {
            params[name] = value
        }
    }
    const content = decodeProtoString(data[8])
    let pbReservText = ''
    if (!content.trim() && data[11] != null) {
        const candidate = decodeProtoString(data[11])
        if (looksLikeStructuredGrayTipText(candidate)) {
            pbReservText = candidate
        }
    }
    return {
        busiType: toNonNegativeInt(data[1]),
        busiId: toNonNegativeInt(data[2]),
        ctrlFlag: toNonNegativeInt(data[3]),
        c2cType: toNonNegativeInt(data[4]),
        serviceType: toNonNegativeInt(data[5]),
        templId: toNonNegativeInt(data[6]),
        params,
        content,
        random: toNonNegativeInt(data[9]),
        tipsSeqId: decodeUint64String(data[10]),
        pbReservText,
    }
}

export const isPokeGrayTip = (tip: GeneralGrayTipPayload | null | undefined): boolean => {
    if (!tip) return false
    const action = (tip.params.action_str || tip.params.alt_str1 || '').trim()
    if (!action) return false
    return tip.busiType === 12 || Boolean(tip.params.action_str || tip.params.uin_str1 || tip.params.uin_str2)
}

export const decodeXmlEntities = (input: string): string => {
    if (!input || !input.includes('&')) return input
    return input
        .replace(/&#x([0-9a-fA-F]+);/g, (match, hex) => {
            const cp = parseInt(hex, 16)
            if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return match
            try {
                return String.fromCodePoint(cp)
            } catch {
                return match
            }
        })
        .replace(/&#(\d+);/g, (match, dec) => {
            const cp = parseInt(dec, 10)
            if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return match
            try {
                return String.fromCodePoint(cp)
            } catch {
                return match
            }
        })
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
}

const substituteRawParamTokens = (text: string, params: Record<string, string>): string => {
    if (!text || !text.includes('$')) return text
    return text.replace(/\$\{([A-Za-z0-9_.-]+)\}|\$([A-Za-z0-9_.-]+)\$/g, (match, braceKey, dollarKey) => {
        const key = braceKey || dollarKey
        return key && Object.prototype.hasOwnProperty.call(params, key) ? params[key] : match
    })
}

const isUsableDisplayName = (raw: string): boolean => {
    const trimmed = raw.trim()
    if (!trimmed) return false
    if (isNtUid(trimmed)) return false
    return true
}

const resolveUserDisplay = (
    ref: {
        uin?: unknown
        jp?: unknown
        uid?: unknown
        nm?: unknown
        nick?: unknown
        name?: unknown
        txt?: unknown
    },
    options: GrayTipRenderOptions,
): string => {
    const explicitCandidates = [ref.nm, ref.nick, ref.name, ref.txt]
        .map((v) => (v == null ? '' : String(v).trim()))
        .filter((v) => isUsableDisplayName(v))
    const explicitName = explicitCandidates[0] || ''

    let numericUin = parsePositiveUin(ref.jp) || parsePositiveUin(ref.uin)
    if (!numericUin) {
        const uidCandidate = [ref.uid, ref.uin, ref.jp].find((v) => isNtUid(v))
        if (uidCandidate) {
            const trimmedUid = uidCandidate.trim()
            if (options.selfUid && trimmedUid === options.selfUid && options.selfUin) {
                numericUin = options.selfUin
            } else if (options.peerUid && trimmedUid === options.peerUid && options.peerUin) {
                numericUin = options.peerUin
            } else {
                numericUin = parsePositiveUin(options.resolveUidToUin?.(trimmedUid))
            }
        }
    }

    if (numericUin > 0) {
        if (options.selfUin && numericUin === options.selfUin) {
            return '你'
        }
        const resolved = options.resolveUinName?.(numericUin, explicitName || undefined)
        if (resolved && isUsableDisplayName(resolved)) {
            return resolved.trim()
        }
        if (
            options.peerUin &&
            numericUin === options.peerUin &&
            options.peerName &&
            isUsableDisplayName(options.peerName)
        ) {
            return options.peerName.trim()
        }
        if (explicitName) return explicitName
        return String(numericUin)
    }

    return explicitName
}

const substituteDisplayParamTokens = (
    text: string,
    params: Record<string, string>,
    options: GrayTipRenderOptions,
): string => {
    if (!text || !text.includes('$')) return text
    return text.replace(/\$\{([A-Za-z0-9_.-]+)\}|\$([A-Za-z0-9_.-]+)\$/g, (match, braceKey, dollarKey) => {
        const key = braceKey || dollarKey
        if (!key || !Object.prototype.hasOwnProperty.call(params, key)) return match
        const val = params[key]
        if (/(?:^|_)(?:uin|uid)(?:$|_|\d)/i.test(key) && (parsePositiveUin(val) || isNtUid(val))) {
            return resolveUserDisplay({ uin: val, uid: isNtUid(val) ? val : undefined }, options) || val
        }
        return val
    })
}

const parseXmlAttributes = (rawAttrs: string, params: Record<string, string>): Record<string, string> => {
    const attrs: Record<string, string> = {}
    if (!rawAttrs) return attrs
    const attrRegex = /([A-Za-z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g
    let m: RegExpExecArray | null
    while ((m = attrRegex.exec(rawAttrs)) !== null) {
        const key = m[1].toLowerCase()
        const rawVal = m[2] ?? m[3] ?? m[4] ?? ''
        attrs[key] = substituteRawParamTokens(decodeXmlEntities(rawVal), params)
    }
    return attrs
}

const looksLikeXmlGrayTip = (text: string): boolean => {
    return /<\s*(?:gtip|nor|qq|url|img|face)\b/i.test(text)
}

const renderXmlGrayTip = (rawXml: string, params: Record<string, string>, options: GrayTipRenderOptions): string => {
    let xml = rawXml.trim()
    if (/^&lt;\s*gtip\b/i.test(xml)) {
        xml = decodeXmlEntities(xml)
    }
    const tagRegex = /<(\/?)([A-Za-z][A-Za-z0-9_-]*)((?:\s+[^<>]*?)?)\s*(\/?)>/g
    let out = ''
    let cursor = 0
    while (cursor < xml.length) {
        tagRegex.lastIndex = cursor
        const match = tagRegex.exec(xml)
        if (!match) {
            out += substituteDisplayParamTokens(decodeXmlEntities(xml.slice(cursor)), params, options)
            break
        }
        if (match.index > cursor) {
            out += substituteDisplayParamTokens(decodeXmlEntities(xml.slice(cursor, match.index)), params, options)
        }
        const isClosing = match[1] === '/'
        const tagName = match[2].toLowerCase()
        const rawAttrs = match[3] || ''
        const isSelfClosing = match[4] === '/'
        cursor = tagRegex.lastIndex

        if (isClosing || tagName === 'gtip') {
            continue
        }

        const attrs = parseXmlAttributes(rawAttrs, params)

        const consumeSimpleInnerText = (): string => {
            if (isSelfClosing) return ''
            const closeRe = new RegExp(`</\\s*${tagName}\\s*>`, 'i')
            const rest = xml.slice(cursor)
            const closeMatch = closeRe.exec(rest)
            if (!closeMatch) return ''
            const innerRaw = rest.slice(0, closeMatch.index)
            if (innerRaw.includes('<')) return ''
            cursor += closeMatch.index + closeMatch[0].length
            return substituteDisplayParamTokens(decodeXmlEntities(innerRaw), params, options)
        }

        switch (tagName) {
            case 'nor':
            case 'txt':
            case 'text': {
                const attrText = attrs.txt || attrs.text || ''
                if (attrText) {
                    const inner = consumeSimpleInnerText()
                    out += substituteDisplayParamTokens(attrText, params, options)
                    if (inner && inner.trim() && inner.trim() !== attrText.trim()) {
                        out += inner
                    }
                }
                break
            }
            case 'qq':
            case 'user': {
                const inner = consumeSimpleInnerText()
                out += resolveUserDisplay(
                    {
                        uin: attrs.uin,
                        jp: attrs.jp,
                        uid: attrs.uid,
                        nm: attrs.nm,
                        nick: attrs.nick,
                        name: attrs.name,
                        txt: attrs.txt || inner,
                    },
                    options,
                )
                break
            }
            case 'url':
            case 'link': {
                const inner = consumeSimpleInnerText()
                const label = attrs.txt || attrs.text || inner
                if (label) {
                    out += substituteDisplayParamTokens(label, params, options)
                }
                break
            }
            case 'img':
            case 'image': {
                consumeSimpleInnerText()
                const label = attrs.txt || attrs.alt || ''
                if (label) {
                    out += substituteDisplayParamTokens(label, params, options)
                }
                break
            }
            case 'face':
            case 'emoji': {
                const inner = consumeSimpleInnerText()
                const label = attrs.txt || attrs.alt || inner || '[表情]'
                out += substituteDisplayParamTokens(label, params, options)
                break
            }
            default: {
                const attrText = attrs.txt || attrs.text || ''
                if (attrText) {
                    out += substituteDisplayParamTokens(attrText, params, options)
                }
                break
            }
        }
    }
    return out
}

const renderJsonGrayTipItems = (
    items: any[],
    params: Record<string, string>,
    options: GrayTipRenderOptions,
): string => {
    let out = ''
    for (const item of items) {
        if (!item || typeof item !== 'object') continue
        const type = String(item.type || '').toLowerCase()
        const param = item.param && typeof item.param === 'object' ? item.param : item
        switch (type) {
            case 'nor':
            case 'txt':
            case 'text': {
                const txt = param.txt ?? param.text ?? param.content ?? item.txt ?? item.text ?? ''
                if (txt) out += substituteDisplayParamTokens(String(txt), params, options)
                break
            }
            case 'qq':
            case 'user': {
                out += resolveUserDisplay(
                    {
                        uin: param.uin ?? item.uin,
                        jp: param.jp ?? item.jp,
                        uid: param.uid ?? item.uid,
                        nm: param.nm ?? item.nm,
                        nick: param.nick ?? item.nick,
                        name: param.name ?? item.name,
                        txt: param.txt ?? item.txt,
                    },
                    options,
                )
                break
            }
            case 'url':
            case 'link': {
                const txt = param.txt ?? param.text ?? item.txt ?? item.text ?? ''
                if (txt) out += substituteDisplayParamTokens(String(txt), params, options)
                break
            }
            case 'img':
            case 'image': {
                const txt = param.txt ?? param.alt ?? item.txt ?? item.alt ?? ''
                if (txt) out += substituteDisplayParamTokens(String(txt), params, options)
                break
            }
            case 'face':
            case 'emoji': {
                const txt = param.txt ?? param.alt ?? item.txt ?? item.alt ?? '[表情]'
                out += substituteDisplayParamTokens(String(txt), params, options)
                break
            }
            default: {
                const txt = param.txt ?? param.text ?? param.content ?? item.txt ?? item.text ?? ''
                if (txt) out += substituteDisplayParamTokens(String(txt), params, options)
                break
            }
        }
    }
    return out
}

const renderAioGrayTip = (raw: string, params: Record<string, string>, options: GrayTipRenderOptions): string => {
    const replaced = raw.replace(/<(\{[^<>]*\})>/g, (match, jsonBlock) => {
        try {
            const parsed = JSON.parse(jsonBlock)
            if (parsed && typeof parsed === 'object') {
                if (typeof parsed.text === 'string' && parsed.text) {
                    return parsed.text
                }
                if (Number(parsed.cmd) === 5 && parsed.data != null) {
                    return resolveUserDisplay({ uin: parsed.data }, options)
                }
                return ''
            }
        } catch {
            // keep original if not valid JSON command
        }
        return match
    })
    return substituteDisplayParamTokens(decodeXmlEntities(replaced), params, options)
}

const normalizeRenderedGrayTip = (text: string): string => {
    const cleaned = text
        .replace(/\r\n?/g, '\n')
        .replace(/\s*\n+\s*/g, ' ')
        .replace(/[ \t]{2,}/g, ' ')
        .trim()
    if (!cleaned) return ''
    if (cleaned === 'undefined' || cleaned === 'null') return ''
    return cleaned
}

const renderGrayTipRawContent = (
    rawContent: string,
    params: Record<string, string>,
    options: GrayTipRenderOptions,
    depth = 0,
): string => {
    if (depth > 3) return ''
    const trimmed = rawContent.trim()
    if (!trimmed) return ''

    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
        try {
            const parsed = JSON.parse(trimmed)
            if (Array.isArray(parsed)) {
                return normalizeRenderedGrayTip(renderJsonGrayTipItems(parsed, params, options))
            }
            if (parsed && typeof parsed === 'object') {
                if (Array.isArray(parsed.items)) {
                    return normalizeRenderedGrayTip(renderJsonGrayTipItems(parsed.items, params, options))
                }
                const nestedCandidates = [
                    parsed.gray_tip,
                    parsed.content,
                    parsed.text,
                    parsed.wording,
                    parsed.tip,
                    parsed.msg,
                    parsed.summary,
                ]
                for (const candidate of nestedCandidates) {
                    if (typeof candidate === 'string' && candidate.trim()) {
                        const rendered = renderGrayTipRawContent(candidate, params, options, depth + 1)
                        if (rendered) return rendered
                    }
                }
                return ''
            }
        } catch {
            // fall through to XML / plain text handling
        }
    }

    if (/<\{[^<>]*\}>/.test(trimmed)) {
        return normalizeRenderedGrayTip(renderAioGrayTip(trimmed, params, options))
    }

    if (looksLikeXmlGrayTip(trimmed) || /^&lt;\s*gtip\b/i.test(trimmed)) {
        return normalizeRenderedGrayTip(renderXmlGrayTip(trimmed, params, options))
    }

    return normalizeRenderedGrayTip(substituteDisplayParamTokens(decodeXmlEntities(trimmed), params, options))
}

const STRUCTURED_PARAM_KEYS = ['xml', 'xml_str', 'gtip', 'json', 'json_str', 'content', 'gray_tip']
const TEXT_PARAM_KEYS = [
    'wording',
    'tip_text',
    'tip',
    'tips',
    'text',
    'txt',
    'msg',
    'summary',
    'desc',
    'description',
    'hint',
    'notice',
]

const looksLikeOpaqueParamValue = (val: string): boolean => {
    const trimmed = val.trim()
    if (!trimmed) return true
    if (/^(?:https?|mqqapi|mqqopensdkapi):\/\//i.test(trimmed)) return true
    if (/^\d+$/.test(trimmed)) return true
    if (isNtUid(trimmed)) return true
    return false
}

export const renderGeneralGrayTipText = (
    tip: GeneralGrayTipPayload | null | undefined,
    options: GrayTipRenderOptions = {},
): string => {
    if (!tip) return ''

    if (tip.content.trim()) {
        const rendered = renderGrayTipRawContent(tip.content, tip.params, options)
        if (rendered) return rendered
    }

    if (tip.pbReservText.trim()) {
        const rendered = renderGrayTipRawContent(tip.pbReservText, tip.params, options)
        if (rendered) return rendered
    }

    const params = tip.params || {}

    for (const key of STRUCTURED_PARAM_KEYS) {
        const val = params[key]
        if (typeof val === 'string' && val.trim()) {
            const rendered = renderGrayTipRawContent(val, params, options)
            if (rendered) return rendered
        }
    }

    for (const key of TEXT_PARAM_KEYS) {
        const val = params[key]
        if (typeof val === 'string' && val.trim() && !looksLikeOpaqueParamValue(val)) {
            const rendered = renderGrayTipRawContent(val, params, options)
            if (rendered) return rendered
        }
    }

    if (typeof params.user_sign === 'string' && params.user_sign.trim()) {
        const userLabel = resolveUserDisplay(
            {
                uin: params.mqq_uin,
                nick: params.mqq_nick,
            },
            options,
        )
        return normalizeRenderedGrayTip(userLabel ? `${userLabel} ${params.user_sign.trim()}` : params.user_sign.trim())
    }

    if (tip.templId === 1052 || tip.templId === 1053 || tip.templId === 1054 || tip.templId === 1067) {
        const honorMap: Record<number, string> = {
            1052: '群聊之火',
            1053: '龙王',
            1054: '龙王',
            1067: '快乐源泉',
        }
        const nick = resolveUserDisplay({ uin: params.uin, nick: params.nick }, options)
        if (nick) {
            return `${nick} 获得了${honorMap[tip.templId]}标识`
        }
    }

    if (typeof params.title === 'string' && params.title.trim() && !looksLikeOpaqueParamValue(params.title)) {
        const parts = [params.title.trim()]
        if (
            typeof params.sub_title === 'string' &&
            params.sub_title.trim() &&
            !looksLikeOpaqueParamValue(params.sub_title)
        ) {
            parts.push(params.sub_title.trim())
        }
        return normalizeRenderedGrayTip(parts.join(' '))
    }

    return ''
}

export const renderFriendGrayTipForRoom = (
    data: Partial<FriendGrayTipEventData> | null | undefined,
    options: GrayTipRenderOptions = {},
): string => {
    if (!data) return ''
    const mergedOptions: GrayTipRenderOptions = {
        ...options,
        resolveUidToUin: (uid: string) => {
            const fromEvent = data.uid_uin_map?.[uid]
            if (fromEvent) return fromEvent
            return options.resolveUidToUin?.(uid)
        },
    }
    const payload: GeneralGrayTipPayload = {
        busiType: Number(data.busi_type || 0),
        busiId: Number(data.busi_id || 0),
        ctrlFlag: 0,
        c2cType: 0,
        serviceType: 0,
        templId: Number(data.templ_id || 0),
        params: data.params && typeof data.params === 'object' ? data.params : {},
        content: typeof data.raw_content === 'string' ? data.raw_content : '',
        random: Number(data.random || 0),
        tipsSeqId: typeof data.tips_seq_id === 'string' ? data.tips_seq_id : '',
        pbReservText: typeof data.pb_reserv_text === 'string' ? data.pb_reserv_text : '',
    }
    const reRendered = renderGeneralGrayTipText(payload, mergedOptions)
    if (reRendered) return reRendered
    if (typeof data.content === 'string') {
        return normalizeRenderedGrayTip(data.content)
    }
    return ''
}

export const resolveFriendPokeRoomId = (
    data: { operator_id?: number; target_id?: number; user_id?: number } | null | undefined,
    selfUin: number,
): number => {
    if (!data) return 0
    const operatorId = Number(data.operator_id || 0)
    const targetId = Number(data.target_id || 0)
    const userId = Number(data.user_id || 0)
    if (operatorId && operatorId !== selfUin) {
        return operatorId
    }
    if (targetId && targetId !== selfUin) {
        return targetId
    }
    return userId || operatorId || targetId
}

const collectNtUids = (tip: GeneralGrayTipPayload, extraUids: string[]): string[] => {
    const found = new Set<string>()
    for (const uid of extraUids) {
        if (isNtUid(uid)) found.add(uid.trim())
    }
    const scanText = (text: string) => {
        if (!text || !text.includes('u_')) return
        const re = /\bu_[A-Za-z0-9_-]{6,}\b/g
        let m: RegExpExecArray | null
        while ((m = re.exec(text)) !== null) {
            found.add(m[0])
        }
    }
    scanText(tip.content)
    scanText(tip.pbReservText)
    for (const val of Object.values(tip.params)) {
        scanText(val)
    }
    return Array.from(found)
}

const findPeerUinFromTip = (tip: GeneralGrayTipPayload, selfUin: number, uidMap: Record<string, number>): number => {
    const preferredKeys = ['peer_uin', 'friend_uin', 'uin', 'uin_str1', 'uin_str2', 'target_uin', 'operator_uin']
    for (const key of preferredKeys) {
        const val = tip.params[key]
        if (!val) continue
        const uin = parsePositiveUin(val) || (isNtUid(val) ? uidMap[val.trim()] || 0 : 0)
        if (uin > 0 && uin !== selfUin) return uin
    }
    for (const uin of Object.values(uidMap)) {
        if (uin > 0 && uin !== selfUin) return uin
    }
    const contentSource = tip.content || tip.pbReservText
    if (contentSource) {
        const jpRe = /\b(?:jp|uin)\s*=\s*["']?(\d{5,15})["']?/gi
        let m: RegExpExecArray | null
        while ((m = jpRe.exec(contentSource)) !== null) {
            const uin = parsePositiveUin(m[1])
            if (uin > 0 && uin !== selfUin) return uin
        }
    }
    return 0
}

const processFriend0x122GrayTip = async (
    client: any,
    buf: Buffer,
    time: number,
    routing: { fromUin?: number; fromUid?: string; toUin?: number; toUid?: string },
    deps: HandleOicqSsoGrayTipDeps,
): Promise<boolean> => {
    if (!client || !buf || !deps.pb) return false
    let decoded: any
    try {
        decoded = deps.pb.decode(buf)
    } catch {
        return false
    }
    const tip = parseGeneralGrayTip(decoded)
    if (!tip) return false

    // 真实戳一戳事件交由 oicq 原生 notice.friend.poke 通道处理，避免重复
    if (isPokeGrayTip(tip)) {
        return false
    }

    const selfUin = parsePositiveUin(client.uin)
    const selfUid = typeof client.uid === 'string' && client.uid.trim() ? client.uid.trim() : ''
    const uidMap: Record<string, number> = {}

    if (selfUid && selfUin) {
        uidMap[selfUid] = selfUin
    }
    const fromUinRaw = parsePositiveUin(routing.fromUin)
    const fromUid = routing.fromUid?.trim() || ''
    const toUinRaw = parsePositiveUin(routing.toUin)
    const toUid = routing.toUid?.trim() || ''
    if (fromUid && fromUinRaw) uidMap[fromUid] = fromUinRaw
    if (toUid && toUinRaw) uidMap[toUid] = toUinRaw

    const allUids = collectNtUids(tip, [fromUid, toUid])
    for (const uid of allUids) {
        if (uidMap[uid]) continue
        const cached = parsePositiveUin(client.uid2uin_map?.get?.(uid))
        if (cached) {
            uidMap[uid] = cached
            continue
        }
        if (client.fl && typeof client.fl.values === 'function') {
            for (const friend of client.fl.values()) {
                if (friend?.uid === uid && parsePositiveUin(friend.user_id)) {
                    uidMap[uid] = parsePositiveUin(friend.user_id)
                    break
                }
            }
            if (uidMap[uid]) continue
        }
        if (typeof deps.uid2uin === 'function') {
            try {
                const resolved = parsePositiveUin(await deps.uid2uin.call(client, uid))
                if (resolved) {
                    uidMap[uid] = resolved
                }
            } catch {
                // uid2uin 失败时继续降级
            }
        }
    }

    const fromUin = fromUinRaw || (fromUid ? uidMap[fromUid] || 0 : 0)
    const toUin = toUinRaw || (toUid ? uidMap[toUid] || 0 : 0)
    let peerUin = 0
    let peerUid = ''
    if (fromUin > 0 && fromUin !== selfUin) {
        peerUin = fromUin
        peerUid = fromUid
    } else if (toUin > 0 && toUin !== selfUin) {
        peerUin = toUin
        peerUid = toUid
    } else {
        peerUin = findPeerUinFromTip(tip, selfUin, uidMap) || fromUin || toUin
    }
    if (!peerUin) return false

    const resolveUinName = (uin: number, fallbackName?: string): string | undefined => {
        const friend = client.fl?.get?.(uin)
        if (friend) return friend.remark || friend.nickname || fallbackName || String(uin)
        const stranger = client.sl?.get?.(uin)
        if (stranger) return stranger.nickname || fallbackName || String(uin)
        return fallbackName || String(uin)
    }

    const renderedText = renderGeneralGrayTipText(tip, {
        selfUin,
        selfUid,
        peerUin,
        peerUid,
        peerName: resolveUinName(peerUin),
        resolveUinName,
        resolveUidToUin: (uid) => uidMap[uid] || parsePositiveUin(client.uid2uin_map?.get?.(uid)),
    })

    if (!renderedText) {
        client.logger?.debug?.(
            `[oicqGrayTip] Ignored unrendered C2C 0x122 gray tip (peer=${peerUin}, busiType=${tip.busiType}, busiId=${tip.busiId}, templId=${tip.templId}, paramKeys=${Object.keys(tip.params).join(',')})`,
        )
        return false
    }

    const eventData: FriendGrayTipEventData = {
        user_id: peerUin,
        time,
        content: renderedText,
        raw_content: tip.content,
        busi_type: tip.busiType,
        busi_id: tip.busiId,
        templ_id: tip.templId,
        params: tip.params,
        tips_seq_id: tip.tipsSeqId,
        random: tip.random,
        pb_reserv_text: tip.pbReservText || undefined,
        uid_uin_map: Object.keys(uidMap).length > 0 ? uidMap : undefined,
    }
    if (typeof client.em === 'function') {
        client.em('notice.friend.gray_tip', eventData)
    } else if (typeof client.emit === 'function') {
        client.emit('notice.friend.gray_tip', eventData)
    }
    return true
}

export const handleOicqSsoGrayTipPacket = async (
    client: any,
    sso: { cmd?: string; payload?: Buffer } | null | undefined,
    deps: HandleOicqSsoGrayTipDeps,
): Promise<boolean> => {
    if (!client || !sso?.cmd || !sso?.payload || !client.sync_finished) return false

    if (sso.cmd === 'trpc.msg.olpush.OlPushService.MsgPush') {
        if (!deps.pb) return false
        let o: any
        try {
            o = deps.pb.decode(sso.payload)
        } catch {
            return false
        }
        const msgType = toNonNegativeInt(o?.[1]?.[2]?.[1])
        const subType = toNonNegativeInt(o?.[1]?.[2]?.[3])
        if (msgType !== 528 || subType !== 0x122) return false

        const buf = toProtoBuffer(o?.[1]?.[3]?.[2])
        if (!buf) return false
        const time = toNonNegativeInt(o?.[1]?.[2]?.[6]) || Math.floor(Date.now() / 1000)
        const head = o?.[1]?.[1]
        return processFriend0x122GrayTip(
            client,
            buf,
            time,
            {
                fromUin: toNonNegativeInt(head?.[1]),
                fromUid: decodeProtoString(head?.[2]),
                toUin: toNonNegativeInt(head?.[5]),
                toUid: decodeProtoString(head?.[6]),
            },
            deps,
        )
    }

    if (sso.cmd === 'OnlinePush.ReqPush') {
        if (client.config?.useNT || !deps.jce || !deps.pb) return false
        let nested: any
        try {
            nested = deps.jce.decode(sso.payload)
        } catch {
            return false
        }
        const list = Array.isArray(nested?.[2]) ? nested[2] : []
        let handledAny = false
        for (const v of list) {
            if (v?.[2] !== 528) continue
            try {
                const decoded = deps.jce.decodeNested(v[6])
                if (decoded?.[0] !== 0x122) continue
                const buf = toProtoBuffer(decoded[10])
                if (!buf) continue
                const time = toNonNegativeInt(v[5]) || Math.floor(Date.now() / 1000)
                const handled = await processFriend0x122GrayTip(
                    client,
                    buf,
                    time,
                    { fromUin: toNonNegativeInt(v[0]) },
                    deps,
                )
                if (handled) handledAny = true
            } catch {
                // ignore malformed item
            }
        }
        return handledAny
    }

    return false
}

let grayTipPatchInstalled = false
const attachedClients = new WeakSet<object>()

export const attachOicqGrayTipListener = (client: any, deps?: HandleOicqSsoGrayTipDeps): void => {
    if (!client || typeof client.on !== 'function') return
    if (attachedClients.has(client)) return
    attachedClients.add(client)

    const resolvedDeps: HandleOicqSsoGrayTipDeps = deps ?? {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        pb: require('oicq-icalingua-plus-plus/lib/algo/pb'),
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        jce: require('oicq-icalingua-plus-plus/lib/algo/jce'),
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        uid2uin: require('oicq-icalingua-plus-plus/lib/core/friendlist')?.uid2uin,
    }

    client.on('internal.sso', (sso: any) => {
        void handleOicqSsoGrayTipPacket(client, sso, resolvedDeps).catch((err) => {
            client.logger?.debug?.('[oicqGrayTip] Failed to process 0x122 gray tip:', err)
        })
    })
}

export const installOicqGrayTipPatch = (): void => {
    if (grayTipPatchInstalled) return
    grayTipPatchInstalled = true

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { Client } = require('oicq-icalingua-plus-plus/lib/client')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require('oicq-icalingua-plus-plus/lib/client-ext')

    if (Client?.prototype && typeof Client.prototype.em === 'function') {
        const originalEm = Client.prototype.em
        Client.prototype.em = function patchedEm(name = '', data: any = {}) {
            // oicq push528[0x122] 漏掉了 if (eve.action) 守卫，会把所有非戳一戳私聊小灰条误发为 action=undefined 的 notice.friend.poke
            if (
                (name === 'notice.friend.poke' || name === 'notice.group.poke') &&
                (!data || typeof data.action !== 'string' || !data.action.trim())
            ) {
                return
            }
            return originalEm.call(this, name, data)
        }
    }

    if (Client?.prototype && typeof Client.prototype.readStorageConfig === 'function') {
        const originalReadStorageConfig = Client.prototype.readStorageConfig
        Client.prototype.readStorageConfig = function patchedReadStorageConfig(...args: any[]) {
            attachOicqGrayTipListener(this)
            return originalReadStorageConfig.apply(this, args)
        }
    }
}
