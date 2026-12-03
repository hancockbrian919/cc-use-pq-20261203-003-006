import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { readEnvelope } from '../federation/contract.js'
import { readDirectory } from '../federation/directory.js'
import { decodeJson } from '../federation/json.js'
import { commandDigest, requestDigest, verifyResponse } from '../federation/wire.js'
import { checkEnrollment, createKeyPair } from '../tools/provision.js'
import { copy, dispatch, fault, setup } from './support.js'

test('签名覆盖接收范围、动作、消息内容和回执绑定', async t => {
  const rig = await setup(t)
  const live = await rig.start()
  const station = live.station('river-lib')
  const envelope = station.envelope('dispatch', dispatch, 'signed-demo')
  assert.equal(readEnvelope(envelope).length, 64)
  const tampered = {
    ...envelope,
    body: { ...envelope.body, borrower: 'lake-lib' },
  }
  const invalid = await live.post(tampered)
  assert.equal(invalid.status, 401)
  assert.equal(invalid.body.error.code, 'SIGNATURE_INVALID')
  const wrongDestination = await live.post({ ...envelope, audience: 'other-federation' })
  assert.equal(wrongDestination.body.error.code, 'WRONG_AUDIENCE')
  const outsider = live.station('lake-lib', { keyId: 'key-river-lib' }, rig.bundle.stations['river-lib'].pem)
  const wrongSigner = await live.post(outsider.envelope('dispatch', dispatch, envelope.messageId))
  assert.equal(wrongSigner.body.error.code, 'KEY_UNAVAILABLE')
  assert.equal(live.instance.check().sequence, 0)

  const reply = await station.exchange(envelope)
  const expected = {
    audience: envelope.audience,
    recipient: envelope.sender,
    messageId: envelope.messageId,
    action: envelope.action,
    relayKey: rig.bundle.relayKeyId,
    requestDigest: requestDigest(envelope),
  }
  assert.equal(verifyResponse(reply.body, station.settings.relayKey, expected), true)
  assert.equal(verifyResponse({ ...reply.body, issuedAt: 0 }, station.settings.relayKey, expected), false)
  assert.equal(verifyResponse(reply.body, station.settings.relayKey, { ...expected, messageId: 'other-msg' }), false)
  assert.equal(reply.body.result.receipt.intentDigest, commandDigest(envelope))
  assert.equal(live.instance.check().sequence, 1)
})

test('严格输入解码拒绝重复键、歧义数值、错误编码与超限消息', async t => {
  const rig = await setup(t)
  const live = await rig.start()
  const station = live.station('river-lib')
  const envelope = station.envelope('status', { copyId: 'copy-river' })
  const serialized = JSON.stringify(envelope)
  const invalidBodies = [
    serialized.replace('"version":1', '"version":1,"version":1'),
    serialized.replace('"version":1', '"version":1e0'),
    serialized.replace('"version":1', '"version":1.0'),
    serialized.replace('"version":1', '"version":9007199254740993'),
    serialized.replace('"copyId":', '"copy\\u0049d":"different","copyId":'),
    new Uint8Array([0xc3, 0x28]),
    '['.repeat(26) + '0' + ']'.repeat(26),
    '{"body":{}}garbage',
  ]
  for (const raw of invalidBodies) {
    const reply = await live.post(raw)
    assert.equal(reply.status, 400, JSON.stringify(raw))
    assert.equal(reply.body.error.code, 'MALFORMED_JSON')
  }
  const media = await live.post(serialized, { 'content-type': 'text/plain' })
  assert.equal(media.status, 415)
  assert.equal(media.body.error.code, 'CONTENT_TYPE')
  const coding = await live.post(serialized, {
    'content-type': 'application/json',
    'content-encoding': 'gzip',
  })
  assert.equal(coding.body.error.code, 'CONTENT_ENCODING')
  const extra = await live.post({ ...envelope, patronName: '不属于馆站协议的字段' })
  assert.equal(extra.body.error.code, 'INVALID_INPUT')
  const oversized = await live.post(' '.repeat(8193))
  assert.equal(oversized.status, 413)
  assert.equal(oversized.headers.get('cache-control'), 'no-store')
  assert.equal(live.instance.check().sequence, 0)
  assert.deepEqual({ ...decodeJson(Buffer.from('{"receiver":"河馆","number":1}')) },
    { receiver: '河馆', number: 1 })
})

