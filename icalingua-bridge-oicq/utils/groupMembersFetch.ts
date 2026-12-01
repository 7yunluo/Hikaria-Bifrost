export interface GroupMemberLike {
    user_id: number
}

export interface CreateGroupMembersFetcherOptions<T extends GroupMemberLike> {
    fetchOnce: (groupId: number, attempt: number) => Promise<T[]>
    getExpectedCount?: (groupId: number) => number
    getFallbackSnapshot?: (groupId: number) => T[]
    cacheTtlMs?: number
    maxAttempts?: number
    retryDelayMs?: number
    now?: () => number
    sleep?: (ms: number) => Promise<void>
    logger?: (message: string, ...args: unknown[]) => void
}

export interface GroupMembersFetcher<T extends GroupMemberLike> {
    fetch: (group: number) => Promise<T[]>
    clear: (group?: number) => void
}

export const normalizeGroupId = (group: number): number => {
    const num = Number(group)
    if (!Number.isFinite(num) || num === 0) return 0
    return Math.abs(Math.trunc(num))
}

const dedupeMembers = <T extends GroupMemberLike>(members: readonly T[] | null | undefined): T[] => {
    if (!members || !members.length) return []
    const map = new Map<number, T>()
    for (const member of members) {
        if (!member || !Number.isFinite(member.user_id) || member.user_id <= 0) continue
        map.set(member.user_id, member)
    }
    return Array.from(map.values())
}

const mergeMemberLists = <T extends GroupMemberLike>(base: readonly T[], updates: readonly T[]): T[] => {
    const map = new Map<number, T>()
    for (const member of base) {
        if (member && Number.isFinite(member.user_id) && member.user_id > 0) {
            map.set(member.user_id, member)
        }
    }
    for (const member of updates) {
        if (member && Number.isFinite(member.user_id) && member.user_id > 0) {
            map.set(member.user_id, member)
        }
    }
    return Array.from(map.values())
}

const isSignificantlyIncomplete = (count: number, expectedCount: number): boolean => {
    if (expectedCount <= 0) return false
    return count < expectedCount - 5 && count < Math.floor(expectedCount * 0.95)
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export const createGroupMembersFetcher = <T extends GroupMemberLike>(
    options: CreateGroupMembersFetcherOptions<T>,
): GroupMembersFetcher<T> => {
    const cacheTtlMs = options.cacheTtlMs ?? 30_000
    const maxAttempts = Math.max(1, options.maxAttempts ?? 3)
    const retryDelayMs = Math.max(0, options.retryDelayMs ?? 500)
    const now = options.now ?? (() => Date.now())
    const sleep = options.sleep ?? defaultSleep
    const logger = options.logger ?? ((msg: string, ...args: unknown[]) => console.warn(msg, ...args))

    const cache = new Map<number, { members: T[]; updatedAt: number }>()
    const inFlight = new Map<number, Promise<T[]>>()

    const fetch = (group: number): Promise<T[]> => {
        const groupId = normalizeGroupId(group)
        if (groupId <= 0) return Promise.resolve([])

        const expectedCount = Math.max(0, Number(options.getExpectedCount?.(groupId) || 0))
        const cached = cache.get(groupId)
        if (
            cached &&
            cached.members.length > 0 &&
            now() - cached.updatedAt < cacheTtlMs &&
            (expectedCount <= 0 || cached.members.length >= expectedCount)
        ) {
            return Promise.resolve(cached.members)
        }

        const pending = inFlight.get(groupId)
        if (pending) return pending

        const task = (async (): Promise<T[]> => {
            const priorCache = cached?.members ?? []
            const externalFallback = dedupeMembers(options.getFallbackSnapshot?.(groupId))
            const baselineFallback = externalFallback.length > priorCache.length ? externalFallback : priorCache

            let accumulated: T[] = []

            for (let attempt = 1; attempt <= maxAttempts; attempt++) {
                try {
                    const raw = await options.fetchOnce(groupId, attempt)
                    const deduped = dedupeMembers(raw)
                    if (deduped.length > 0) {
                        accumulated = mergeMemberLists(accumulated, deduped)
                    }
                } catch (err) {
                    if (attempt === maxAttempts) {
                        logger(`获取群 ${groupId} 成员列表第 ${attempt} 次异常:`, err)
                    }
                }

                if (accumulated.length > 0 && !isSignificantlyIncomplete(accumulated.length, expectedCount)) {
                    break
                }

                if (attempt < maxAttempts && retryDelayMs > 0) {
                    await sleep(retryDelayMs)
                }
            }

            let finalMembers = accumulated
            if (finalMembers.length === 0) {
                finalMembers = baselineFallback
            } else if (
                baselineFallback.length > finalMembers.length + 5 &&
                (expectedCount <= 0 || finalMembers.length < Math.floor(expectedCount * 0.9))
            ) {
                finalMembers = mergeMemberLists(baselineFallback, finalMembers)
            }

            if (expectedCount > 0 && finalMembers.length < expectedCount - 5) {
                logger(`群 ${groupId} 成员列表可能不完整: 获取到 ${finalMembers.length} / 预期 ${expectedCount}`)
            }

            if (finalMembers.length > 0) {
                cache.set(groupId, { members: finalMembers, updatedAt: now() })
            }
            return finalMembers
        })().finally(() => {
            inFlight.delete(groupId)
        })

        inFlight.set(groupId, task)
        return task
    }

    const clear = (group?: number): void => {
        if (group === undefined) {
            cache.clear()
            return
        }
        const groupId = normalizeGroupId(group)
        if (groupId > 0) {
            cache.delete(groupId)
        }
    }

    return { fetch, clear }
}
