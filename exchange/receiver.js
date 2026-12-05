import { Fault, OPERATIONS, readEnvelope } from '../federation/contract.js'
import { authenticate } from '../federation/directory.js'
import { requestDigest, signResponse } from '../federation/wire.js'

export function failure(error) {
  const { code, message, details } = error
  return details === undefined ? { code, message } : { code, message, details }
}

// 读取并核验信封：结构校验、Ed25519 签章、时间窗与当前许可。
// 任一身份/输入错误都在这一阶段抛出，调用方按“身份未核实”的未签名响应处理。
export function authenticateEnvelope(envelope, directory, clock) {
  const signature = readEnvelope(envelope)
  const now = clock()
  const actor = authenticate(envelope, signature, directory, now)
  return { now, actor }
}

export function responseBase(directory, actor, envelope, now) {
  return {
    version: 1,
    audience: directory.audience,
    recipient: actor.id,
    messageId: envelope.messageId,
    action: envelope.action,
    issuedAt: now,
    requestDigest: requestDigest(envelope),
  }
}

export function signedFaultResponse(base, error, relay) {
  if (!(error instanceof Fault)) {
    throw error
  }
  return signResponse({ ...base, status: error.status, error: failure(error) }, relay)
}

// 已核验身份后的业务分派：保管事务、普通查询与预约安排。
// 业务层 Fault 一律签发为已核验拒绝/暂缓；非预期错误继续抛给服务入口。
export function dispatchAuthenticated(register, actor, envelope, now, base, relay) {
  let status
  let result
  try {
    if (OPERATIONS.includes(envelope.action)) {
      result = register.commit(actor, envelope, now)
      status = result.repeated ? 200 : 201
    } else if (envelope.action === 'reserve' || envelope.action === 'lend') {
      result = envelope.action === 'reserve'
        ? register.reserve(actor, envelope, now)
        : register.lend(actor, envelope, now)
      status = result.repeated ? 200 : 201
    } else if (envelope.action === 'reservation') {
      result = register.reservationStatus(actor, envelope, now)
      status = 200
    } else {
      result = register.query(actor, envelope, now)
      status = 200
    }
  } catch (error) {
    if (!(error instanceof Fault)) {
      throw error
    }
    return { status: error.status, body: signedFaultResponse(base, error, relay), fault: error }
  }
  return { status, body: signResponse({ ...base, status, result }, relay) }
}

// 兼容旧入口的同步整包处理（当前服务管线使用上面的分阶段接口）。
export function receiver(directory, relay, register, clock) {
  return envelope => {
    const { now, actor } = authenticateEnvelope(envelope, directory, clock)
    const base = responseBase(directory, actor, envelope, now)
    return dispatchAuthenticated(register, actor, envelope, now, base, relay)
  }
}
