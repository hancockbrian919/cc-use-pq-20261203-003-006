export class Fault extends Error {
  constructor(status, code, message, details, headers = {}) {
    super(message)
    this.name = 'Fault'
    this.status = status
    this.code = code
    this.details = details
    this.headers = headers
  }
}

export function invalid(field, message) {
  throw new Fault(400, 'INVALID_INPUT', message, { field })
}

export function record(value, field) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    invalid(field, '应为 JSON 对象')
  }
  return value
}

export function shape(value, field, required, optional = []) {
  record(value, field)
  const permitted = new Set([...required, ...optional])
  for (const key of Object.keys(value)) {
    if (!permitted.has(key)) {
      invalid(field, '含有未约定字段')
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) {
      invalid(field + '.' + key, '缺少必填字段')
    }
  }
  return value
}

export function identifier(value, field) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{1,47}$/.test(value)) {
    invalid(field, '标识应为 2 至 48 个小写字母、数字或连字符，以字母开头')
  }
  return value
}

export function digest(value, field) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    invalid(field, '摘要应为 64 位小写十六进制')
  }
  return value
}

export function integer(value, field, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max || Object.is(value, -0)) {
    invalid(field, '整数超出可接受范围')
  }
  return value
}

export function enumeration(value, field, allowed) {
  if (!allowed.includes(value)) {
    invalid(field, '取值超出约定范围')
  }
  return value
}

export function text(value, field, max) {
  if (typeof value !== 'string' || value.length === 0 || value.length > max
      || value !== value.trim() || /[\u0000-\u001f\u007f]/u.test(value)) {
    invalid(field, '文字为空、超长或含无效字符')
  }
  for (const symbol of value) {
    const point = symbol.codePointAt(0)
    if (point >= 0xd800 && point <= 0xdfff) {
      invalid(field, '文字含未配对的代理字符')
    }
  }
  return value
}

export function list(value, field, limit) {
  if (!Array.isArray(value) || value.length > limit) {
    invalid(field, '应为长度受限的数组')
  }
  return value
}

export function unique(values, field) {
  if (new Set(values).size !== values.length) {
    invalid(field, '出现重复标识')
  }
  return values
}

export function base64url(value, field, bytes) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)
      || value.length !== Math.ceil(bytes * 4 / 3)) {
    invalid(field, '编码格式错误')
  }
  const buffer = Buffer.from(value, 'base64url')
  if (buffer.length !== bytes || buffer.toString('base64url') !== value) {
    invalid(field, '编码格式错误')
  }
  return buffer
}

export const FINDINGS = Object.freeze(['intact', 'repaired', 'unsafe'])

export const OPERATIONS = Object.freeze(['dispatch', 'receive', 'return', 'shelve', 'inspect'])
export const QUERY_ACTIONS = Object.freeze(['status', 'receipt', 'activity'])
export const APPOINTMENT_ACTIONS = Object.freeze(['reserve', 'reservation', 'lend'])
export const ACTIONS = Object.freeze([...OPERATIONS, ...QUERY_ACTIONS, ...APPOINTMENT_ACTIONS])

// 预约机会的范围车道：写业务、补领/安排核实、普通查询、不限。
export const SCOPE_LANES = Object.freeze(['write', 'reclaim', 'query', 'any'])
export const RESERVATION_TTL_MIN_MS = 1_000
export const RESERVATION_TTL_MAX_MS = 86_400_000

const envelopes = ['version', 'audience', 'sender', 'keyId', 'sentAt', 'messageId', 'action', 'body']
const refFields = ['copyId', 'expectedRevision']
const transferFields = [...refFields, 'transferId']

function reservationToken(body) {
  if (Object.hasOwn(body, 'reservationId')) {
    identifier(body.reservationId, 'body.reservationId')
  }
}

function readingBody(action, body) {
  switch (action) {
    case 'status':
      shape(body, 'body', ['copyId'], ['reservationId'])
      identifier(body.copyId, 'body.copyId')
      reservationToken(body)
      break
    case 'receipt':
      shape(body, 'body', ['messageId'], ['reservationId'])
      identifier(body.messageId, 'body.messageId')
      reservationToken(body)
      break
    case 'activity':
      shape(body, 'body', ['after', 'limit'], ['copyId', 'reservationId'])
      integer(body.after, 'body.after')
      integer(body.limit, 'body.limit', 1, 100)
      if (Object.hasOwn(body, 'copyId')) {
        identifier(body.copyId, 'body.copyId')
      }
      reservationToken(body)
      break
  }
}

function scopeBody(scope) {
  record(scope, 'body.scope')
  shape(scope, 'body.scope', ['lane'], ['actions'])
  enumeration(scope.lane, 'body.scope.lane', SCOPE_LANES)
  if (Object.hasOwn(scope, 'actions')) {
    const actions = unique(list(scope.actions, 'body.scope.actions', ACTIONS.length), 'body.scope.actions')
    for (const action of actions) {
      enumeration(action, 'body.scope.actions', ACTIONS)
    }
  }
  return scope
}

function appointmentBody(action, body) {
  switch (action) {
    case 'reserve':
      shape(body, 'body', ['reservationId', 'scope'], ['ttlMs'])
      identifier(body.reservationId, 'body.reservationId')
      scopeBody(body.scope)
      if (Object.hasOwn(body, 'ttlMs')) {
        integer(body.ttlMs, 'body.ttlMs', RESERVATION_TTL_MIN_MS, RESERVATION_TTL_MAX_MS)
      }
      break
    case 'reservation':
      shape(body, 'body', ['reservationId'])
      identifier(body.reservationId, 'body.reservationId')
      break
    case 'lend':
      shape(body, 'body', ['reservationId', 'to'])
      identifier(body.reservationId, 'body.reservationId')
      identifier(body.to, 'body.to')
      break
  }
}

function transferBody(action, body) {
  let required = transferFields
  if (action === 'dispatch') {
    required = [...transferFields, 'borrower']
  } else if (action === 'inspect') {
    required = [...transferFields, 'inspectionId', 'finding']
  }
  const optional = action === 'return' ? ['condition', 'reservationId'] : ['reservationId']
  shape(body, 'body', required, optional)
  identifier(body.copyId, 'body.copyId')
  identifier(body.transferId, 'body.transferId')
  integer(body.expectedRevision, 'body.expectedRevision')
  reservationToken(body)
  if (action === 'dispatch') {
    identifier(body.borrower, 'body.borrower')
  }
  if (action === 'inspect') {
    identifier(body.inspectionId, 'body.inspectionId')
    enumeration(body.finding, 'body.finding', FINDINGS)
  }
  if (action === 'return' && Object.hasOwn(body, 'condition')) {
    enumeration(body.condition, 'body.condition', ['intact', 'review'])
  }
}

export function readEnvelope(value) {
  shape(value, 'envelope', [...envelopes, 'signature'])
  integer(value.version, 'version', 1, 1)
  identifier(value.audience, 'audience')
  identifier(value.sender, 'sender')
  identifier(value.keyId, 'keyId')
  identifier(value.messageId, 'messageId')
  integer(value.sentAt, 'sentAt', 0, 8_640_000_000_000_000)
  enumeration(value.action, 'action', ACTIONS)
  if (OPERATIONS.includes(value.action)) {
    transferBody(value.action, value.body)
  } else if (APPOINTMENT_ACTIONS.includes(value.action)) {
    appointmentBody(value.action, value.body)
  } else {
    readingBody(value.action, value.body)
  }
  return base64url(value.signature, 'signature', 64)
}

export function messageFields(value) {
  return Object.fromEntries(envelopes.map(key => [key, value[key]]))
}
