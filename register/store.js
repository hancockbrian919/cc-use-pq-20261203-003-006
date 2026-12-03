import { DatabaseSync } from 'node:sqlite'
import { Fault } from '../federation/contract.js'
import { commandDigest, hash } from '../federation/wire.js'
import { applyOperation, eventParticipants, initialCopy, operationReceipt } from '../exchange/custody.js'
import { activityPage, copyView } from '../exchange/visibility.js'
import { configure, statements, transaction } from './schema.js'
import { eventHash, genesis, verifyRegister } from './integrity.js'

function decodeCopy(row) {
  return row && { label: row.label, state: JSON.parse(row.state) }
}

function registerInventory(sql, inventory) {
  for (const copy of inventory) {
    const stored = sql.copy.get(copy.id)
    if (!stored) {
      sql.insertCopy.run(copy.id, copy.owner, copy.label, JSON.stringify(initialCopy(copy)))
    } else if (stored.owner !== copy.owner || stored.label !== copy.label) {
      throw new Error('已登记复本的归属或标签与馆站目录不一致：' + copy.id)
    }
  }
}

function setPolicy(sql, directory, policyHash) {
  const stored = sql.identity.get()
  if (!stored) {
    sql.insertIdentity.run(directory.audience, directory.revision, policyHash)
    return
  }
  if (stored.audience !== directory.audience) {
    throw new Error('台账与接力站接收范围不匹配')
  }
  if (stored.policy_revision > directory.revision
      || (stored.policy_revision === directory.revision && stored.policy_digest !== policyHash)) {
    throw new Error('馆站目录回退或同版内容变更')
  }
  if (stored.policy_revision < directory.revision) {
    sql.updatePolicy.run(directory.revision, policyHash)
  }
}

function ensureActivePolicy(sql, hash) {
  if (sql.identity.get().policy_digest !== hash) {
    throw new Fault(503, 'DIRECTORY_CHANGED', '接力站实例需重新读取馆站目录')
  }
}

function storedReceipt(entry) {
  const { receipt, request } = JSON.parse(entry.payload)
  return {
    ...receipt,
    intentDigest: request.intent,
    sequence: entry.sequence,
    eventDigest: entry.event_hash,
  }
}

function retrieveReceipt(entry, intent) {
  if (!entry) {
    return null
  }
  if (JSON.parse(entry.payload).request.intent !== intent) {
    throw new Fault(409, 'MESSAGE_ID_CONFLICT', '该馆已使用此通信编号提交不同办理内容')
  }
  return { receipt: storedReceipt(entry), repeated: true }
}

function saveOperation(sql, directory, actor, envelope, intent, previous, next, now) {
  const { action, keyId, messageId, body } = envelope
  if (action === 'dispatch' && sql.transfer.get(body.transferId)) {
    throw new Fault(409, 'TRANSFER_ID_CONFLICT', '调书编号已被使用')
  }
  if (action === 'inspect' && sql.inspection.get(actor.id, body.inspectionId)) {
    throw new Fault(409, 'INSPECTION_ID_CONFLICT', '本馆书况单编号已有记录')
  }
  const prior = sql.head.get()
  const sequence = (prior?.sequence ?? 0) + 1
  const previousHash = prior?.event_hash ?? genesis(directory.audience)
  const receipt = operationReceipt(previous, next, envelope, now, directory.revision)
  const participants = eventParticipants(previous, next)
  const request = { sender: actor.id, keyId, messageId, action, intent, sentAt: envelope.sentAt }
  const payload = { next, receipt, participants, request }
  const eventDigest = eventHash(directory.audience, sequence, previousHash, payload)
  sql.insertEvent.run(sequence, next.id, next.revision, actor.id, messageId, previousHash,
    eventDigest, JSON.stringify(payload))
  for (const participant of participants) {
    sql.addAccess.run(participant, sequence)
  }
  if (action === 'dispatch') {
    sql.startTransfer.run(body.transferId, next.id, sequence)
  } else if (action === 'inspect') {
    sql.addInspection.run(actor.id, body.inspectionId, sequence)
  } else if (action === 'shelve') {
    if (sql.closeTransfer.run(sequence, body.transferId, next.id).changes !== 1) {
      throw new Error('无法关闭台账中对应的调书记录')
    }
  }
  if (sql.changeCopy.run(next.revision, JSON.stringify(next), next.id, previous.revision).changes !== 1) {
    throw new Error('复本版本更新失败')
  }
  return { receipt: { ...receipt, intentDigest: intent, sequence, eventDigest }, repeated: false }
}

export class Register {
  constructor(path, directory, config) {
    this.db = new DatabaseSync(path)
    this.directory = directory
    this.policyHash = hash('library-directory-v1', config)
    try {
      configure(this.db)
      this.sql = statements(this.db)
      transaction(this.db, true, () => {
        setPolicy(this.sql, directory, this.policyHash)
        registerInventory(this.sql, directory.inventory)
        verifyRegister(this.db, directory.audience)
      })
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  commit(actor, envelope, now) {
    const { sql, db, directory } = this
    return transaction(db, true, () => {
      ensureActivePolicy(sql, this.policyHash)
      const intent = commandDigest(envelope)
      const prior = retrieveReceipt(sql.message.get(actor.id, envelope.messageId), intent)
      if (prior) {
        return prior
      }
      const previous = decodeCopy(sql.copy.get(envelope.body.copyId))?.state
      const next = applyOperation(previous, actor, envelope, directory, now)
      return saveOperation(sql, directory, actor, envelope, intent, previous, next, now)
    })
  }

  query(actor, envelope) {
    const { sql, db } = this
    const { body, action } = envelope
    return transaction(db, false, () => {
      ensureActivePolicy(sql, this.policyHash)
      if (action === 'receipt') {
        const entry = sql.message.get(actor.id, body.messageId)
        if (!entry) {
          throw new Fault(404, 'RECEIPT_UNAVAILABLE', '该馆没有这笔通信的成功回执')
        }
        return storedReceipt(entry)
      }
      if (action === 'status') {
        const row = decodeCopy(sql.copy.get(body.copyId))
        const historical = row && !!sql.hasHistory.get(actor.id, body.copyId)
        return copyView(row, actor, { historical })
      }
      const rows = body.copyId
        ? sql.copyActivity.all(actor.id, body.after, body.copyId, body.limit + 1)
        : sql.activity.all(actor.id, body.after, body.limit + 1)
      const events = rows.map(row => {
        const { receipt, request } = JSON.parse(row.payload)
        return { ...receipt, sequence: row.sequence, sender: request.sender, occurredAt: receipt.acceptedAt }
      })
      return activityPage(events, body, actor)
    })
  }

  check() {
    return transaction(this.db, false, () => verifyRegister(this.db, this.directory.audience))
  }

  close() {
    this.db.close()
  }
}
