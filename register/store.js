import { DatabaseSync } from 'node:sqlite'
import { Fault } from '../federation/contract.js'
import { commandDigest, hash } from '../federation/wire.js'
import { scopeAllows, laneForAction } from '../federation/load-policy.js'
import { applyOperation, eventParticipants, initialCopy, operationReceipt } from '../exchange/custody.js'
import { activityPage, copyView } from '../exchange/visibility.js'
import { reservationDigest, reservationView } from '../exchange/appointments.js'
import { configure, statements, transaction } from './schema.js'
import { eventHash, genesis, verifyRegister } from './integrity.js'
import { LoadLedger } from './load-ledger.js'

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
      this.ledger = new LoadLedger(this.db)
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

  // 预约一次有范围的处理机会。预约只承诺容量机会，不替代签章与当前许可核验。
  reserve(actor, envelope, now) {
    const { sql, db, directory } = this
    const body = envelope.body
    const intent = commandDigest(envelope)
    return transaction(db, true, () => {
      ensureActivePolicy(sql, this.policyHash)
      const existing = sql.reservation.get(body.reservationId)
      if (existing) {
        if (existing.request_digest !== intent || existing.owner !== actor.id) {
          throw new Fault(409, 'RESERVATION_ID_CONFLICT', '该预约编号已用于其他安排或其他馆站')
        }
        return { reservation: reservationView(existing, now), repeated: true }
      }
      const active = sql.countActiveReservations.get(actor.id, now).n
      const limit = directory.load.reservationMaxActive
      if (active >= limit) {
        throw new Fault(409, 'RESERVATION_LIMIT', '本馆未使用的预约机会已达上限', { limit })
      }
      const ttlMs = body.ttlMs ?? directory.load.reservationTtlMs
      const expiresAt = now + ttlMs
      const scopeActions = body.scope.actions ?? []
      const draft = {
        id: body.reservationId,
        audience: directory.audience,
        owner: actor.id,
        holder: actor.id,
        scopeLane: body.scope.lane,
        scopeActions,
        requestDigest: intent,
        status: 'available',
        createdAt: now,
        expiresAt,
        lendCount: 0,
      }
      const digest = reservationDigest(directory.audience, draft)
      sql.insertReservation.run(
        draft.id, draft.audience, draft.owner, draft.holder, draft.scopeLane,
        JSON.stringify(draft.scopeActions), draft.requestDigest,
        draft.createdAt, draft.expiresAt, digest,
      )
      const row = sql.reservation.get(body.reservationId)
      this.ledger.record({
        at: now, kind: 'reserve', member: actor.id, lane: 'write', action: 'reserve',
        messageId: envelope.messageId, reservationId: draft.id, httpStatus: 201,
        detail: { scope: { lane: draft.scopeLane, actions: scopeActions }, expiresAt },
      })
      return { reservation: reservationView(row, now), repeated: false }
    })
  }

  reservationStatus(actor, envelope, now) {
    const { sql, db } = this
    const id = envelope.body.reservationId
    return transaction(db, true, () => {
      ensureActivePolicy(sql, this.policyHash)
      let row = sql.reservation.get(id)
      if (!row) {
        throw new Fault(404, 'RESERVATION_NOT_FOUND', '没有这笔预约安排')
      }
      if (row.owner !== actor.id && row.holder !== actor.id) {
        throw new Fault(404, 'RESERVATION_NOT_FOUND', '该预约不属于当前馆站')
      }
      if (row.status === 'available' && row.expires_at <= now) {
        sql.expireReservation.run(id, now)
        row = sql.reservation.get(id)
        this.ledger.record({
          at: now, kind: 'reservation_expire', member: actor.id, lane: 'reclaim',
          action: 'reservation', reservationId: id,
        })
      }
      return { reservation: reservationView(row, now) }
    })
  }

  lend(actor, envelope, now) {
    const { sql, db, directory } = this
    const { reservationId, to } = envelope.body
    return transaction(db, true, () => {
      ensureActivePolicy(sql, this.policyHash)
      if (to === actor.id) {
        throw new Fault(400, 'RESERVATION_SELF', '预约机会只能借给其他登记馆站')
      }
      const target = directory.members.get(to)
      if (!target || target.mode === 'suspended') {
        throw new Fault(404, 'RESERVATION_TARGET', '借入馆站未登记或已暂停办理')
      }
      const row = sql.reservation.get(reservationId)
      if (!row) {
        throw new Fault(404, 'RESERVATION_NOT_FOUND', '没有这笔预约安排')
      }
      if (row.holder !== actor.id) {
        throw new Fault(403, 'RESERVATION_NOT_HELD', '只有当前持有该机会的馆站可以借出')
      }
      if (row.status !== 'available' || row.expires_at <= now) {
        throw new Fault(409, 'RESERVATION_STATE', '该机会已使用、已过期或不可再借出')
      }
      const changes = sql.lendReservation.run(to, to, reservationId, actor.id, now).changes
      if (changes !== 1) {
        throw new Fault(409, 'RESERVATION_STATE', '预约借出条件已变化，请刷新安排状态')
      }
      const updated = sql.reservation.get(reservationId)
      this.ledger.record({
        at: now, kind: 'lend', member: actor.id, lane: 'write', action: 'lend',
        messageId: envelope.messageId, reservationId, outcome: `to:${to}`,
        detail: { from: actor.id, to, lendCount: updated.lend_count },
      })
      return { reservation: reservationView(updated, now), repeated: false }
    })
  }

  // 在业务事务内原子兑换预约；无 token 返回 null。token 无效时抛 Fault 使整笔办理回滚，
  // 预约仍保持可用。同一通信编号的幂等重放会在调用本方法之前返回，不重复扣减机会。
  claimReservation(actor, envelope, now, kind, messageId) {
    const token = envelope.body.reservationId
    if (!token) {
      return null
    }
    const { sql } = this
    const lane = laneForAction(envelope.action)
    const row = sql.reservation.get(token)
    if (!row) {
      throw new Fault(404, 'RESERVATION_NOT_FOUND', '预约机会不存在', { reservationId: token })
    }
    if (row.holder !== actor.id) {
      throw new Fault(403, 'RESERVATION_NOT_HELD', '该预约机会不属于当前核验馆站', {
        reservationId: token, holder: row.holder,
      })
    }
    if (row.status === 'used') {
      // 已办结但回信未送达后的同号重放由幂等路径处理；走到这里说明是另一笔办理误用同一承诺。
      throw new Fault(409, 'RESERVATION_USED', '该预约机会已经兑现，不能重复获得同一承诺', {
        reservationId: token, usedSequence: row.used_sequence, usedMessageId: row.used_message_id,
      })
    }
    if (row.status === 'expired' || row.expires_at <= now) {
      sql.expireReservation.run(token, now)
      throw new Fault(409, 'RESERVATION_EXPIRED', '预约机会已超过允许兑现的时间')
    }
    const scope = { lane: row.scope_lane, actions: JSON.parse(row.scope_actions) }
    if (!scopeAllows(scope, envelope.action, lane)) {
      throw new Fault(409, 'RESERVATION_SCOPE', '预约范围不覆盖本次动作', {
        reservationId: token, scope, action: envelope.action, lane,
      })
    }
    const changes = sql.claimReservation.run(now, actor.id, messageId ?? envelope.messageId, kind,
      token, actor.id, now).changes
    if (changes !== 1) {
      throw new Fault(409, 'RESERVATION_STATE', '预约机会状态已变化，未能兑现')
    }
    this.ledger.record({
      at: now, kind: 'redeem', member: actor.id, lane, action: envelope.action,
      messageId: messageId ?? envelope.messageId, reservationId: token, outcome: kind,
    })
    return { id: token, kind }
  }

  completeReservation(claim, sequence, now) {
    if (!claim) {
      return
    }
    this.sql.completeReservationSequence.run(sequence, claim.id)
    this.ledger.record({
      at: now, kind: 'reservation_sequence', member: null, reservationId: claim.id,
      outcome: `sequence:${sequence}`,
    })
  }

  commit(actor, envelope, now) {
    const { sql, db, directory } = this
    return transaction(db, true, () => {
      ensureActivePolicy(sql, this.policyHash)
      const intent = commandDigest(envelope)
      const prior = retrieveReceipt(sql.message.get(actor.id, envelope.messageId), intent)
      if (prior) {
        // 同通信编号的原样重发（含回信未送达后的重试）直接取回既有回执，
        // 不再兑换或扣减预约容量，台账事件也只此一条。
        return prior
      }
      const claim = this.claimReservation(actor, envelope, now, 'commit', envelope.messageId)
      const previous = decodeCopy(sql.copy.get(envelope.body.copyId))?.state
      const next = applyOperation(previous, actor, envelope, directory, now)
      const result = saveOperation(sql, directory, actor, envelope, intent, previous, next, now)
      this.completeReservation(claim, result.receipt.sequence, now)
      return result
    })
  }

  query(actor, envelope, now = Date.now()) {
    const { sql, db } = this
    const { body, action } = envelope
    return transaction(db, false, () => {
      ensureActivePolicy(sql, this.policyHash)
      if (action === 'receipt') {
        const entry = sql.message.get(actor.id, body.messageId)
        if (!entry) {
          throw new Fault(404, 'RECEIPT_UNAVAILABLE', '该馆没有这笔通信的成功回执')
        }
        const stored = storedReceipt(entry)
        const claim = this.claimReservation(actor, envelope, now, 'receipt', body.messageId)
        this.completeReservation(claim, entry.sequence, now)
        return stored
      }
      if (action === 'status') {
        const row = decodeCopy(sql.copy.get(body.copyId))
        const historical = row && !!sql.hasHistory.get(actor.id, body.copyId)
        const view = copyView(row, actor, { historical })
        this.claimReservation(actor, envelope, now, 'query', null)
        return view
      }
      const rows = body.copyId
        ? sql.copyActivity.all(actor.id, body.after, body.copyId, body.limit + 1)
        : sql.activity.all(actor.id, body.after, body.limit + 1)
      const events = rows.map(row => {
        const { receipt, request } = JSON.parse(row.payload)
        return { ...receipt, sequence: row.sequence, sender: request.sender, occurredAt: receipt.acceptedAt }
      })
      const page = activityPage(events, body, actor)
      this.claimReservation(actor, envelope, now, 'query', null)
      return page
    })
  }

  check() {
    return transaction(this.db, false, () => verifyRegister(this.db, this.directory.audience))
  }

  close() {
    this.db.close()
  }
}
