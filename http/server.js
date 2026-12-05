import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { timingSafeEqual } from 'node:crypto'
import { Fault } from '../federation/contract.js'
import { readDirectory, readRelayKey } from '../federation/directory.js'
import { decodeJson } from '../federation/json.js'
import { laneForAction } from '../federation/load-policy.js'
import {
  authenticateEnvelope, dispatchAuthenticated, responseBase, signedFaultResponse,
} from '../exchange/receiver.js'
import { Register } from '../register/store.js'
import { LoadGovernor } from './governor.js'

const MAX_REQUEST_BYTES = 8192
const MAX_ADMIN_BYTES = 4096
const MEDIA_TYPE = /^application\/json(?:\s*;\s*charset=utf-8)?$/i

function header(request, name) {
  const values = request.headersDistinct[name] ?? []
  if (values.length > 1) {
    throw new Fault(400, 'HEADER_REPEATED', '请求头格式不明确')
  }
  return values[0]
}

function contentLength(request) {
  const encoding = header(request, 'content-encoding')
  if (encoding && encoding.toLowerCase() !== 'identity') {
    throw new Fault(415, 'CONTENT_ENCODING', '仅接收未压缩的消息')
  }
  if (!MEDIA_TYPE.test(header(request, 'content-type') ?? '')) {
    throw new Fault(415, 'CONTENT_TYPE', '消息类型应为 application/json')
  }
  const length = header(request, 'content-length')
  if (length === undefined) {
    return null
  }
  if (!/^[0-9]+$/.test(length)) {
    throw new Fault(400, 'CONTENT_LENGTH', '请求长度无效')
  }
  if (Number(length) > MAX_REQUEST_BYTES) {
    throw new Fault(413, 'BODY_LIMIT', '请求超过接收大小')
  }
  return Number(length)
}

function readBody(request, length, maxBytes = MAX_REQUEST_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let received = 0
    function cleanup() {
      request.removeListener('data', data)
      request.removeListener('end', end)
      request.removeListener('error', error)
      request.removeListener('aborted', aborted)
    }
    function data(chunk) {
      received += chunk.length
      if (received > maxBytes) {
        request.pause()
        cleanup()
        reject(new Fault(413, 'BODY_LIMIT', '请求超过接收大小'))
        return
      }
      chunks.push(chunk)
    }
    function end() {
      cleanup()
      if (length !== null && received !== length) {
        reject(new Fault(400, 'CONTENT_LENGTH', '实际请求长度与声明不一致'))
        return
      }
      resolve(Buffer.concat(chunks, received))
    }
    function error(cause) {
      cleanup()
      reject(cause)
    }
    function aborted() {
      cleanup()
      reject(new Fault(400, 'BODY_ABORTED', '请求未接收完整'))
    }
    request.on('data', data)
    request.once('end', end)
    request.once('error', error)
    request.once('aborted', aborted)
  })
}

function respond(response, status, body, extra = {}) {
  if (response.destroyed) {
    return
  }
  const bytes = Buffer.from(JSON.stringify(body))
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': bytes.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extra,
  })
  response.end(bytes)
}

// 未完成身份核验或服务入口自身失败时的未签名响应（与既有协议约束一致）。
function sendUnsignedFault(response, error, log) {
  if (error instanceof Fault) {
    respond(response, error.status, {
      error: { code: error.code, message: error.message, details: error.details },
    }, { connection: 'close', ...(error.headers ?? {}) })
    return
  }
  log({ kind: '请求处理异常', code: error.code ?? 'INTERNAL' })
  respond(response, 503, { error: { code: 'SERVICE_UNAVAILABLE', message: '办理暂时不可确认' } },
    { connection: 'close' })
}

// 发送业务结果并计量回程是否真正送达，用于区分“确认回程不畅”。
function sendAndTrack(response, status, body) {
  if (response.destroyed) {
    return Promise.resolve(false)
  }
  return new Promise(resolve => {
    let settled = false
    const finish = () => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      resolve(true)
    }
    const fail = () => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      resolve(false)
    }
    function cleanup() {
      response.removeListener('finish', finish)
      response.removeListener('error', fail)
      response.removeListener('close', onClose)
    }
    function onClose() {
      if (response.writableFinished) {
        finish()
      } else {
        fail()
      }
    }
    response.once('finish', finish)
    response.once('error', fail)
    response.once('close', onClose)
    respond(response, status, body)
  })
}

