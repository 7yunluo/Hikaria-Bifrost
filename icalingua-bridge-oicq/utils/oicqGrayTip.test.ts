import assert from 'node:assert/strict'
import test from 'node:test'
import {
    decodeXmlEntities,
    handleOicqSsoGrayTipPacket,
    isPokeGrayTip,
    parseGeneralGrayTip,
    renderFriendGrayTipForRoom,
    renderGeneralGrayTipText,
    resolveFriendPokeRoomId,
    type FriendGrayTipEventData,
} from './oicqGrayTip'

test('parseGeneralGrayTip handles missing, single, and repeated template params plus tips_seq_id', () => {
    const singleParam = parseGeneralGrayTip({
        1: 1,
        2: 1014,
        6: 2001,
        7: { 1: 'wording', 2: '你们已经是好友了，现在可以开始聊天了。' },
        8: Buffer.from('<gtip align="center"><nor txt="你们已经是好友了，现在可以开始聊天了。"/></gtip>'),
        9: 42,
        10: 9876543210123n,
    })
    assert.ok(singleParam)
    assert.equal(singleParam.busiType, 1)
    assert.equal(singleParam.busiId, 1014)
    assert.equal(singleParam.templId, 2001)
    assert.equal(singleParam.params.wording, '你们已经是好友了，现在可以开始聊天了。')
    assert.equal(singleParam.tipsSeqId, '9876543210123')
    assert.equal(singleParam.random, 42)
    assert.equal(isPokeGrayTip(singleParam), false)

    const zeroParam = parseGeneralGrayTip({
        1: 1,
        8: '对方已通过你的好友请求，现在可以开始聊天了。',
    })
    assert.ok(zeroParam)
    assert.deepEqual(zeroParam.params, {})
    assert.equal(renderGeneralGrayTipText(zeroParam), '对方已通过你的好友请求，现在可以开始聊天了。')
})

test('isPokeGrayTip distinguishes real pokes from non-poke 0x122 gray tips', () => {
    const realPoke = parseGeneralGrayTip({
        1: 12,
        2: 1061,
        7: [
            { 1: 'uin_str1', 2: '731766106' },
            { 1: 'uin_str2', 2: '100001' },
            { 1: 'action_str', 2: '拍了拍' },
            { 1: 'suffix_str', 2: '的头' },
        ],
    })
    assert.equal(isPokeGrayTip(realPoke), true)

    const nonPokeWithParams = parseGeneralGrayTip({
        1: 1,
        2: 1040,
        7: [
            { 1: 'uin', 2: '731766106' },
            { 1: 'report_id', 2: '9988' },
        ],
        8: '<gtip align="center"><nor txt="对方与你聊天较少，请注意核实对方身份，谨防诈骗。"/><url txt="举报" jp="https://example.com" col="3"/></gtip>',
    })
    assert.equal(isPokeGrayTip(nonPokeWithParams), false)

    const emptyActionBusi12 = parseGeneralGrayTip({
        1: 12,
        7: [
            { 1: 'uin_str1', 2: '731766106' },
            { 1: 'uin_str2', 2: '100001' },
        ],
        8: '<gtip><nor txt="对方撤回了一条拍一拍"/></gtip>',
    })
    assert.equal(isPokeGrayTip(emptyActionBusi12), false)
    assert.equal(renderGeneralGrayTipText(emptyActionBusi12), '对方撤回了一条拍一拍')
})

test('renderGeneralGrayTipText parses XML <gtip> with <nor>, <qq>, <url>, <img>, <face>, and entities', () => {
    const options = {
        selfUin: 100001,
        selfUid: 'u_self_uid_001',
        peerUin: 731766106,
        peerUid: 'u_peer_uid_731',
        peerName: '金蛋',
        resolveUinName: (uin: number) => (uin === 731766106 ? '金蛋' : uin === 888888 ? '小明' : undefined),
        resolveUidToUin: (uid: string) => (uid === 'u_other_uid_888' ? 888888 : undefined),
    }

    const newFriendXml = parseGeneralGrayTip({
        1: 1,
        8: '<gtip align="center"><nor txt="你已添加"/><qq uin="u_peer_uid_731" col="3" jp="731766106"/><nor txt="，现在可以开始聊天了。"/></gtip>',
    })
    assert.equal(renderGeneralGrayTipText(newFriendXml, options), '你已添加金蛋，现在可以开始聊天了。')

    const uidOnlyXml = parseGeneralGrayTip({
        1: 1,
        8: '<gtip align="center"><img src="https://example.com/icon.png"/><qq uin="u_self_uid_001" col="3"/><nor txt="和"/><qq uin="u_peer_uid_731" col="3"/><nor txt="点亮了"/><url txt="新朋友标识" jp="mqqapi://spark"/></gtip>',
    })
    assert.equal(renderGeneralGrayTipText(uidOnlyXml, options), '你和金蛋点亮了新朋友标识')

    const pairedAndEntitiesXml = parseGeneralGrayTip({
        1: 1,
        8: '&lt;gtip&gt;&lt;nor txt=&quot;你们通过&amp;quot;群聊&amp;quot;成为好友，&quot;/&gt;&lt;url jp=&quot;https://qq.com&quot;&gt;查看详情&lt;/url&gt;&lt;face type=&quot;1&quot; id=&quot;277&quot;/&gt;&lt;/gtip&gt;',
    })
    assert.equal(renderGeneralGrayTipText(pairedAndEntitiesXml, options), '你们通过"群聊"成为好友，查看详情[表情]')

    const safetyXml = parseGeneralGrayTip({
        1: 1,
        8: '<gtip align="center"><nor txt="对方与你聊天较少，请注意核实对方身份，谨防诈骗。"/><url txt="举报" jp="https://jubao.qq.com" col="3"/></gtip>',
    })
    assert.equal(renderGeneralGrayTipText(safetyXml, options), '对方与你聊天较少，请注意核实对方身份，谨防诈骗。举报')

    assert.equal(decodeXmlEntities('A &amp; B &lt;3&#39; &quot;ok&quot;'), `A & B <3' "ok"`)
})

