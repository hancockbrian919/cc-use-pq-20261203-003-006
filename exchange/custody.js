import { Fault } from '../federation/contract.js'
import { approveDispatch } from '../federation/directory.js'
import { examine, inspectionReceipt, reviewFrom } from './inspection.js'

export function initialCopy({ id, owner }) {
  return {
    id,
    owner,
    revision: 0,
    phase: 'available',
    currentHolder: owner,
    transfer: null,
  }
}

function unavailable() {
  return new Fault(404, 'COPY_UNAVAILABLE', '馆站无法访问该复本')
}

function conflict(code, message, details) {
  throw new Fault(409, code, message, details)
}

export function currentRights(copy, member) {
  if (!copy) {
    return []
  }
  if (copy.owner === member) {
    return ['owner']
  }
  const transfer = copy.transfer
  if (!transfer) {
    return []
  }
  if (transfer.borrower === member) {
    return ['borrower']
  }
  if (transfer.returnHub === member) {
    return ['return-hub']
  }
  if (copy.phase === 'loaned' && transfer.allowedHubs.includes(member)) {
    return ['eligible-return-hub']
  }
  return []
}

function phase(copy, expected) {
  if (copy.phase !== expected) {
    conflict('PHASE_CONFLICT', '复本所在阶段不接受此操作', { phase: copy.phase, revision: copy.revision })
  }
}

function advance(copy, phase, currentHolder, transfer) {
  return {
    ...copy,
    phase,
    currentHolder,
    transfer,
    revision: copy.revision + 1,
  }
}

function dispatch(copy, actor, body, directory, now) {
  if (copy.owner !== actor.id) {
    throw unavailable()
  }
  phase(copy, 'available')
  const allowedHubs = approveDispatch(directory, copy.owner, body.borrower)
  return advance(copy, 'dispatched', copy.owner, {
    id: body.transferId,
    borrower: body.borrower,
    allowedHubs: [...allowedHubs],
    dispatchPolicy: directory.revision,
    dispatchedAt: now,
    receivedAt: null,
    returnedAt: null,
    returnHub: null,
    condition: null,
  })
}

function receive(copy, actor, transfer, now) {
  if (actor.id !== transfer.borrower) {
    throw unavailable()
  }
  phase(copy, 'dispatched')
  return advance(copy, 'loaned', actor.id, { ...transfer, receivedAt: now })
}

function acceptReturn(copy, actor, body, transfer, now) {
  if (actor.id !== copy.owner && actor.id !== transfer.borrower && !transfer.allowedHubs.includes(actor.id)) {
    throw unavailable()
  }
  phase(copy, 'loaned')
  return advance(copy, 'returning', actor.id, {
    ...transfer,
    returnedAt: now,
    returnHub: actor.id,
    condition: body.condition ?? 'intact',
  })
}

function shelve(copy, actor, transfer, now) {
  if (actor.id !== copy.owner) {
    throw unavailable()
  }
  phase(copy, 'returning')
  if (transfer.condition === 'review') {
    return { ...advance(copy, 'needs-review', copy.owner, null), review: reviewFrom(transfer, now) }
  }
  return advance(copy, 'available', copy.owner, null)
}

function participants(copy) {
  const transfer = copy.transfer
  if (!transfer) {
    return [copy.owner]
  }
  return [copy.owner, transfer.borrower, transfer.returnHub].filter(Boolean)
}

export function eventParticipants(previous, next) {
  return [...new Set([...participants(previous), ...participants(next)])].sort()
}

export function applyOperation(copy, actor, envelope, directory, now) {
  if (currentRights(copy, actor.id).length === 0) {
    throw unavailable()
  }
  const { action, body } = envelope
  if (body.expectedRevision !== copy.revision) {
    conflict('REVISION_CONFLICT', '复本已发生变化，请核对当前办理状态', { revision: copy.revision })
  }
  if (action === 'dispatch') {
    return dispatch(copy, actor, body, directory, now)
  }
  if (action === 'inspect') {
    return examine(copy, actor, body, now)
  }
  const transfer = copy.transfer
  if (!transfer || transfer.id !== body.transferId) {
    conflict('TRANSFER_CONFLICT', '消息引用的调书单与当前办理不符')
  }
  switch (action) {
    case 'receive':
      return receive(copy, actor, transfer, now)
    case 'return':
      return acceptReturn(copy, actor, body, transfer, now)
    case 'shelve':
      return shelve(copy, actor, transfer, now)
    default:
      throw new TypeError('未知的写操作')
  }
}

export function operationReceipt(previous, next, envelope, now, policyRevision) {
  const transfer = next.transfer ?? previous.transfer
  return {
    action: envelope.action,
    copyId: next.id,
    ...(envelope.action === 'inspect' ? inspectionReceipt(previous, next, envelope.body)
      : { transferId: transfer.id, condition: transfer.condition }),
    revision: next.revision,
    phase: next.phase,
    acceptedAt: now,
    policyRevision,
  }
}
