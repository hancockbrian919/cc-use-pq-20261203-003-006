import {
  ACTIONS, OPERATIONS, Fault, enumeration, integer, record, shape,
} from './contract.js'

// 工作车道：写保管责任、补领与安排核实、普通活动/状态查询。
export const LANES = Object.freeze(['write', 'reclaim', 'read'])
export const STAGES = Object.freeze(['verify', 'work', 'return'])

export const DEFAULT_LOAD = Object.freeze({
  profile: 'balanced',
  // 等待身份核验的并发槽与有界等待范围（身份未核实，不按馆站标识计份额）。
  verifyConcurrency: 8,
  verifyQueue: 256,
  verifyWaitMs: 4_000,
  // 已核验后的业务处理总槽。
  workConcurrency: 16,
  laneConcurrency: Object.freeze({ write: 8, reclaim: 4, read: 8 }),
  laneQueue: Object.freeze({ write: 256, reclaim: 128, read: 256 }),
  laneWaitMs: Object.freeze({ write: 6_000, reclaim: 6_000, read: 6_000 }),
  // 单个已核验馆站（按 member 身份，不按 keyId/连接）同时在办的工作上限。
  memberConcurrency: 8,
  // 每个馆站可保留的未使用预约数与默认有效期。
  reservationMaxActive: 16,
  reservationTtlMs: 600_000,
  // 演练用的人工时延（毫秒，0 表示关闭），不影响真实签名与台账。
  drillVerifyMs: 0,
  drillWorkMs: 0,
})

export const LOAD_PROFILES = Object.freeze({
  balanced: {
    verifyConcurrency: DEFAULT_LOAD.verifyConcurrency,
    verifyQueue: DEFAULT_LOAD.verifyQueue,
    verifyWaitMs: DEFAULT_LOAD.verifyWaitMs,
    workConcurrency: DEFAULT_LOAD.workConcurrency,
    laneConcurrency: { ...DEFAULT_LOAD.laneConcurrency },
    laneQueue: { ...DEFAULT_LOAD.laneQueue },
    laneWaitMs: { ...DEFAULT_LOAD.laneWaitMs },
    memberConcurrency: DEFAULT_LOAD.memberConcurrency,
  },
  peak: {
    verifyConcurrency: 2,
    verifyQueue: 32,
    verifyWaitMs: 1_500,
    workConcurrency: 4,
    laneConcurrency: { write: 2, reclaim: 1, read: 2 },
    laneQueue: { write: 16, reclaim: 16, read: 32 },
    laneWaitMs: { write: 2_000, reclaim: 2_000, read: 2_000 },
    memberConcurrency: 2,
  },
  idle: {
    verifyConcurrency: 16,
    verifyQueue: 1_024,
    verifyWaitMs: 8_000,
    workConcurrency: 32,
    laneConcurrency: { write: 12, reclaim: 8, read: 16 },
    laneQueue: { write: 512, reclaim: 256, read: 1_024 },
    laneWaitMs: { write: 10_000, reclaim: 10_000, read: 10_000 },
    memberConcurrency: 16,
  },
})

const TOP_KEYS = [
  'profile', 'verifyConcurrency', 'verifyQueue', 'verifyWaitMs', 'workConcurrency',
  'laneConcurrency', 'laneQueue', 'laneWaitMs', 'memberConcurrency',
  'reservationMaxActive', 'reservationTtlMs', 'drillVerifyMs', 'drillWorkMs',
]

function laneMap(value, field, { min, max }) {
  record(value, field)
  shape(value, field, [...LANES])
  const result = {}
  for (const lane of LANES) {
    result[lane] = integer(value[lane], field + '.' + lane, min, max)
  }
  return result
}

