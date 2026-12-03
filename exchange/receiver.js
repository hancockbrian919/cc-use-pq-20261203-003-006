import { Fault, OPERATIONS, readEnvelope } from '../federation/contract.js'
import { authenticate } from '../federation/directory.js'
import { requestDigest, signResponse } from '../federation/wire.js'

function failure(error) {
  const { code, message, details } = error
  return details === undefined ? { code, message } : { code, message, details }
}

export function receiver(directory, relay, register, clock) {
  return envelope => {
    const signature = readEnvelope(envelope)
    const now = clock()
    const actor = authenticate(envelope, signature, directory, now)
    const response = {
      version: 1,
      audience: directory.audience,
      recipient: actor.id,
      messageId: envelope.messageId,
      action: envelope.action,
      issuedAt: now,
      requestDigest: requestDigest(envelope),
    }
    let status
    let result
    try {
      if (OPERATIONS.includes(envelope.action)) {
        result = register.commit(actor, envelope, now)
        status = result.repeated ? 200 : 201
      } else {
        result = register.query(actor, envelope)
        status = 200
      }
    } catch (error) {
      if (!(error instanceof Fault)) {
        throw error
      }
      return {
        status: error.status,
        body: signResponse({ ...response, status: error.status, error: failure(error) }, relay),
      }
    }
    return { status, body: signResponse({ ...response, status, result }, relay) }
  }
}
