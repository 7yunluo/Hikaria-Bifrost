import assert from 'node:assert/strict'
import test from 'node:test'
import {
    decodeFriendDndIncPullResponse,
    decodeFriendNudgePush,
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

test('decodeFriendNudgePush parses 0x210_290 friend poke push and ignores non-target packets', () => {
    const param = (k: string, v: string) =>
        encodeMessageField(7, [encodeBytesField(1, Buffer.from(k)), encodeBytesField(2, Buffer.from(v))])
    const grayTip = Buffer.concat([
        encodeVarintField(1, 12),
        param('uin_str1', '10000'),
        param('uin_str2', '30001'),
        param('action_str', '戳了戳'),
        param('suffix_str', '的脸'),
    ])
    const message = Buffer.concat([
        encodeMessageField(1, [encodeVarintField(1, 10000), encodeVarintField(5, 30001)]),
        encodeMessageField(2, [encodeVarintField(1, 528), encodeVarintField(2, 290)]),
        encodeMessageField(3, [encodeBytesField(2, grayTip)]),
    ])
    const push = encodeMessageField(1, [message])

    const decoded = decodeFriendNudgePush(push)
    assert.deepEqual(decoded, {
        fromUin: 10000,
        toUin: 30001,
        operatorUin: 10000,
        targetUin: 30001,
        action: '戳了戳',
        suffix: '的脸',
    })

    // 非 0x210_290 包返回 null
    const nonNudgeMsg = Buffer.concat([
        encodeMessageField(2, [encodeVarintField(1, 528), encodeVarintField(2, 138)]),
        encodeMessageField(3, [encodeBytesField(2, grayTip)]),
    ])
    assert.equal(decodeFriendNudgePush(encodeMessageField(1, [nonNudgeMsg])), null)

    // 非 bizType=12 灰条返回 null
    const otherTip = Buffer.concat([encodeVarintField(1, 1), param('wording', 'hello')])
    const otherMsg = Buffer.concat([
        encodeMessageField(2, [encodeVarintField(1, 528), encodeVarintField(2, 290)]),
        encodeMessageField(3, [encodeBytesField(2, otherTip)]),
    ])
    assert.equal(decodeFriendNudgePush(encodeMessageField(1, [otherMsg])), null)
    assert.equal(decodeFriendNudgePush(Buffer.from([0xff, 0xff])), null)
})

test('encodeOidbBase includes field 12 only when isReserved is true', async () => {
    const { decodeRawPbFields } = await import('../utils/oidbPbMini')
    const normal = decodeRawPbFields(encodeOidbBase(0x12a9, 100, Buffer.from([1, 2])))
    assert.equal(
        normal.find((f) => f.fieldNo === 12),
        undefined,
    )
    const reserved = decodeRawPbFields(encodeOidbBase(0x93cf, 1, Buffer.from([3, 4]), true))
    assert.equal(reserved.find((f) => f.fieldNo === 12)?.varint, 1n)
})
