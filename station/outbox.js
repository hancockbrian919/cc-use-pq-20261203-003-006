import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, mkdir, open, readFile, readdir, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Fault, OPERATIONS, identifier, readEnvelope, shape } from '../federation/contract.js'
import { decodeJson } from '../federation/json.js'
import { canonical, commandDigest, verifyResponse } from '../federation/wire.js'

const MSG = /^([a-z][a-z0-9-]{1,47})\.intent\.json$/

async function syncDirectory(directory) {
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY)
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function saveOnce(directory, name, data) {
  const temporary = join(directory, '.' + randomUUID() + '.stage')
  const file = await open(temporary, 'wx', 0o600)
  try {
    try {
      await file.writeFile(JSON.stringify(data) + '\n', 'utf8')
      await file.sync()
    } finally {
      await file.close()
    }
    try {
      await link(temporary, join(directory, name))
    } catch (error) {
      if (error.code === 'EEXIST') {
        return false
      }
      throw error
    }
    await syncDirectory(directory)
    return true
  } finally {
    await unlink(temporary)
  }
}

async function jsonIfPresent(path) {
  try {
    return decodeJson(await readFile(path))
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error
    }
    return null
  }
}

function intentFrom(envelope) {
  const { audience, sender, action, body, messageId } = envelope
  return { audience, sender, action, body, messageId, digest: commandDigest(envelope) }
}

function validateIntent(intent, messageId, client) {
  shape(intent, 'intent', ['audience', 'sender', 'action', 'body', 'messageId', 'digest'])
  const { audience, sender } = client.settings
  if (intent.sender !== sender || intent.audience !== audience || intent.messageId !== messageId) {
    throw new Error('待发记录与当前馆站、接收范围或通信编号不一致')
  }
  if (!OPERATIONS.includes(intent.action) || commandDigest(intent) !== intent.digest) {
    throw new Error('待发记录的操作或摘要无效')
  }
  return intent
}

function mismatch() {
  return new Fault(409, 'OUTBOX_ID_CONFLICT', '待发目录已使用此通信编号登记其他办理')
}

function repeatedReceipt(result, intent) {
  const { transferId, copyId } = intent.body
  if (!result || result.intentDigest !== intent.digest || result.action !== intent.action || result.copyId !== copyId
      || result.transferId !== transferId || result.revision !== intent.body.expectedRevision + 1) {
    throw new Error('补领回执与待发记录的办理内容不一致')
  }
  return result
}

function verifyAcknowledgment(acknowledgment, receipt, intent, settings) {
  const expected = {
    audience: intent.audience,
    recipient: intent.sender,
    relayKey: settings.relayKeyId,
    requestDigest: acknowledgment.requestDigest,
    messageId: acknowledgment.messageId,
    action: acknowledgment.action,
  }
  const direct = acknowledgment.action === intent.action && acknowledgment.messageId === intent.messageId
    && [200, 201].includes(acknowledgment.status)
  const recovered = acknowledgment.action === 'receipt' && acknowledgment.status === 200
  if ((!direct && !recovered) || !verifyResponse(acknowledgment, settings.relayKey, expected)) {
    throw new Error('本地回执签章无法核验')
  }
  const signed = direct ? acknowledgment.result.receipt : acknowledgment.result
  if (canonical(signed) !== canonical(receipt)) {
    throw new Error('本地回执内容与接力站签章不符')
  }
}

function verifyStored(response, intent, settings) {
  shape(response, 'outboxReceipt', ['intentDigest', 'receipt', 'acknowledgment'])
  if (response.intentDigest !== intent.digest) {
    throw new Error('本地回执与待发记录不一致')
  }
  repeatedReceipt(response.receipt, intent)
  verifyAcknowledgment(response.acknowledgment, response.receipt, intent, settings)
  return response
}

export class Outbox {
  constructor(root, client) {
    this.client = client
    this.directory = join(resolve(root), client.settings.audience, client.settings.sender)
  }

  async open() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
  }

  intentName(id) {
    return identifier(id, 'messageId') + '.intent.json'
  }

  receiptName(id) {
    return identifier(id, 'messageId') + '.receipt.json'
  }

  async stage(action, body, id, { reservationId = null } = {}) {
    if (!OPERATIONS.includes(action)) {
      throw new Error('只有改变复本状态的消息进入待发目录')
    }
    const name = this.intentName(id)
    const stagedBody = reservationId === null ? body : { ...body, reservationId }
    const envelope = this.client.envelope(action, stagedBody, id)
    readEnvelope(envelope)
    const intent = intentFrom(envelope)
    await this.open()
    if (!(await saveOnce(this.directory, name, intent))) {
      const prior = await this.load(id)
      if (prior.digest !== intent.digest) {
        throw mismatch()
      }
    }
    return intent
  }

  async load(id) {
    const intent = await jsonIfPresent(join(this.directory, this.intentName(id)))
    if (!intent) {
      throw new Fault(404, 'OUTBOX_UNAVAILABLE', '通信编号未在当前馆站的待发目录登记')
    }
    return validateIntent(intent, id, this.client)
  }

  async existing(intent) {
    const response = await jsonIfPresent(join(this.directory, this.receiptName(intent.messageId)))
    return response ? verifyStored(response, intent, this.client.settings) : null
  }

  async finish(intent, receipt, acknowledgment) {
    const completed = {
      intentDigest: intent.digest,
      receipt: repeatedReceipt(receipt, intent),
      acknowledgment,
    }
    if (await saveOnce(this.directory, this.receiptName(intent.messageId), completed)) {
      return completed
    }
    const existing = await this.existing(intent)
    if (existing.receipt.eventDigest !== receipt.eventDigest) {
      throw new Error('本地回执与接力站确认的事件不一致')
    }
    return existing
  }

  async deliver(id) {
    const intent = await this.load(id)
    const local = await this.existing(intent)
    if (local) {
      return local
    }
    const { body } = await this.client.send(intent.action, intent.body, intent.messageId)
    return this.finish(intent, body.result.receipt, body)
  }

  async recover(id) {
    const intent = await this.load(id)
    const local = await this.existing(intent)
    if (local) {
      return local
    }
    const { body } = await this.client.send('receipt', { messageId: id })
    return this.finish(intent, body.result, body)
  }

  async list() {
    try {
      const files = await readdir(this.directory)
      const ids = files.flatMap(name => {
        const found = MSG.exec(name)
        return found ? [found[1]] : []
      }).sort()
      return await Promise.all(ids.map(async id => {
        const intent = await this.load(id)
        const local = await this.existing(intent)
        return {
          messageId: id,
          action: intent.action,
          copyId: intent.body.copyId,
          state: local ? 'confirmed' : 'pending',
        }
      }))
    } catch (error) {
      if (error.code === 'ENOENT') {
        return []
      }
      throw error
    }
  }
}
