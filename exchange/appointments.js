import { hash } from '../federation/wire.js'

// 预约记录对外视图：只暴露馆站核对所需的结局字段，不含任何私钥材料。
export function reservationView(row, now = Date.now()) {
  if (!row) {
    return null
  }
  const scope = {
    lane: row.scope_lane,
    actions: JSON.parse(row.scope_actions),
  }
  const effectiveStatus = row.status === 'available' && row.expires_at <= now
    ? 'expired'
    : row.status
  return {
    reservationId: row.id,
    audience: row.audience,
    owner: row.owner,
    holder: row.holder,
    scope,
    status: effectiveStatus,
    persistedStatus: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    expired: effectiveStatus === 'expired',
    usedAt: row.used_at ?? null,
    usedMember: row.used_member ?? null,
    usedMessageId: row.used_message_id ?? null,
    usedSequence: row.used_sequence ?? null,
    usedKind: row.used_kind ?? null,
    lendCount: row.lend_count,
    lastLentTo: row.last_lent_to ?? null,
    digest: row.digest,
  }
}

export function reservationDigest(audience, record) {
  // 摘要只覆盖不可变的安排条款；持有馆、状态与兑现结局由台账行和交叉核对约束。
  return hash('library-reservation-v1', {
    audience,
    id: record.id,
    owner: record.owner,
    scopeLane: record.scopeLane,
    scopeActions: record.scopeActions,
    requestDigest: record.requestDigest,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
  })
}
