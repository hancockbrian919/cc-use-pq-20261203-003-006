import { createPrivateKey, createPublicKey, randomUUID } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { identifier, integer, invalid, shape, text } from '../federation/contract.js'
import { decodeJson } from '../federation/json.js'
import { requestDigest, signEnvelope, verifyResponse } from '../federation/wire.js'

const RESPONSE_LIMIT = 262_144
const REQUEST_LIMIT = 8192
const LOOPBACK = new Set(['127.0.0.1', '[::1]'])

export class RelayReplyError extends Error {
  constructor(message, { status, code, authenticated = false, deferred = false, retryAfterMs = null } = {}) {
    super(message)
    this.name = 'RelayReplyError'
    this.status = status
    this.code = code
    this.authenticated = authenticated
    this.deferred = deferred
    this.retryAfterMs = retryAfterMs
  }
}

export function isDeferredCode(code) {
  return typeof code === 'string' && code.startsWith('CAPACITY_')
}

function parseEndpoint(endpoint) {
  const url = new URL(text(endpoint, 'endpoint', 512))
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    invalid('endpoint', '应提供接力站服务源地址')
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
    invalid('endpoint', '馆际服务地址需要 HTTPS')
  }
  return new URL('/v1/messages', url)
}

function relayPublicKey(encoding) {
  const value = text(encoding, 'relayPublicKey', 120)
  const key = createPublicKey({ key: Buffer.from(value, 'base64url'), format: 'der', type: 'spki' })
  if (key.asymmetricKeyType !== 'ed25519'
      || key.export({ type: 'spki', format: 'der' }).toString('base64url') !== value) {
    invalid('relayPublicKey', '应提供规范的 Ed25519 SPKI 公钥')
  }
  return key
}

export function stationSettings(value) {
  shape(value, 'station', ['endpoint', 'audience', 'sender', 'keyId', 'relayKeyId', 'relayPublicKey'],
    ['timeoutMs'])
  return {
    url: parseEndpoint(value.endpoint),
    audience: identifier(value.audience, 'audience'),
    sender: identifier(value.sender, 'sender'),
    keyId: identifier(value.keyId, 'keyId'),
    relayKeyId: identifier(value.relayKeyId, 'relayKeyId'),
    relayKey: relayPublicKey(value.relayPublicKey),
    timeoutMs: integer(value.timeoutMs ?? 8000, 'timeoutMs', 50, 30_000),
  }
}

function failed(message, code, status) {
  return new RelayReplyError(message, { code, status })
}

function responseBody(response, done, fail) {
  const chunks = []
  let bytes = 0
  const status = response.statusCode
  response.on('error', fail)
  response.on('aborted', () => fail(failed('接力站响应未完整返回', 'RESPONSE_ABORTED', status)))
  response.on('data', chunk => {
    bytes += chunk.length
    if (bytes > RESPONSE_LIMIT) {
      fail(failed('接力站响应超出接收大小', 'RESPONSE_LIMIT', status))
      response.destroy()
      return
    }
    chunks.push(chunk)
  })
  response.once('end', () => {
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(response.headers['content-type'] ?? '')
        || response.headers['content-encoding']) {
      fail(failed('接力站响应格式无效', 'RESPONSE_FORMAT', status))
      return
    }
    try {
      done({ status, body: decodeJson(Buffer.concat(chunks)) })
    } catch {
      fail(failed('接力站返回了无法解析的响应', 'RESPONSE_FORMAT', status))
    }
  })
}

function post(settings, envelope, ca) {
  const bytes = Buffer.from(JSON.stringify(envelope))
  if (bytes.length > REQUEST_LIMIT) {
    throw failed('发送内容超过接力站消息大小', 'REQUEST_LIMIT')
  }
  const secure = settings.url.protocol === 'https:'
  return new Promise((resolve, reject) => {
    let timer
    const finish = value => {
      clearTimeout(timer)
      resolve(value)
    }
    const fail = error => {
      clearTimeout(timer)
      reject(error)
    }
    const send = secure ? httpsRequest : httpRequest
    const request = send(settings.url, {
      method: 'POST',
      ...(secure ? { ca, minVersion: 'TLSv1.2' } : {}),
      headers: { 'content-type': 'application/json', 'content-length': bytes.length },
    }, response => responseBody(response, finish, fail))
    timer = setTimeout(() => {
      request.destroy(failed('未及时收到接力站确认', 'RESPONSE_TIMEOUT'))
    }, settings.timeoutMs)
    request.once('error', error => {
      fail(error instanceof RelayReplyError ? error : failed('接力站通信未完成', error.code ?? 'COMMUNICATION'))
    })
    request.end(bytes)
  })
}

function decodeReply(status, body, settings, envelope) {
  const expected = {
    relayKey: settings.relayKeyId,
    audience: settings.audience,
    recipient: settings.sender,
    action: envelope.action,
    messageId: envelope.messageId,
    requestDigest: requestDigest(envelope),
  }
  // 身份核验阶段的暂缓响应按协议不签名：仍是“结果未明”，但要明确识别为可稍后重试的暂缓。
  if (!verifyResponse(body, settings.relayKey, expected)) {
    const code = body?.error?.code
    if (status >= 400 && isDeferredCode(code)) {
      throw new RelayReplyError(body.error?.message ?? '接力站暂缓办理', {
        status, code, authenticated: false, deferred: true,
        retryAfterMs: body.error?.details?.retryAfterMs ?? null,
      })
    }
    throw failed('无法确认接力站响应的签名或请求归属', 'UNVERIFIED_RESPONSE', status)
  }
  if (body.status !== status) {
    throw failed('接力站响应状态与其签名不一致', 'RESPONSE_STATUS', status)
  }
  if (status >= 400) {
    const code = body.error?.code ?? 'REJECTED'
    throw new RelayReplyError(body.error?.message ?? '接力站拒绝办理', {
      status,
      code,
      authenticated: true,
      deferred: isDeferredCode(code),
      retryAfterMs: body.error?.details?.retryAfterMs ?? null,
    })
  }
  if (![200, 201].includes(status) || !Object.hasOwn(body, 'result')) {
    throw failed('接力站未提供有效办理结果', 'RESPONSE_RESULT', status)
  }
  return { status, body }
}

export class StationClient {
  constructor(settings, keyInput, { ca, clock = Date.now } = {}) {
    this.settings = stationSettings(settings)
    this.key = keyInput?.type === 'private' ? keyInput : createPrivateKey(keyInput)
    if (this.key.asymmetricKeyType !== 'ed25519') {
      throw new Error('馆站签名需使用 Ed25519 私钥')
    }
    this.ca = ca
    this.clock = clock
  }

  envelope(action, body, messageId = 'msg-' + randomUUID()) {
    const { audience, sender, keyId } = this.settings
    return signEnvelope({
      version: 1,
      audience,
      sender,
      keyId,
      sentAt: this.clock(),
      messageId,
      action,
      body,
    }, this.key)
  }

  async exchange(envelope) {
    const { sender, audience, keyId } = this.settings
    if (envelope.sender !== sender || envelope.audience !== audience || envelope.keyId !== keyId) {
      throw new Error('消息的馆站、目标或密钥与发送配置不符')
    }
    const reply = await post(this.settings, envelope, this.ca)
    return decodeReply(reply.status, reply.body, this.settings, envelope)
  }

  send(action, body, messageId) {
    return this.exchange(this.envelope(action, body, messageId))
  }
}