test('当前密钥撤销先于历史回执补领，替换密钥仍可按原馆身份补领', async t => {
  const rig = await setup(t)
  const original = await rig.start()
  const initial = await original.station('river-lib').send('dispatch', dispatch, 'old-key-send')
  const key = createKeyPair()
  const next = checkEnrollment(rig.bundle.directory, {
    member: 'river-lib',
    keyId: 'key-new-river',
    publicKey: key.publicKey,
    starts: rig.time.now,
    expires: rig.time.now + 300_000,
    actions: ['receipt', 'status'],
  })
  next.members.find(member => member.id === 'river-lib').keys[0].revokedAt = rig.time.now
  assert.throws(() => checkEnrollment(next, {
    member: 'garden-lib',
    keyId: 'alias-key',
    publicKey: key.publicKey,
    starts: rig.time.now,
    expires: rig.time.now + 300_000,
    actions: ['receipt'],
  }), /重复标识/)
  const updated = await rig.start({ config: next })
  const oldKey = updated.station('river-lib')
  const refused = await updated.post(oldKey.envelope('receipt', { messageId: 'old-key-send' }))
  assert.equal(refused.status, 401)
  assert.equal(refused.body.error.code, 'KEY_UNAVAILABLE')
  const readOnly = updated.station('river-lib', { keyId: 'key-new-river' }, key.pem)
  const receipt = await readOnly.send('receipt', { messageId: 'old-key-send' })
  assert.deepEqual(receipt.body.result, initial.body.result.receipt)
  const blockedWrite = await updated.post(readOnly.envelope('dispatch', dispatch, 'new-key-write'))
  assert.equal(blockedWrite.status, 403)
  assert.equal(blockedWrite.body.error.code, 'ACTION_RESTRICTED')
  const premature = updated.station('river-lib', { keyId: 'key-new-river' }, key.pem, () => rig.time.now + 6000)
  const future = await updated.post(premature.envelope('status', { copyId: 'copy-river' }))
  assert.equal(future.body.error.code, 'MESSAGE_TIME')
  rig.time.now += 300_000
  const expired = await updated.post(readOnly.envelope('status', { copyId: 'copy-river' }))
  assert.equal(expired.body.error.code, 'KEY_UNAVAILABLE')
  assert.equal(updated.instance.check().sequence, 1)
})

test('馆站客户端区分已签名业务拒绝和无法确认的远端返回', async t => {
  const rig = await setup(t)
  const live = await rig.start()
  const station = live.station('river-lib')
  await assert.rejects(station.send('shelve', { ...copy, expectedRevision: 0 }), fault(409, 'TRANSFER_CONFLICT'))
  const successEnvelope = station.envelope('dispatch', dispatch)
  const { body } = await station.exchange(successEnvelope)
  const mock = createServer((request, response) => {
    request.resume()
    response.writeHead(201, { 'content-type': 'application/json' })
    response.end(JSON.stringify(body))
  })
  t.after(() => new Promise(resolve => mock.close(resolve)))
  await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve))
  const substituted = live.station('river-lib', { endpoint: 'http://127.0.0.1:' + mock.address().port })
  await assert.rejects(substituted.send('dispatch', dispatch), fault(201, 'UNVERIFIED_RESPONSE', false))
  assert.throws(() => live.station('river-lib', { endpoint: 'http://192.0.2.1' }), /HTTPS/)
  assert.throws(() => live.station('river-lib', { endpoint: live.endpoint + '/wrong' }), /源地址/)
  const mismatchedStatus = createServer((request, response) => {
    request.resume()
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(body))
  })
  t.after(() => new Promise(resolve => mismatchedStatus.close(resolve)))
  await new Promise(resolve => mismatchedStatus.listen(0, '127.0.0.1', resolve))
  const swapped = live.station('river-lib', { endpoint: 'http://127.0.0.1:' + mismatchedStatus.address().port })
  await assert.rejects(swapped.exchange(successEnvelope), fault(200, 'RESPONSE_STATUS', false))
})

test('目录校验拒绝馆站重用公钥和归还协定引用错误', async t => {
  const rig = await setup(t)
  const config = rig.bundle.directory
  assert.equal(readDirectory(config).channels.size, 2)
  const reused = structuredClone(config)
  reused.members[1].keys[0].publicKey = reused.members[0].keys[0].publicKey
  assert.throws(() => readDirectory(reused), /重复标识/)
  const missingHub = structuredClone(config)
  missingHub.channels[0].returnHubs = ['unlisted-hub']
  assert.throws(() => readDirectory(missingHub), /代收馆/)
  const same = structuredClone(config)
  same.channels.push(same.channels[0])
  assert.throws(() => readDirectory(same), /重复馆际通道/)
  const missingOwner = structuredClone(config)
  missingOwner.inventory[0].owner = 'missing-lib'
  assert.throws(() => readDirectory(missingOwner), /归属馆未登记/)
})