export function readLoadConfig(input) {
  if (input === undefined || input === null) {
    return structuredClone(DEFAULT_LOAD)
  }
  shape(input, 'load', [], TOP_KEYS)
  const config = structuredClone(DEFAULT_LOAD)
  if (Object.hasOwn(input, 'profile')) {
    enumeration(input.profile, 'load.profile', Object.keys(LOAD_PROFILES))
    config.profile = input.profile
  }
  for (const key of [
    'verifyConcurrency', 'verifyQueue', 'verifyWaitMs', 'workConcurrency',
    'memberConcurrency', 'reservationMaxActive', 'reservationTtlMs',
  ]) {
    if (Object.hasOwn(input, key)) {
      const bounds = {
        verifyConcurrency: [1, 64], verifyQueue: [0, 4096], verifyWaitMs: [1, 60_000],
        workConcurrency: [1, 256], memberConcurrency: [1, 64],
        reservationMaxActive: [1, 256], reservationTtlMs: [1_000, 86_400_000],
      }[key]
      config[key] = integer(input[key], 'load.' + key, bounds[0], bounds[1])
    }
  }
  if (Object.hasOwn(input, 'drillVerifyMs')) {
    config.drillVerifyMs = integer(input.drillVerifyMs, 'load.drillVerifyMs', 0, 10_000)
  }
  if (Object.hasOwn(input, 'drillWorkMs')) {
    config.drillWorkMs = integer(input.drillWorkMs, 'load.drillWorkMs', 0, 10_000)
  }
  if (Object.hasOwn(input, 'laneConcurrency')) {
    config.laneConcurrency = laneMap(input.laneConcurrency, 'load.laneConcurrency', { min: 1, max: 64 })
  }
  if (Object.hasOwn(input, 'laneQueue')) {
    config.laneQueue = laneMap(input.laneQueue, 'load.laneQueue', { min: 0, max: 4096 })
  }
  if (Object.hasOwn(input, 'laneWaitMs')) {
    config.laneWaitMs = laneMap(input.laneWaitMs, 'load.laneWaitMs', { min: 1, max: 120_000 })
  }
  // 总槽不应小于各车道上限之和会让隔离失效；允许操作者显式超配，只做一致性提示由快照暴露。
  return config
}

export function mergeLoadConfig(current, patch) {
  const merged = { ...current, ...patch }
  for (const key of ['laneConcurrency', 'laneQueue', 'laneWaitMs']) {
    if (patch[key]) {
      merged[key] = { ...current[key], ...patch[key] }
    }
  }
  return readLoadConfig(merged)
}

export function profileConfig(name) {
  const preset = LOAD_PROFILES[name]
  if (!preset) {
    throw new Fault(400, 'LOAD_PROFILE_UNKNOWN', '未知的负荷时段配置', { profile: name, allowed: Object.keys(LOAD_PROFILES) })
  }
  return readLoadConfig({ ...preset, profile: name })
}

// 动作到处理车道的归属。预约/借出是已核验后的台账写；预约状态查询归补领核实车道。
export function laneForAction(action) {
  if (OPERATIONS.includes(action) || action === 'reserve' || action === 'lend') {
    return 'write'
  }
  if (action === 'receipt' || action === 'reservation') {
    return 'reclaim'
  }
  if (action === 'status' || action === 'activity') {
    return 'read'
  }
  throw new Fault(400, 'ACTION_UNKNOWN', '未知动作无法分配处理车道', { action, allowed: ACTIONS })
}

// 调度车道到预约范围车道的对应：read 车道承载 status/activity 普通查询，
// 在预约范围中命名为 query；reclaim 承载回执补领与安排核实。
const SCOPE_LANE_BY_WORK_LANE = { write: 'write', reclaim: 'reclaim', read: 'query' }

// 预约范围是否覆盖某个实际办理动作。
export function scopeAllows(scope, action, lane) {
  if (scope.actions && scope.actions.length > 0) {
    return scope.actions.includes(action)
  }
  if (scope.lane === 'any') {
    return true
  }
  return scope.lane === lane || scope.lane === SCOPE_LANE_BY_WORK_LANE[lane]
}