test('renderGeneralGrayTipText parses JSON gray tips, AIO command tags, and param fallbacks', () => {
    const options = {
        selfUin: 100001,
        peerUin: 731766106,
        peerName: '金蛋',
        resolveUinName: (uin: number) => (uin === 731766106 ? '金蛋' : undefined),
    }

    const jsonItemsTip = parseGeneralGrayTip({
        1: 1,
        8: JSON.stringify({
            align: 'center',
            items: [
                { type: 'qq', uin: '100001' },
                { type: 'nor', txt: '已添加' },
                { type: 'qq', uin: '731766106' },
                { type: 'nor', txt: '为好友，现在可以开始聊天了' },
            ],
        }),
    })
    assert.equal(renderGeneralGrayTipText(jsonItemsTip, options), '你已添加金蛋为好友，现在可以开始聊天了')

    const jsonPlainTip = parseGeneralGrayTip({
        1: 4,
        8: JSON.stringify({
            gray_tip: '谨防兼职刷单、游戏交易等网络骗局，如有资金往来请谨慎操作。',
        }),
    })
    assert.equal(
        renderGeneralGrayTipText(jsonPlainTip, options),
        '谨防兼职刷单、游戏交易等网络骗局，如有资金往来请谨慎操作。',
    )

    const aioTip = parseGeneralGrayTip({
        1: 1,
        8: '恭喜<{"cmd":5,"data":"731766106","text":"金蛋"}>获得<{"cmd":1,"text":"畅聊之火"}>标识',
    })
    assert.equal(renderGeneralGrayTipText(aioTip, options), '恭喜金蛋获得畅聊之火标识')

    const paramPlaceholderTip = parseGeneralGrayTip({
        1: 1,
        7: [
            { 1: 'uin_str1', 2: '731766106' },
            { 1: 'source', 2: '群聊' },
        ],
        8: '$uin_str1$ 通过 ${source} 添加你为好友',
    })
    assert.equal(renderGeneralGrayTipText(paramPlaceholderTip, options), '金蛋 通过 群聊 添加你为好友')

    const emptyContentWordingTip = parseGeneralGrayTip({
        1: 1,
        7: [
            { 1: 'busi_extra', 2: '12345' },
            { 1: 'wording', 2: '你们已经是好友了，快打个招呼吧' },
        ],
    })
    assert.equal(renderGeneralGrayTipText(emptyContentWordingTip, options), '你们已经是好友了，快打个招呼吧')

    const pbReservXmlTip = parseGeneralGrayTip({
        1: 1,
        11: Buffer.from('<gtip><nor txt="以上是打招呼的内容"/></gtip>'),
    })
    assert.equal(renderGeneralGrayTipText(pbReservXmlTip, options), '以上是打招呼的内容')

    const opaqueParamsOnlyTip = parseGeneralGrayTip({
        1: 1,
        2: 9999,
        6: 8888,
        7: [
            { 1: 'busi_extra', 2: '12345' },
            { 1: 'jump_url', 2: 'mqqapi://forward' },
            { 1: 'uid', 2: 'u_opaque_uid_12345' },
        ],
        11: Buffer.from([0x08, 0x01, 0x12, 0x04, 0xde, 0xad, 0xbe, 0xef]),
    })
    assert.equal(renderGeneralGrayTipText(opaqueParamsOnlyTip, options), '')
})

