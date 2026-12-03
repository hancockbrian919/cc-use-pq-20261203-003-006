import { Fault } from '../federation/contract.js'
import { currentRights } from './custody.js'

function hidden() {
  return new Fault(404, 'COPY_UNAVAILABLE', '馆站无法访问该复本')
}

function addControlDetails(view, copy) {
  const transfer = copy.transfer
  if (transfer) {
    view.transfer = {
      id: transfer.id,
      borrower: transfer.borrower,
      dispatchPolicy: transfer.dispatchPolicy,
      dispatchedAt: transfer.dispatchedAt,
      receivedAt: transfer.receivedAt,
      returnedAt: transfer.returnedAt,
      condition: transfer.condition,
      returnHub: transfer.returnHub,
    }
  }
}

export function copyView(row, actor, { historical = false } = {}) {
  const copy = row?.state
  const rights = currentRights(copy, actor.id)
  if (rights.length === 0 && !historical) {
    throw hidden()
  }
  if (rights.length === 0) {
    return { copyId: copy.id, activeAccess: false }
  }
  const result = {
    copyId: copy.id,
    activeAccess: true,
    role: rights[0],
    owner: copy.owner,
    revision: copy.revision,
    phase: copy.phase,
  }
  if (rights[0] === 'eligible-return-hub') {
    result.transfer = { id: copy.transfer.id }
    return result
  }
  result.currentHolder = copy.currentHolder
  if (rights[0] === 'owner') {
    result.label = row.label
    if (copy.review) {
      result.review = { ...copy.review }
    }
    if (copy.transfer) {
      result.allowedHubs = [...copy.transfer.allowedHubs]
    }
  }
  addControlDetails(result, copy)
  return result
}

export function visibleEvent(event, actor) {
  return {
    sequence: event.sequence,
    copyId: event.copyId,
    action: event.action,
    transferId: event.transferId,
    revision: event.revision,
    phase: event.phase,
    occurredAt: event.occurredAt,
    condition: event.condition,
    sender: event.sender === actor.id ? 'self' : 'participant',
    policyRevision: event.policyRevision,
    ...(event.action === 'inspect' ? {
      inspectionId: event.inspectionId,
      finding: event.finding,
      decision: event.decision,
    } : {}),
  }
}

export function activityPage(rows, body, actor) {
  const events = rows.slice(0, body.limit).map(event => visibleEvent(event, actor))
  return {
    events,
    nextAfter: events.at(-1)?.sequence ?? body.after,
    hasMore: rows.length > events.length,
  }
}
