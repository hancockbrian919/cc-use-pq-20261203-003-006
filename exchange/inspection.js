import { Fault, FINDINGS } from '../federation/contract.js'

export function reviewFrom(transfer, now) {
  return {
    transferId: transfer.id,
    condition: transfer.condition,
    quarantinedAt: now,
    inspectedAt: null,
    inspectionId: null,
    finding: null,
  }
}

export function examine(copy, actor, body, now) {
  if (copy.owner !== actor.id) {
    throw new Fault(404, 'COPY_UNAVAILABLE', '馆站无法访问该复本')
  }
  if (copy.phase !== 'needs-review') {
    throw new Fault(409, 'PHASE_CONFLICT', '只有隔离中的复本可以登记书况结论', { phase: copy.phase })
  }
  if (copy.review.transferId !== body.transferId) {
    throw new Fault(409, 'INSPECTION_TRANSFER', '书况结论引用的调书记录与隔离登记不符')
  }
  if (now < copy.review.quarantinedAt) {
    throw new Fault(409, 'INSPECTION_TIME', '书况确认时间早于隔离登记')
  }
  const review = {
    ...copy.review,
    inspectedAt: now,
    inspectionId: body.inspectionId,
    finding: body.finding,
  }
  const next = { ...copy, revision: copy.revision + 1 }
  if (review.finding === 'unsafe') {
    return { ...next, phase: 'withdrawn', review }
  }
  delete next.review
  return { ...next, phase: 'available' }
}

export function inspectionReceipt(previous, next, body) {
  return {
    transferId: previous.review.transferId,
    condition: previous.review.condition,
    inspectionId: body.inspectionId,
    finding: body.finding,
    decision: next.phase === 'withdrawn' ? 'withdraw' : 'release',
  }
}

export function isConsistentInspection(previous, next, receipt) {
  if (!previous.review || previous.phase !== 'needs-review'
      || previous.review.transferId !== receipt.transferId || next.transfer !== null
      || next.currentHolder !== previous.owner) {
    return false
  }
  if (receipt.finding === 'unsafe') {
    return next.phase === 'withdrawn' && next.review?.inspectionId === receipt.inspectionId
      && next.review?.inspectedAt === receipt.acceptedAt && receipt.decision === 'withdraw'
  }
  return FINDINGS.includes(receipt.finding) && next.phase === 'available'
    && !next.review && receipt.decision === 'release'
}
