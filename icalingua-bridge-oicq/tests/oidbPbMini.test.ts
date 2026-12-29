import assert from 'node:assert/strict'
import test from 'node:test'
import {
    decodeFriendDndIncPullResponse,
    decodeOidbBase,
    encodeBytesField,
    encodeFriendDndIncPullRequest,
    encodeMessageField,
    encodeOidbBase,
    encodeVarintField,
} from '../utils/oidbPbMini'
import { NOTIFY_MODE_NOTIFY, NOTIFY_MODE_RECEIVE_NO_NOTIFY } from '../utils/notifyMode'
import { QQ_FRIEND_DND_SNS_FLAG_KEY } from '../utils/qqNotificationSync'

test('oidbPbMini encodes 0xfd4_1 request and decodes hex response with pagination and DND flags', () => {
    const req = encodeFriendDndIncPullRequest(300, 12345)
    const decodedReq = decodeOidbBase(req)
    assert.equal(decodedReq.command, 0xfd4)
    assert.equal(decodedReq.subCommand, 1)
    assert.ok(decodedReq.body.length > 0)

    const friendDnd = encodeMessageField(101, [
        encodeVarintField(3, 10001),
        encodeMessageField(10002, [
            encodeVarintField(1, QQ_FRIEND_DND_SNS_FLAG_KEY),
            encodeBytesField(2, Buffer.from([0x01, 0x02, 0x03, 0x04, 0xff])),
        ]),
    ])
    const friendNormal = encodeMessageField(101, [
        encodeVarintField(3, 10002),
        encodeMessageField(10002, [
            encodeVarintField(1, QQ_FRIEND_DND_SNS_FLAG_KEY),
            encodeBytesField(2, Buffer.from([0x01, 0x02, 0x03, 0x04, 0x00])),
        ]),
    ])
    const cookie = encodeMessageField(2, [encodeVarintField(1, 20000)])
    const body = Buffer.concat([cookie, encodeVarintField(3, 0), friendDnd, friendNormal])
    const respHex = encodeOidbBase(0xfd4, 1, body).toString('hex')

    const decodedBase = decodeOidbBase(respHex)
    assert.equal(decodedBase.errorCode, 0)
    const parsed = decodeFriendDndIncPullResponse(decodedBase.body)
    assert.equal(parsed.nextUin, 20000)
    assert.equal(parsed.isEnd, false)
    assert.equal(parsed.rawCount, 2)
    assert.equal(parsed.modes.get(10001), NOTIFY_MODE_RECEIVE_NO_NOTIFY)
    assert.equal(parsed.modes.get(10002), NOTIFY_MODE_NOTIFY)
})
