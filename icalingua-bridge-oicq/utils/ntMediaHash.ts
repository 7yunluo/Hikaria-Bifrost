import crypto from 'crypto'

export const NT_MEDIA_BLOCK_SIZE = 1024 * 1024

function rotateLeft(value: number, bits: number): number {
    return (value << bits) | (value >>> (32 - bits))
}

function updateSha1State(state: Uint32Array, block: Buffer, words: Uint32Array): void {
    for (let offset = 0; offset < block.length; offset += 64) {
        for (let i = 0; i < 16; ++i) {
            words[i] = block.readUInt32BE(offset + i * 4)
        }
        for (let i = 16; i < 80; ++i) {
            words[i] = rotateLeft(words[i - 3] ^ words[i - 8] ^ words[i - 14] ^ words[i - 16], 1)
        }

        let a = state[0]
        let b = state[1]
        let c = state[2]
        let d = state[3]
        let e = state[4]
        for (let i = 0; i < 80; ++i) {
            let round: number
            if (i < 20) {
                round = ((b & c) | (~b & d)) + 0x5a827999
            } else if (i < 40) {
                round = (b ^ c ^ d) + 0x6ed9eba1
            } else if (i < 60) {
                round = ((b & c) | (b & d) | (c & d)) + 0x8f1bbcdc
            } else {
                round = (b ^ c ^ d) + 0xca62c1d6
            }
            const next = (rotateLeft(a, 5) + round + e + words[i]) | 0
            e = d
            d = c
            c = rotateLeft(b, 30)
            b = a
            a = next
        }
        state[0] += a
        state[1] += b
        state[2] += c
        state[3] += d
        state[4] += e
    }
}

/**
 * 计算 QQNT Highway 所需的 SHA-1 与每 1 MiB 中间态列表（sha1Stream）。
 * 采用惰性提交：仅在满 1 MiB 后仍有后续字节时写入未填充的小端中间态，
 * 避免文件体积恰为 1 MiB 整数倍时比预期多出一个中间态。
 */
export async function hashNTMediaReliable(
    readable: AsyncIterable<Buffer | Uint8Array>,
    size?: number,
): Promise<{ sha1: Buffer; sha1Stream: Buffer[] }> {
    const sha1 = crypto.createHash('sha1')
    const sha1Stream: Buffer[] = []
    const needStreamStates = size === undefined || size > NT_MEDIA_BLOCK_SIZE
    const block = needStreamStates ? Buffer.allocUnsafe(NT_MEDIA_BLOCK_SIZE) : null
    const state = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0])
    const words = new Uint32Array(80)
    let filled = 0

    for await (const rawChunk of readable) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
        if (!chunk.length) continue
        sha1.update(chunk)
        if (!block) continue

        for (let offset = 0; offset < chunk.length;) {
            if (filled === NT_MEDIA_BLOCK_SIZE) {
                updateSha1State(state, block, words)
                const digest = Buffer.allocUnsafe(20)
                for (let i = 0; i < 5; ++i) {
                    digest.writeUInt32LE(state[i], i * 4)
                }
                sha1Stream.push(digest)
                filled = 0
            }
            const length = Math.min(NT_MEDIA_BLOCK_SIZE - filled, chunk.length - offset)
            chunk.copy(block, filled, offset, offset + length)
            filled += length
            offset += length
        }
    }

    const digest = sha1.digest()
    sha1Stream.push(digest)
    return { sha1: digest, sha1Stream }
}

export function hashNTMediaBufferReliable(buf: Buffer): { sha1: Buffer; sha1Stream: Buffer[] } {
    const sha1 = crypto.createHash('sha1').update(buf).digest()
    const sha1Stream: Buffer[] = []
    if (buf.length > NT_MEDIA_BLOCK_SIZE) {
        const state = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0])
        const words = new Uint32Array(80)
        for (let offset = 0; offset + NT_MEDIA_BLOCK_SIZE < buf.length; offset += NT_MEDIA_BLOCK_SIZE) {
            updateSha1State(state, buf.subarray(offset, offset + NT_MEDIA_BLOCK_SIZE), words)
            const digest = Buffer.allocUnsafe(20)
            for (let i = 0; i < 5; ++i) {
                digest.writeUInt32LE(state[i], i * 4)
            }
            sha1Stream.push(digest)
        }
    }
    sha1Stream.push(sha1)
    return { sha1, sha1Stream }
}
