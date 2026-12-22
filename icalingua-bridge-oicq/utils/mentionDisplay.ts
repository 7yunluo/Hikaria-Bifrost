export interface MentionLookupAdapter {
    _getGroupMemberInfo?: (
        group: number,
        member: number,
        noCache: boolean,
    ) => Promise<{ card?: string; nickname?: string } | undefined>
    getUin?: () => number
    getNickname?: () => string
    getFriendInfo?: (userId: number) => Promise<{ remark?: string; nickname?: string } | undefined>
}

export const isAllMentionQq = (qq: number | string): boolean => qq == 0 || String(qq).toLowerCase() === 'all'

export const isPlaceholderAtText = (rawText: unknown, qq: number | string): boolean => {
    const trimmed = typeof rawText === 'string' ? rawText.trim() : ''
    if (!trimmed) return true
    const stripped = trimmed.replace(/^@+/, '').trim()
    if (!stripped) return true
    if (isAllMentionQq(qq)) {
        const lower = stripped.toLowerCase()
        return lower === '0' || lower === '1' || lower === 'all'
    }
    return stripped === String(qq)
}

export const pickUsableAtName = (candidate: unknown, qq: number | string): string | null => {
    if (typeof candidate !== 'string') return null
    const stripped = candidate.trim().replace(/^@+/, '').trim()
    if (!stripped || stripped === String(qq)) return null
    return stripped
}

export const resolveAtDisplayText = async (
    rawText: unknown,
    qq: number | string,
    roomId: number | null,
    adapter: MentionLookupAdapter | null | undefined,
): Promise<string> => {
    if (isAllMentionQq(qq)) {
        if (isPlaceholderAtText(rawText, qq)) {
            return '@全体成员'
        }
        const trimmed = String(rawText).trim()
        return trimmed.startsWith('@') ? trimmed : `@${trimmed}`
    }

    if (!isPlaceholderAtText(rawText, qq)) {
        const text = String(rawText)
        return text.trimStart().startsWith('@') ? text : `@${text}`
    }

    const numericQq = Number(qq)
    if (Number.isFinite(numericQq) && numericQq > 0) {
        if (typeof roomId === 'number' && roomId < 0 && typeof adapter?._getGroupMemberInfo === 'function') {
            try {
                const info = await adapter._getGroupMemberInfo(Math.abs(roomId), numericQq, false)
                const memberName =
                    pickUsableAtName(info?.card, numericQq) || pickUsableAtName(info?.nickname, numericQq)
                if (memberName) return `@${memberName}`
            } catch {
                // 群成员查询失败时继续尝试自身昵称与好友回退
            }
        }

        if (typeof adapter?.getUin === 'function' && Number(adapter.getUin()) === numericQq) {
            const selfName =
                typeof adapter?.getNickname === 'function' ? pickUsableAtName(adapter.getNickname(), numericQq) : null
            if (selfName) return `@${selfName}`
        }

        if (typeof adapter?.getFriendInfo === 'function') {
            try {
                const friend = await adapter.getFriendInfo(numericQq)
                const friendName =
                    pickUsableAtName(friend?.remark, numericQq) || pickUsableAtName(friend?.nickname, numericQq)
                if (friendName) return `@${friendName}`
            } catch {
                // 好友/陌生人查询失败时回退 QQ 号
            }
        }
    }

    return `@${String(qq)}`
}
