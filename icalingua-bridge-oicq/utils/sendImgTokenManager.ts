import { randomUUID } from 'crypto'

const TOKEN_TTL_MS = 60_000
const activeTokens = new Map<string, number>()

const pruneExpiredTokens = (now: number) => {
    for (const [token, expiresAt] of activeTokens.entries()) {
        if (expiresAt <= now) {
            activeTokens.delete(token)
        }
    }
}

export default {
    create() {
        const now = Date.now()
        pruneExpiredTokens(now)
        const token = randomUUID()
        activeTokens.set(token, now + TOKEN_TTL_MS)
        return token
    },
    verify(token: string) {
        if (!token) return false
        const now = Date.now()
        pruneExpiredTokens(now)
        const expiresAt = activeTokens.get(token)
        if (expiresAt !== undefined && expiresAt > now) {
            activeTokens.delete(token)
            return true
        }
        return false
    },
}
