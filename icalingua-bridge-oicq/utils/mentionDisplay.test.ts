import assert from 'node:assert/strict'
import test from 'node:test'
import { isPlaceholderAtText, pickUsableAtName, resolveAtDisplayText } from './mentionDisplay'

test('isPlaceholderAtText detects empty, @-only, and raw-QQ mention labels', () => {
    assert.equal(isPlaceholderAtText(undefined, 762300446), true)
    assert.equal(isPlaceholderAtText('', 762300446), true)
    assert.equal(isPlaceholderAtText('@', 762300446), true)
    assert.equal(isPlaceholderAtText('@762300446', 762300446), true)
    assert.equal(isPlaceholderAtText('762300446', 762300446), true)
    assert.equal(isPlaceholderAtText('  @762300446  ', 762300446), true)
    assert.equal(isPlaceholderAtText('@猫娘', 762300446), false)
    assert.equal(isPlaceholderAtText('@all', 'all'), true)
    assert.equal(isPlaceholderAtText('@0', 0), true)
    assert.equal(isPlaceholderAtText('@全体成员', 'all'), false)
})

test('pickUsableAtName strips leading @ and rejects empty or raw-QQ placeholders', () => {
    assert.equal(pickUsableAtName('@猫娘', 762300446), '猫娘')
    assert.equal(pickUsableAtName('  云洛  ', 762300446), '云洛')
    assert.equal(pickUsableAtName('762300446', 762300446), null)
    assert.equal(pickUsableAtName('@762300446', 762300446), null)
    assert.equal(pickUsableAtName('@', 762300446), null)
    assert.equal(pickUsableAtName(undefined, 762300446), null)
})

test('resolveAtDisplayText resolves @<qq> placeholder via group member card/nickname', async () => {
    let lookupCalls = 0
    const adapter = {
        _getGroupMemberInfo: async (group: number, member: number) => {
            lookupCalls++
            assert.equal(group, 123456)
            assert.equal(member, 762300446)
            return { card: '云洛', nickname: '小洛' }
        },
        getUin: () => 762300446,
        getNickname: () => '自身昵称',
    }

    assert.equal(await resolveAtDisplayText('@762300446', 762300446, -123456, adapter), '@云洛')
    assert.equal(await resolveAtDisplayText('@', 762300446, -123456, adapter), '@云洛')
    assert.equal(await resolveAtDisplayText(undefined, 762300446, -123456, adapter), '@云洛')
    assert.equal(lookupCalls, 3)

    // Non-placeholder display name should be preserved without querying group member info
    assert.equal(await resolveAtDisplayText('@猫娘', 762300446, -123456, adapter), '@猫娘')
    assert.equal(lookupCalls, 3)
})

test('resolveAtDisplayText falls back to self nickname and friend info when group lookup fails', async () => {
    const adapter = {
        _getGroupMemberInfo: async () => {
            throw new Error('member lookup failed')
        },
        getUin: () => 762300446,
        getNickname: () => '云洛本人',
        getFriendInfo: async (uin: number) =>
            uin === 10002 ? { remark: '好友备注', nickname: '好友昵称' } : { nickname: String(uin) },
    }

    assert.equal(await resolveAtDisplayText('@762300446', 762300446, -123456, adapter), '@云洛本人')
    assert.equal(await resolveAtDisplayText('@10002', 10002, -123456, adapter), '@好友备注')
    assert.equal(await resolveAtDisplayText('@99999', 99999, -123456, adapter), '@99999')
    assert.equal(await resolveAtDisplayText('@all', 'all', -123456, adapter), '@全体成员')
})