function authorizedAdmin(request, token) {
  if (!token) {
    return true
  }
  const authorization = request.headers.authorization
  const provided = typeof authorization === 'string'
    && authorization.startsWith('Bearer ')
    ? authorization.slice(7)
    : request.headers['x-admin-token']
  if (typeof provided !== 'string' || provided.length !== token.length) {
    return false
  }
  return timingSafeEqual(Buffer.from(provided), Buffer.from(token))
}

async function handleAdmin(request, response, deps) {
  const { governor, register, adminToken, log } = deps
  if (!authorizedAdmin(request, adminToken)) {
    respond(response, 401, { error: { code: 'ADMIN_UNAUTHORIZED', message: '负荷观察需要管理令牌' } },
      { 'www-authenticate': 'Bearer' })
    return
  }
  if (request.url === '/admin/load' && request.method === 'GET') {
    respond(response, 200, { ...governor.snapshot(), ledger: register.ledger.report() })
    return
  }
  if (request.url === '/admin/load' && request.method === 'POST') {
    try {
      const length = contentLength(request)
      const payload = decodeJson(await readBody(request, length, MAX_ADMIN_BYTES))
      const snapshot = payload && typeof payload.profile === 'string'
        ? governor.applyProfile(payload.profile)
        : governor.update(payload ?? {})
      respond(response, 200, { ok: true, snapshot, ledger: register.ledger.report() })
    } catch (error) {
      sendUnsignedFault(response, error, log)
    }
    return
  }
  if (request.url === '/admin/load') {
    respond(response, 405, { error: { code: 'METHOD' } }, { allow: 'GET, POST' })
    return
  }
  respond(response, 404, { error: { code: 'ROUTE' } }, { connection: 'close' })
}

async function handleMessage(request, response, deps) {
  const { directory, relay, register, governor, clock, log } = deps

  // 1) 接收并严格解析报文；这一步不计入任何馆站份额。
  let payload
  try {
    const length = contentLength(request)
    payload = decodeJson(await readBody(request, length))
  } catch (error) {
    sendUnsignedFault(response, error, log)
    return
  }
  const rawSender = payload && typeof payload === 'object' && typeof payload.sender === 'string'
    ? payload.sender
    : null
  const rawAction = payload && typeof payload === 'object' && typeof payload.action === 'string'
    ? payload.action
    : null
  const rawMessageId = payload && typeof payload === 'object' && typeof payload.messageId === 'string'
    ? payload.messageId
    : null
  const verifyMeta = { rawSender, action: rawAction, messageId: rawMessageId }

  // 2) 等待身份核验槽。未核实前只有报文自报的 sender 标签，绝不作为已核验身份。
  let verifyLease
  try {
    verifyLease = await governor.acquireVerify(verifyMeta)
  } catch (error) {
    sendUnsignedFault(response, error, log)
    return
  }
  let actor
  let now
  let envelope = payload
  try {
    await governor.beforeVerify()
    const authenticated = authenticateEnvelope(payload, directory, clock)
    actor = authenticated.actor
    now = authenticated.now
  } catch (error) {
    governor.recordVerifyFailure(error, verifyMeta)
    verifyLease.release()
    sendUnsignedFault(response, error, log)
    return
  }
  verifyLease.release()

  // 3) 已核验身份进入业务车道：按 member 身份、车道与成员上限公平调度。
  const lane = laneForAction(envelope.action)
  const reservationId = envelope.body && typeof envelope.body === 'object'
    && typeof envelope.body.reservationId === 'string'
    ? envelope.body.reservationId
    : null
  const workMeta = {
    member: actor.id, lane, action: envelope.action,
    messageId: envelope.messageId, reservationId,
  }
  let workLease
  try {
    workLease = await governor.acquireWork(workMeta)
  } catch (error) {
    // 已核验后的暂缓：用接力站签章明确告知，馆站可据代码保持“结果未明”并稍后补领。
    const base = responseBase(directory, actor, envelope, now)
    const body = signedFaultResponse(base, error, relay)
    respond(response, error.status, body, { ...(error.headers ?? {}) })
    return
  }

  // 4) 真实业务处理（签章核验之后的台账读/写与回执签发）。
  let outcome
  try {
    await governor.beforeWork(lane)
    const base = responseBase(directory, actor, envelope, now)
    outcome = dispatchAuthenticated(register, actor, envelope, now, base, relay)
  } catch (error) {
    workLease.release()
    if (error instanceof Fault) {
      const base = responseBase(directory, actor, envelope, now)
      const body = signedFaultResponse(base, error, relay)
      respond(response, error.status, body, { ...(error.headers ?? {}) })
      return
    }
    log({ kind: '请求处理异常', code: error.code ?? 'INTERNAL' })
    respond(response, 503, { error: { code: 'SERVICE_UNAVAILABLE', message: '办理暂时不可确认' } },
      { connection: 'close' })
    return
  }
  workLease.release()
  governor.recordJobDone(workLease, workMeta, outcome.status, outcome.fault?.code ?? 'ok')

  // 5) 回程：演练丢信在事务办结之后销毁连接；正常发送计量 finish/close。
  if (governor.drill.shouldDropReply(envelope.messageId)) {
    governor.recordReply('lost', workMeta)
    log({ kind: '演练丢弃已办结回信', member: actor.id, messageId: envelope.messageId, action: envelope.action })
    try {
      response.destroy()
    } catch {
      // 连接可能已经关闭。
    }
    return
  }
  const delivered = await sendAndTrack(response, outcome.status, outcome.body)
  governor.recordReply(delivered ? 'delivered' : 'error', workMeta)
}

