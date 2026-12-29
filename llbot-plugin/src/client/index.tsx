import React, { useState } from 'react'
import { SchemaSettings, type WebUIPlugin } from '@luckylillia-dev/plugin-sdk/webui'

export const name = '@clansty/lucky-lillia-plugin-hikaria-bifrost'

const toHex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')

const KeyGenHelper = () => {
  const [keys, setKeys] = useState<{ pub: string; priv: string } | null>(null)
  const [error, setError] = useState('')

  const generate = async () => {
    setError('')
    try {
      const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])
      const pubRaw = await crypto.subtle.exportKey('raw', pair.publicKey)
      const privPkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey)
      // PKCS8 Ed25519 末尾 32 字节为原始私钥 seed
      const privRaw = privPkcs8.slice(-32)
      setKeys({ pub: toHex(pubRaw), priv: toHex(privRaw) })
    } catch (e) {
      setError(e instanceof Error ? e.message : '当前浏览器不支持 WebCrypto Ed25519')
    }
  }

  return (
    <div style={{ marginTop: 16, padding: 12, borderRadius: 8, border: '1px solid rgba(128,128,128,0.25)' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <strong>Ed25519 密钥对生成</strong>
        <button type="button" onClick={generate} style={{ padding: '4px 12px', cursor: 'pointer' }}>
          生成新密钥对
        </button>
      </div>
      {error && <div style={{ color: '#e5484d', marginTop: 8, fontSize: 12 }}>{error}</div>}
      {keys && (
        <div style={{ marginTop: 8, fontSize: 12, fontFamily: 'monospace', wordBreak: 'break-all' }}>
          <div>公钥（填入上方 pubKey）: {keys.pub}</div>
          <div style={{ marginTop: 4 }}>私钥（填入客户端）: {keys.priv}</div>
        </div>
      )}
    </div>
  )
}

const HikariaSettings = () => (
  <div>
    <SchemaSettings />
    <KeyGenHelper />
  </div>
)

const apply: WebUIPlugin = (ctx) => {
  ctx.page({
    id: 'hikaria-bifrost',
    title: 'Hikaria-Bifrost',
    icon: 'message-square',
    component: HikariaSettings,
    order: 15,
    settings: true,
  })
}

export default apply
