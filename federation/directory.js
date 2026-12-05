import { createPrivateKey, createPublicKey } from 'node:crypto'
import {
  ACTIONS, Fault, enumeration, identifier, integer, invalid, list, shape, text, unique,
} from './contract.js'
import { readLoadConfig } from './load-policy.js'
import { verifyEnvelope } from './wire.js'

const MEMBER_STATES = ['active', 'return-only', 'suspended']
const RETURN_ACTIONS = new Set([
  'return', 'shelve', 'inspect', 'status', 'receipt', 'activity',
  'reserve', 'reservation', 'lend',
])

function publicKey(value, field) {
  let key
  try {
    key = createPublicKey({ key: Buffer.from(text(value, field, 120), 'base64url'), format: 'der', type: 'spki' })
  } catch {
    invalid(field, '无法读取 Ed25519 公钥')
  }
  if (key.asymmetricKeyType !== 'ed25519'
      || key.export({ type: 'spki', format: 'der' }).toString('base64url') !== value) {
    invalid(field, '需要规范的 Ed25519 SPKI 公钥')
  }
  return key
}

function readKey(value) {
  shape(value, 'key', ['id', 'publicKey', 'notBefore', 'expiresAt', 'actions'], ['revokedAt'])
  identifier(value.id, 'key.id')
  integer(value.notBefore, 'key.notBefore')
  integer(value.expiresAt, 'key.expiresAt', value.notBefore + 1)
  if (Object.hasOwn(value, 'revokedAt')) {
    integer(value.revokedAt, 'key.revokedAt', value.notBefore)
  }
  const actions = unique(list(value.actions, 'key.actions', ACTIONS.length).map(action =>
    enumeration(action, 'key.actions', ACTIONS)), 'key.actions')
  if (actions.length === 0) {
    invalid('key.actions', '密钥需获准执行至少一种操作')
  }
  return {
    ...value,
    key: publicKey(value.publicKey, 'key.publicKey'),
    actions: new Set(actions),
  }
}

function readMember(value) {
  shape(value, 'member', ['id', 'mode', 'keys'])
  identifier(value.id, 'member.id')
  enumeration(value.mode, 'member.mode', MEMBER_STATES)
  const keys = list(value.keys, 'member.keys', 16).map(readKey)
  if (keys.length === 0) {
    invalid('member.keys', '馆站至少需要一把验证密钥')
  }
  unique(keys.map(key => key.id), 'member.keys')
  return {
    id: value.id,
    mode: value.mode,
    keys: new Map(keys.map(key => [key.id, key])),
  }
}

function readChannels(channels, members) {
  const result = new Map()
  for (const channel of list(channels, 'channels', 4096)) {
    shape(channel, 'channel', ['owner', 'borrower', 'returnHubs'])
    const owner = identifier(channel.owner, 'channel.owner')
    const borrower = identifier(channel.borrower, 'channel.borrower')
    if (!members.has(owner) || !members.has(borrower) || owner === borrower) {
      invalid('channel', '借阅通道应连接两个不同的登记馆站')
    }
    const key = owner + '/' + borrower
    if (result.has(key)) {
      invalid('channels', '出现重复馆际通道')
    }
    const hubs = unique(list(channel.returnHubs, 'channel.returnHubs', 64)
      .map(hub => identifier(hub, 'channel.returnHubs')), 'channel.returnHubs')
    for (const hub of hubs) {
      if (!members.has(hub) || hub === owner || hub === borrower) {
        invalid('channel.returnHubs', '代收馆应为通道双方以外的登记馆站')
      }
    }
    result.set(key, Object.freeze(hubs.sort()))
  }
  return result
}

function readInventory(inventory, members) {
  const copies = list(inventory, 'inventory', 100_000).map(value => {
    shape(value, 'copy', ['id', 'owner', 'label'])
    const id = identifier(value.id, 'copy.id')
    const owner = identifier(value.owner, 'copy.owner')
    if (!members.has(owner)) {
      invalid('copy.owner', '复本归属馆未登记')
    }
    return Object.freeze({ id, owner, label: text(value.label, 'copy.label', 120) })
  })
  unique(copies.map(copy => copy.id), 'inventory')
  return copies
}

export function readDirectory(config) {
  shape(config, 'directory', ['audience', 'revision', 'members', 'channels', 'inventory'],
    ['clockSkewMs', 'messageAgeMs', 'load'])
  const audience = identifier(config.audience, 'audience')
  const revision = integer(config.revision, 'revision', 1)
  const clockSkewMs = integer(config.clockSkewMs ?? 5_000, 'clockSkewMs', 0, 60_000)
  const messageAgeMs = integer(config.messageAgeMs ?? 120_000, 'messageAgeMs', 1_000, 600_000)
  const load = readLoadConfig(config.load)
  const rows = list(config.members, 'members', 128).map(readMember)
  unique(rows.map(member => member.id), 'members')
  unique(rows.flatMap(member => [...member.keys.values()].map(key => key.publicKey)), 'publicKey')
  const members = new Map(rows.map(row => [row.id, row]))
  const channels = readChannels(config.channels, members)
  const inventory = readInventory(config.inventory, members)
  return { audience, revision, clockSkewMs, messageAgeMs, load, members, channels, inventory }
}

export function readRelayKey(keyId, pem, directory) {
  identifier(keyId, 'relayKey')
  const key = createPrivateKey(pem)
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error('接力站签名需使用 Ed25519 私钥')
  }
  const publicKey = createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64url')
  for (const member of directory.members.values()) {
    if ([...member.keys.values()].some(item => item.publicKey === publicKey)) {
      throw new Error('接力站签名密钥不能同时充当馆站密钥')
    }
  }
  return { keyId, privateKey: key, publicKey }
}

export function authenticate(envelope, signature, directory, now) {
  if (envelope.audience !== directory.audience) {
    throw new Fault(401, 'WRONG_AUDIENCE', '消息的接收范围无效')
  }
  const member = directory.members.get(envelope.sender)
  const key = member?.keys.get(envelope.keyId)
  if (!key || now < key.notBefore || now >= key.expiresAt || now >= (key.revokedAt ?? Infinity)
      || envelope.sentAt < key.notBefore || envelope.sentAt >= key.expiresAt) {
    throw new Fault(401, 'KEY_UNAVAILABLE', '馆站签名密钥当前不可用')
  }
  verifyEnvelope(envelope, signature, key.key)
  if (envelope.sentAt > now + directory.clockSkewMs || envelope.sentAt < now - directory.messageAgeMs) {
    throw new Fault(401, 'MESSAGE_TIME', '请求超出接力站接收时间范围')
  }
  if (member.mode === 'suspended' || (member.mode === 'return-only' && !RETURN_ACTIONS.has(envelope.action))
      || !key.actions.has(envelope.action)) {
    throw new Fault(403, 'ACTION_RESTRICTED', '当前馆站或密钥无此操作权限')
  }
  return { id: member.id, mode: member.mode, keyId: key.id }
}

export function approveDispatch(directory, owner, borrower) {
  const channel = directory.channels.get(owner + '/' + borrower)
  if (!channel || directory.members.get(borrower)?.mode !== 'active') {
    throw new Fault(403, 'CHANNEL_UNAVAILABLE', '借阅馆当前无法接收新调书')
  }
  return channel
}