function rejectExpectation(request, response) {
  respond(response, 417, { error: { code: 'EXPECTATION' } }, { connection: 'close' })
}

export function createRelay({ config, relayKeyId, relayPrivateKey, database, tls,
  load = undefined, adminToken = null,
  clock = Date.now, log = event => process.stderr.write(JSON.stringify(event) + '\n') }) {
  const directory = readDirectory(config)
  const relay = readRelayKey(relayKeyId, relayPrivateKey, directory)
  const register = new Register(database, directory, config)
  const governor = new LoadGovernor(load ?? directory.load, { clock, ledger: register.ledger })
  const deps = { directory, relay, register, governor, clock, log, adminToken }
  const options = {
    maxHeaderSize: 8192,
    headersTimeout: 5000,
    requestTimeout: 10_000,
    keepAliveTimeout: 2000,
    connectionsCheckingInterval: 1000,
  }
  const listener = async (request, response) => {
    try {
      if (request.url === '/health') {
        if (request.method !== 'GET') {
          respond(response, 405, { error: { code: 'METHOD' } }, { allow: 'GET', connection: 'close' })
          return
        }
        respond(response, 200, { status: 'running' })
        return
      }
      if (request.url === '/admin/load') {
        await handleAdmin(request, response, deps)
        return
      }
      if (request.url !== '/v1/messages') {
        respond(response, 404, { error: { code: 'ROUTE' } }, { connection: 'close' })
        return
      }
      if (request.method !== 'POST') {
        respond(response, 405, { error: { code: 'METHOD' } }, { allow: 'POST', connection: 'close' })
        return
      }
      await handleMessage(request, response, deps)
    } catch (error) {
      sendUnsignedFault(response, error, log)
    }
  }
  let server
  try {
    server = tls
      ? createHttpsServer({ ...options, ...tls, minVersion: 'TLSv1.2' }, listener)
      : createHttpServer(options, listener)
  } catch (error) {
    register.close()
    throw error
  }
  server.maxConnections = 256
  server.maxRequestsPerSocket = 32
  server.setTimeout(12_000, socket => socket.destroy())
  server.on('checkContinue', rejectExpectation)
  server.on('checkExpectation', rejectExpectation)
  let closed = false
  return {
    server,
    check: () => register.check(),
    register,
    governor,
    load: governor,
    drill: governor.drill,
    ledger: register.ledger,
    listen({ host = '127.0.0.1', port = 0 } = {}) {
      if (!tls && !['127.0.0.1', '::1'].includes(host)) {
        throw new Error('非回环地址必须启用 TLS')
      }
      return new Promise((resolve, reject) => {
        const error = cause => reject(cause)
        server.once('error', error)
        server.listen(port, host, () => {
          server.removeListener('error', error)
          resolve(server.address())
        })
      })
    },
    async close() {
      if (closed) {
        return
      }
      closed = true
      try {
        governor.drill.releaseAll()
        if (server.listening) {
          await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
        }
      } finally {
        register.close()
      }
    },
  }
}
