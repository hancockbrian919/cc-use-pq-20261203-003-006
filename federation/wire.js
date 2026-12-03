import { createHash, sign, verify } from 'node:crypto'
import { Fault, messageFields, readEnvelope } from './contract.js'

export function canonical(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean'
      || Number.isSafeInteger(value)) {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonical).join(',') + ']'
  }
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key =>
      JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'
  }
  throw new TypeError('无法规范化该类型')
}

export function hash(domain, value) {
  return createHash('sha256').update(domain).update('\n').update(canonical(value)).digest('hex')
}

function messageBytes(envelope) {
  return Buffer.from('library-custody-message-v1\n' + canonical(messageFields(envelope)))
}

function responseBytes(response) {
  return Buffer.from('library-custody-response-v1\n' + canonical(response))
}

export function signEnvelope(fields, privateKey) {
  const signature = sign(null, messageBytes(fields), privateKey).toString('base64url')
  const envelope = { ...fields, signature }
  readEnvelope(envelope)
  return envelope
}

export function verifyEnvelope(envelope, signature, publicKey) {
  if (!verify(null, messageBytes(envelope), publicKey, signature)) {
    throw new Fault(401, 'SIGNATURE_INVALID', '通信签名无法核验')
  }
}

export function signResponse(response, relay) {
  return {
    ...response,
    relayKey: relay.keyId,
    signature: sign(null, responseBytes({ ...response, relayKey: relay.keyId }), relay.privateKey)
      .toString('base64url'),
  }
}

export function verifyResponse(value, publicKey, expected) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.signature !== 'string') {
    return false
  }
  const { signature, ...response } = value
  const bytes = Buffer.from(signature, 'base64url')
  return bytes.length === 64 && bytes.toString('base64url') === signature
    && response.version === 1 && response.relayKey === expected.relayKey
    && response.audience === expected.audience && response.recipient === expected.recipient
    && response.messageId === expected.messageId && response.action === expected.action
    && response.requestDigest === expected.requestDigest
    && verify(null, responseBytes(response), publicKey, bytes)
}

export function commandDigest(envelope) {
  const { audience, sender, messageId, action, body } = envelope
  return hash('library-custody-intent-v1', { audience, sender, messageId, action, body })
}

export function requestDigest(envelope) {
  return hash('library-custody-request-v1', messageFields(envelope))
}