test('renderFriendGrayTipForRoom applies room remark override and resolveFriendPokeRoomId handles all directions', () => {
    const eventData: FriendGrayTipEventData = {
        user_id: 731766106,
        time: 1766700000,
        content: '你已添加731766106，现在可以开始聊天了。',
        raw_content: '<gtip><nor txt="你已添加"/><qq uin="u_peer_uid_731"/><nor txt="，现在可以开始聊天了。"/></gtip>',
        busi_type: 1,
        busi_id: 1014,
        templ_id: 0,
        params: {},
        tips_seq_id: '123456',
        random: 0,
        uid_uin_map: { u_peer_uid_731: 731766106 },
    }
    const text = renderFriendGrayTipForRoom(eventData, {
        selfUin: 100001,
        peerUin: 731766106,
        peerName: '备注名金蛋',
        resolveUinName: (uin) => (uin === 731766106 ? '备注名金蛋' : undefined),
    })
    assert.equal(text, '你已添加备注名金蛋，现在可以开始聊天了。')

    // You poke friend (even if oicq set user_id = selfUin)
    assert.equal(
        resolveFriendPokeRoomId({ operator_id: 100001, target_id: 731766106, user_id: 100001 }, 100001),
        731766106,
    )
    // You poke yourself in friend's chat
    assert.equal(
        resolveFriendPokeRoomId({ operator_id: 100001, target_id: 100001, user_id: 731766106 }, 100001),
        731766106,
    )
    // Friend pokes you
    assert.equal(
        resolveFriendPokeRoomId({ operator_id: 731766106, target_id: 100001, user_id: 731766106 }, 100001),
        731766106,
    )
    // Friend pokes themselves
    assert.equal(
        resolveFriendPokeRoomId({ operator_id: 731766106, target_id: 731766106, user_id: 731766106 }, 100001),
        731766106,
    )
})

test('handleOicqSsoGrayTipPacket emits notice.friend.gray_tip for NT and legacy 0x122 and skips real pokes', async () => {
    const emitted: Array<{ name: string; data: any }> = []
    const client: any = {
        uin: 100001,
        uid: 'u_self_uid_001',
        sync_finished: true,
        config: { useNT: true },
        fl: new Map([[731766106, { user_id: 731766106, nickname: '金蛋', remark: '好友金蛋', uid: 'u_peer_uid_731' }]]),
        sl: new Map(),
        uid2uin_map: new Map(),
        logger: { debug: () => {} },
        em(name: string, data: any) {
            emitted.push({ name, data })
        },
    }

    const fakeTipBuf = Buffer.from('tip-nt')
    const fakePokeBuf = Buffer.from('poke-nt')
    const fakePb = {
        decode(buf: Buffer) {
            if (buf === fakeTipBuf) {
                return {
                    1: 1,
                    2: 1014,
                    6: 2001,
                    7: [
                        { 1: 'type', 2: 'first_chat' },
                        { 1: 'uin', 2: '731766106' },
                    ],
                    8: Buffer.from(
                        '<gtip align="center"><nor txt="你已添加"/><qq uin="u_peer_uid_731" col="3"/><nor txt="，现在可以开始聊天了。"/></gtip>',
                    ),
                    10: 555666777n,
                }
            }
            if (buf === fakePokeBuf) {
                return {
                    1: 12,
                    2: 1061,
                    7: [
                        { 1: 'uin_str1', 2: '731766106' },
                        { 1: 'uin_str2', 2: '100001' },
                        { 1: 'action_str', 2: '拍了拍' },
                    ],
                }
            }
            // Outer MsgPush envelope (self-initiated routing head: from=self, to=peer)
            const isPoke = buf.toString() === 'outer-poke'
            return {
                1: {
                    1: { 1: 100001, 2: 'u_self_uid_001', 5: 731766106, 6: 'u_peer_uid_731' },
                    2: { 1: 528, 3: 0x122, 6: 1766700123 },
                    3: { 2: { toBuffer: () => (isPoke ? fakePokeBuf : fakeTipBuf) } },
                },
            }
        },
    }

    const handledTip = await handleOicqSsoGrayTipPacket(
        client,
        { cmd: 'trpc.msg.olpush.OlPushService.MsgPush', payload: Buffer.from('outer-tip') },
        { pb: fakePb },
    )
    assert.equal(handledTip, true)
    assert.equal(emitted.length, 1)
    assert.equal(emitted[0].name, 'notice.friend.gray_tip')
    assert.equal(emitted[0].data.user_id, 731766106)
    assert.equal(emitted[0].data.time, 1766700123)
    assert.equal(emitted[0].data.tips_seq_id, '555666777')
    assert.equal(emitted[0].data.content, '你已添加好友金蛋，现在可以开始聊天了。')

    const handledPoke = await handleOicqSsoGrayTipPacket(
        client,
        { cmd: 'trpc.msg.olpush.OlPushService.MsgPush', payload: Buffer.from('outer-poke') },
        { pb: fakePb },
    )
    assert.equal(handledPoke, false)
    assert.equal(emitted.length, 1)

    // Legacy OnlinePush.ReqPush path when useNT === false
    client.config.useNT = false
    const fakeJce = {
        decode: () => ({
            2: [[731766106, 0, 528, 0, 0, 1766700456, Buffer.from('jce-item')]],
        }),
        decodeNested: () => ({ 0: 0x122, 10: fakeTipBuf }),
    }
    const handledLegacy = await handleOicqSsoGrayTipPacket(
        client,
        { cmd: 'OnlinePush.ReqPush', payload: Buffer.from('legacy-reqpush') },
        { pb: fakePb, jce: fakeJce },
    )
    assert.equal(handledLegacy, true)
    assert.equal(emitted.length, 2)
    assert.equal(emitted[1].name, 'notice.friend.gray_tip')
    assert.equal(emitted[1].data.user_id, 731766106)
    assert.equal(emitted[1].data.time, 1766700456)
})
