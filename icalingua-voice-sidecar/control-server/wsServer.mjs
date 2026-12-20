import crypto from 'node:crypto'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_FRAME_BYTES = 1024 * 1024
const HEARTBEAT_INTERVAL_MS = 30_000

function encodeFrame(opcode, payloadBuffer) {
    const len = payloadBuffer.length
    let header
    if (len < 126) {
        header = Buffer.alloc(2)
        header[0] = 0x80 | opcode
        header[1] = len
    } else if (len < 65536) {
        header = Buffer.alloc(4)
        header[0] = 0x80 | opcode
        header[1] = 126
        header.writeUInt16BE(len, 2)
    } else {
        header = Buffer.alloc(10)
        header[0] = 0x80 | opcode
        header[1] = 127
        header.writeBigUInt64BE(BigInt(len), 2)
    }
    return Buffer.concat([header, payloadBuffer])
}

export class ControlWsServer {
    constructor({ verifyRequest, onMessage, onConnect, onClose, path = '/control/ws' }) {
        this.verifyRequest = verifyRequest
        this.onMessage = onMessage
        this.onConnect = onConnect
        this.onClose = onClose
        this.path = path
        this.clients = new Set()
        this.heartbeatTimer = null
    }

    attach(httpServer) {
        httpServer.on('upgrade', (req, socket, head) => {
            this._handleUpgrade(req, socket, head)
        })
        if (!this.heartbeatTimer) {
            this.heartbeatTimer = setInterval(() => {
                for (const client of this.clients) {
                    if (!client.alive) {
                        this._dropClient(client)
                        continue
                    }
                    client.alive = false
                    try {
                        client.socket.write(encodeFrame(0x9, Buffer.alloc(0)))
                    } catch {
                        this._dropClient(client)
                    }
                }
            }, HEARTBEAT_INTERVAL_MS)
            if (typeof this.heartbeatTimer.unref === 'function') {
                this.heartbeatTimer.unref()
            }
        }
    }

    close() {
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer)
            this.heartbeatTimer = null
        }
        for (const client of this.clients) {
            this._dropClient(client)
        }
    }

    send(client, event, data) {
        if (!client || client.closed || client.socket.destroyed) {
            return false
        }
        const payload = Buffer.from(JSON.stringify({ event, data }), 'utf8')
        const frame = encodeFrame(0x1, payload)
        try {
            client.socket.write(frame)
            return true
        } catch {
            this._dropClient(client)
            return false
        }
    }

    broadcast(event, data) {
        const payload = Buffer.from(JSON.stringify({ event, data }), 'utf8')
        const frame = encodeFrame(0x1, payload)
        for (const client of this.clients) {
            if (client.socket.destroyed) {
                this.clients.delete(client)
                continue
            }
            try {
                client.socket.write(frame)
            } catch {
                this._dropClient(client)
            }
        }
    }

    _handleUpgrade(req, socket) {
        let parsedUrl
        try {
            parsedUrl = new URL(req.url || '/', 'http://127.0.0.1')
        } catch {
            socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
            return
        }

        if (parsedUrl.pathname !== this.path) {
            socket.end('HTTP/1.1 404 Not Found\r\n\r\n')
            return
        }

        if (!this.verifyRequest(req, parsedUrl)) {
            socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n')
            return
        }

        const key = req.headers['sec-websocket-key']
        if (!key || typeof key !== 'string') {
            socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
            return
        }

        const accept = crypto
            .createHash('sha1')
            .update(key + WS_GUID)
            .digest('base64')

        socket.write(
            [
                'HTTP/1.1 101 Switching Protocols',
                'Upgrade: websocket',
                'Connection: Upgrade',
                `Sec-WebSocket-Accept: ${accept}`,
                '\r\n',
            ].join('\r\n'),
        )

        const client = {
            socket,
            buffer: Buffer.alloc(0),
            alive: true,
            closed: false,
        }
        this.clients.add(client)

        socket.on('data', (chunk) => {
            client.alive = true
            this._handleData(client, chunk)
        })
        socket.on('end', () => {
            this._dropClient(client)
        })
        socket.on('close', () => {
            this._notifyClosed(client)
        })
        socket.on('error', () => {
            this._dropClient(client)
        })
        if (typeof this.onConnect === 'function') {
            try {
                this.onConnect(client)
            } catch {}
        }
    }

    _handleData(client, chunk) {
        client.buffer = Buffer.concat([client.buffer, chunk])
        if (client.buffer.length > MAX_FRAME_BYTES * 2) {
            this._dropClient(client)
            return
        }

        while (client.buffer.length >= 2) {
            const firstByte = client.buffer[0]
            const secondByte = client.buffer[1]
            const opcode = firstByte & 0x0f
            const masked = (secondByte & 0x80) !== 0
            let payloadLen = secondByte & 0x7f
            let offset = 2

            if (payloadLen === 126) {
                if (client.buffer.length < 4) {
                    return
                }
                payloadLen = client.buffer.readUInt16BE(2)
                offset = 4
            } else if (payloadLen === 127) {
                if (client.buffer.length < 10) {
                    return
                }
                const bigLen = client.buffer.readBigUInt64BE(2)
                if (bigLen > BigInt(MAX_FRAME_BYTES)) {
                    this._dropClient(client)
                    return
                }
                payloadLen = Number(bigLen)
                offset = 10
            }

            if (payloadLen > MAX_FRAME_BYTES) {
                this._dropClient(client)
                return
            }

            const maskBytes = masked ? 4 : 0
            const frameLen = offset + maskBytes + payloadLen
            if (client.buffer.length < frameLen) {
                return
            }

            const payload = Buffer.from(client.buffer.subarray(offset + maskBytes, frameLen))
            if (masked) {
                const mask = client.buffer.subarray(offset, offset + 4)
                for (let i = 0; i < payload.length; i++) {
                    payload[i] ^= mask[i & 3]
                }
            }
            client.buffer = client.buffer.subarray(frameLen)

            if (opcode === 0x8) {
                try {
                    client.socket.write(encodeFrame(0x8, Buffer.alloc(0)))
                } catch {}
                this._dropClient(client)
                return
            }
            if (opcode === 0x9) {
                try {
                    client.socket.write(encodeFrame(0xa, payload))
                } catch {}
                continue
            }
            if (opcode === 0xa) {
                client.alive = true
                continue
            }
            if (opcode === 0x1 && typeof this.onMessage === 'function') {
                this.onMessage(client, payload.toString('utf8'))
            }
        }
    }

    _notifyClosed(client) {
        if (client.closed) {
            return
        }
        client.closed = true
        this.clients.delete(client)
        if (typeof this.onClose === 'function') {
            try {
                this.onClose(client)
            } catch {}
        }
    }

    _dropClient(client) {
        this._notifyClosed(client)
        if (!client.socket.destroyed) {
            client.socket.destroy()
        }
    }
}
