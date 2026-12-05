import { canonical, hash } from '../federation/wire.js'
import { isConsistentInspection } from '../exchange/inspection.js'
import { eventParticipants, initialCopy } from '../exchange/custody.js'
import { reservationDigest } from '../exchange/appointments.js'

export function genesis(audience) {
  return hash('library-custody-origin-v1', audience)
}

export function eventHash(audience, sequence, previousHash, payload) {
  return hash('library-custody-event-v1', { audience, sequence, previousHash, payload })
}

function check(test, message) {
  if (!test) {
    throw new Error('台账校验失败：' + message)
  }
}

function equal(a, b) {
  return canonical(a) === canonical(b)
}

function checkCarry(previous, next, receipt, transfers, sequence) {
  const active = previous.transfer
  const transfer = next.transfer ?? active
  if (receipt.action === 'inspect') {
    check(isConsistentInspection(previous, next, receipt), '书况核验状态不一致')
    return
  }
  check(transfer?.id === receipt.transferId, '回执调书编号不吻合')
  switch (receipt.action) {
    case 'dispatch':
      check(previous.phase === 'available' && next.phase === 'dispatched'
        && next.transfer && !transfers.has(transfer.id), '调书开启状态不一致')
      transfers.set(transfer.id, { copy_id: next.id, opened_at: sequence, closed_at: null })
      break
    case 'receive':
      check(active?.id === next.transfer?.id && previous.phase === 'dispatched'
        && next.phase === 'loaned', '签收状态不一致')
      break
    case 'return':
      check(active?.id === next.transfer?.id && previous.phase === 'loaned'
        && next.phase === 'returning', '归还状态不一致')
      break
    case 'shelve': {
      const indexed = transfers.get(transfer.id)
      check(active && !next.transfer && previous.phase === 'returning'
        && next.phase === (active.condition === 'review' ? 'needs-review' : 'available')
        && indexed?.copy_id === next.id && indexed.closed_at === null, '入库状态不一致')
      indexed.closed_at = sequence
      break
    }
    default:
      check(false, '未知的台账动作')
  }
}

function inspectEvents(db, audience, states) {
  const transfers = new Map()
  const inspections = new Map()
  const access = db.prepare('SELECT member FROM event_access WHERE sequence = ? ORDER BY member')
  let sequence = 0
  let head = genesis(audience)
  for (const row of db.prepare('SELECT * FROM events ORDER BY sequence').iterate()) {
    sequence++
    const { next, receipt, participants, request } = JSON.parse(row.payload)
    const previous = states.get(row.copy_id)
    check(previous && next.id === previous.id && next.owner === previous.owner, '复本归属不一致')
    check(row.sequence === sequence && row.previous_hash === head, '事件顺序或前序摘要不一致')
    const expected = eventHash(audience, sequence, head, JSON.parse(row.payload))
    check(row.event_hash === expected, '事件摘要不一致')
    head = expected
    check(next.revision === previous.revision + 1 && next.revision === row.revision,
      '复本版本不连续')
    check(row.sender === request.sender && row.message_id === request.messageId
      && receipt.action === request.action && receipt.phase === next.phase
      && receipt.copyId === next.id && receipt.revision === next.revision, '回执与事件不一致')
    check(equal(participants, eventParticipants(previous, next)), '事件参与范围不一致')
    check(equal(access.all(sequence).map(entry => entry.member), participants), '事件访问范围不一致')
    checkCarry(previous, next, receipt, transfers, sequence)
    if (receipt.action === 'inspect') {
      const inspectionKey = next.owner + '/' + receipt.inspectionId
      check(!inspections.has(inspectionKey) && row.sender === next.owner, '书况单存在冲突')
      inspections.set(inspectionKey, sequence)
    }
    states.set(row.copy_id, next)
  }
  return { sequence, head, transfers, inspections }
}

function tableExists(db, name) {
  return !!db.prepare('SELECT 1 FROM sqlite_master WHERE type = \'table\' AND name = ?').get(name)
}

function verifyReservations(db, audience) {
  if (!tableExists(db, 'reservations')) {
    return { reservations: 0, reservationsUsed: 0 }
  }
  const rows = db.prepare('SELECT * FROM reservations ORDER BY id').all()
  let used = 0
  for (const row of rows) {
    check(row.audience === audience, '预约安排的接收范围与台账不一致：' + row.id)
    const scopeActions = JSON.parse(row.scope_actions)
    const digest = reservationDigest(audience, {
      id: row.id, owner: row.owner, holder: row.holder,
      scopeLane: row.scope_lane, scopeActions,
      requestDigest: row.request_digest, status: row.status,
      createdAt: row.created_at, expiresAt: row.expires_at, lendCount: row.lend_count,
    })
    check(row.digest === digest, '预约安排摘要不一致：' + row.id)
    if (row.status === 'used') {
      used++
      check(row.used_at !== null && row.used_member && row.used_kind, '已兑现预约缺少结局字段：' + row.id)
      if (row.used_sequence !== null) {
        const event = db.prepare('SELECT sequence, sender, message_id FROM events WHERE sequence = ?')
          .get(row.used_sequence)
        check(event, '预约兑现引用的事件不存在：' + row.id)
        check(event.sender === row.used_member, '预约兑现馆站与事件发送方不一致：' + row.id)
        if (row.used_message_id !== null) {
          check(event.message_id === row.used_message_id, '预约兑现通信编号不一致：' + row.id)
        }
      }
      check(row.holder === row.used_member, '预约兑现馆站不是当前持有馆：' + row.id)
    } else {
      check(row.used_at === null && row.used_member === null && row.used_sequence === null,
        '未兑现预约不应记录兑现结局：' + row.id)
    }
  }
  return { reservations: rows.length, reservationsUsed: used }
}

export function verifyRegister(db, audience) {
  const physical = db.prepare('PRAGMA quick_check').all()
  check(physical.length === 1 && physical[0].quick_check === 'ok', '数据库存储检查异常')
  check(!db.prepare('PRAGMA foreign_key_check').get(), '存在无关联的记录')
  const copies = db.prepare('SELECT * FROM copies').all()
  const states = new Map(copies.map(copy => [copy.id, initialCopy(copy)]))
  const { sequence, head, transfers, inspections } = inspectEvents(db, audience, states)
  for (const copy of copies) {
    const final = states.get(copy.id)
    check(copy.revision === final.revision && equal(JSON.parse(copy.state), final),
      '复本材料化状态与事件不一致')
  }
  let actualTransfers = 0
  for (const { id, ...row } of db.prepare('SELECT * FROM transfers').iterate()) {
    check(transfers.has(id) && equal(row, transfers.get(id)), '调书索引不一致')
    actualTransfers++
  }
  check(actualTransfers === transfers.size, '调书索引缺失记录')
  let actualInspections = 0
  for (const row of db.prepare('SELECT * FROM inspections').iterate()) {
    check(inspections.get(row.owner + '/' + row.inspection_id) === row.sequence, '书况单索引不一致')
    actualInspections++
  }
  check(actualInspections === inspections.size, '书况单索引缺少记录')
  const appointments = verifyReservations(db, audience)
  return { sequence, head, copies: copies.length, transfers: actualTransfers, inspections: actualInspections,
    ...appointments }
}
