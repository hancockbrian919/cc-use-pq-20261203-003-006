import { Fault } from '../federation/contract.js'
import {
  LANES, mergeLoadConfig, profileConfig, readLoadConfig,
} from '../federation/load-policy.js'
import { DrillController } from './drill.js'

let waiterSequence = 0

class Waiter {
  constructor(meta, timeoutMs, stage, onTimeout) {
    this.id = ++waiterSequence
    this.meta = meta
    this.stage = stage
    this.enqueuedAt = performance.now()
    this.settled = false
    this.timer = null
    this.onTimeout = onTimeout
    this.resolveGrant = null
    this.rejectWait = null
    this.promise = new Promise((resolve, reject) => {
      this.resolveGrant = resolve
      this.rejectWait = reject
    })
    if (timeoutMs > 0) {
      this.timer = setTimeout(() => {
        if (this.settled) {
          return
        }
        this.settled = true
        clearTimeout(this.timer)
        const error = this.onTimeout?.(this) ?? new Fault(503, 'CAPACITY_DEFERRED', '处理暂缓')
        this.rejectWait(error)
      }, timeoutMs)
      this.timer.unref?.()
    }
  }

  grant(lease) {
    if (this.settled) {
      return false
    }
    this.settled = true
    clearTimeout(this.timer)
    this.resolveGrant(lease)
    return true
  }

  waitMs() {
    return Math.round(performance.now() - this.enqueuedAt)
  }
}

function deferralFault(stage, reason, meta, waitMs, limitMs) {
  const code = stage === 'verify' ? 'CAPACITY_VERIFY_DEFERRED' : 'CAPACITY_WORK_DEFERRED'
  const message = stage === 'verify'
    ? '身份核验等待范围已满，接力站暂缓接收该连接'
    : '已核验业务等待范围已满，接力站暂缓办理，请稍后补领或改用预约机会'
  return new Fault(503, code, message, {
    stage,
    reason,
    lane: meta.lane ?? null,
    member: meta.member ?? null,
    waitMs: waitMs ?? 0,
    limitMs,
    retryAfterMs: Math.min(limitMs, 1000),
  }, { 'retry-after': String(Math.max(1, Math.ceil(Math.min(limitMs, 1000) / 1000))) })
}

// 两级有界调度：
// 1) 核验槽：身份未核实阶段，只携带报文里的原始 sender 作为观察标签，绝不计入馆站份额；
// 2) 业务槽：身份已核验，按 member 身份、车道与成员上限调度，车道之间容量隔离，
//    预约承诺优先，普通请求按馆站轮转，避免单馆查询/补领占掉他馆归还与核实机会。
export class LoadGovernor {
  constructor(input, { clock = Date.now, ledger = null, drill = null } = {}) {
    this.config = readLoadConfig(input)
    this.clock = clock
    this.ledger = ledger
    this.drill = drill ?? new DrillController()
    this.counters = {
      arrived: 0,
      verifyAdmitted: 0,
      verifyDeferred: 0,
      verifyFailures: 0,
      workAdmitted: 0,
      workDeferred: 0,
      completed: 0,
      replyDelivered: 0,
      replyLost: 0,
      replyError: 0,
      byLane: { write: 0, reclaim: 0, read: 0 },
    }
    this.gauges = {
      verifyActive: 0,
      verifyWaiting: 0,
      workActive: 0,
      laneActive: { write: 0, reclaim: 0, read: 0 },
      laneWaiting: { write: 0, reclaim: 0, read: 0 },
      memberActive: new Map(),
    }
    this.verifyWaiters = []
    this.laneWaiters = { write: [], reclaim: [], read: [] }
    this.memberLastGranted = new Map()
    this.grantSequence = 0
  }

  async beforeVerify() {
    await this.drill.beforeVerify(this.config.drillVerifyMs)
  }

  async beforeWork(lane) {
    await this.drill.beforeWork(lane, this.config.drillWorkMs)
  }

  record(event) {
    this.ledger?.record({ at: this.clock(), ...event })
  }

  // ---- 核验阶段 ----
  async acquireVerify(meta) {
    this.counters.arrived += 1
    const cfg = this.config
    if (this.gauges.verifyActive < cfg.verifyConcurrency) {
      this.gauges.verifyActive += 1
      this.record({
        kind: 'verify_admit', stage: 'verify', rawSender: meta.rawSender ?? null,
        action: meta.action ?? null, messageId: meta.messageId ?? null, waitMs: 0,
      })
      return this.verifyLease()
    }
    if (this.verifyWaiters.length >= cfg.verifyQueue) {
      this.counters.verifyDeferred += 1
      this.record({
        kind: 'verify_defer', stage: 'verify', rawSender: meta.rawSender ?? null,
        action: meta.action ?? null, messageId: meta.messageId ?? null,
        outcome: 'queue_full', detail: { queue: cfg.verifyQueue },
      })
      throw deferralFault('verify', 'queue_full', meta, 0, cfg.verifyWaitMs)
    }
    const waiter = new Waiter(meta, cfg.verifyWaitMs, 'verify', candidate => {
      this.removeVerifyWaiter(candidate)
      this.counters.verifyDeferred += 1
      this.record({
        kind: 'verify_defer', stage: 'verify', rawSender: meta.rawSender ?? null,
        action: meta.action ?? null, messageId: meta.messageId ?? null,
        waitMs: candidate.waitMs(), outcome: 'timeout',
      })
      return deferralFault('verify', 'timeout', meta, candidate.waitMs(), cfg.verifyWaitMs)
    })
    this.verifyWaiters.push(waiter)
    this.gauges.verifyWaiting = this.verifyWaiters.length
    this.pumpVerify()
    try {
      return await waiter.promise
    } catch (error) {
      this.removeVerifyWaiter(waiter)
      throw error
    }
  }

  verifyLease() {
    let released = false
    return {
      stage: 'verify',
      release: () => {
        if (released) {
          return
        }
        released = true
        this.gauges.verifyActive = Math.max(0, this.gauges.verifyActive - 1)
        this.pumpVerify()
      },
    }
  }

  removeVerifyWaiter(waiter) {
    const index = this.verifyWaiters.indexOf(waiter)
    if (index !== -1) {
      this.verifyWaiters.splice(index, 1)
      this.gauges.verifyWaiting = this.verifyWaiters.length
    }
  }

  pumpVerify() {
    while (this.gauges.verifyActive < this.config.verifyConcurrency) {
      const waiter = this.verifyWaiters.shift()
      if (!waiter) {
        break
      }
      if (waiter.settled) {
        continue
      }
      this.gauges.verifyActive += 1
      const waitMs = waiter.waitMs()
      const lease = this.verifyLease()
      if (!waiter.grant(lease)) {
        this.gauges.verifyActive -= 1
        continue
      }
      this.counters.verifyAdmitted += 1
      this.record({
        kind: 'verify_admit', stage: 'verify', rawSender: waiter.meta.rawSender ?? null,
        action: waiter.meta.action ?? null, messageId: waiter.meta.messageId ?? null, waitMs,
      })
    }
    this.gauges.verifyWaiting = this.verifyWaiters.length
  }

  recordVerifyFailure(error, meta) {
    this.counters.verifyFailures += 1
    this.record({
      kind: 'verify_failure', stage: 'verify', rawSender: meta.rawSender ?? null,
      action: meta.action ?? null, messageId: meta.messageId ?? null,
      httpStatus: error?.status ?? 400, outcome: error?.code ?? 'INVALID',
    })
  }

  // ---- 业务阶段 ----
  async acquireWork(meta) {
    const cfg = this.config
    const lane = meta.lane
    if (this.laneWaiters[lane].length >= cfg.laneQueue[lane]) {
      this.counters.workDeferred += 1
      this.record({
        kind: 'work_defer', stage: 'work', member: meta.member, lane,
        action: meta.action ?? null, messageId: meta.messageId ?? null,
        reservationId: meta.reservationId ?? null, outcome: 'queue_full',
        detail: { queue: cfg.laneQueue[lane] },
      })
      throw deferralFault('work', 'queue_full', meta, 0, cfg.laneWaitMs[lane])
    }
    const waiter = new Waiter(meta, cfg.laneWaitMs[lane], 'work', candidate => {
      this.removeWorkWaiter(candidate)
      this.counters.workDeferred += 1
      this.record({
        kind: 'work_defer', stage: 'work', member: meta.member, lane,
        action: meta.action ?? null, messageId: meta.messageId ?? null,
        reservationId: meta.reservationId ?? null, waitMs: candidate.waitMs(), outcome: 'timeout',
      })
      return deferralFault('work', 'timeout', meta, candidate.waitMs(), cfg.laneWaitMs[lane])
    })
    this.laneWaiters[lane].push(waiter)
    this.refreshWaitingGauges()
    this.pumpWork()
    try {
      return await waiter.promise
    } catch (error) {
      this.removeWorkWaiter(waiter)
      throw error
    }
  }

  removeWorkWaiter(waiter) {
    const queue = this.laneWaiters[waiter.meta.lane]
    const index = queue.indexOf(waiter)
    if (index !== -1) {
      queue.splice(index, 1)
      this.refreshWaitingGauges()
    }
  }

  refreshWaitingGauges() {
    for (const lane of LANES) {
      this.gauges.laneWaiting[lane] = this.laneWaiters[lane].length
    }
  }

  memberActiveCount(member) {
    return this.gauges.memberActive.get(member) ?? 0
  }

  pickWorkWaiter() {
    const cfg = this.config
    if (this.gauges.workActive >= cfg.workConcurrency) {
      return null
    }
    const eligible = []
    for (const lane of LANES) {
      if (this.gauges.laneActive[lane] >= cfg.laneConcurrency[lane]) {
        continue
      }
      for (const waiter of this.laneWaiters[lane]) {
        if (waiter.settled) {
          continue
        }
        if (this.memberActiveCount(waiter.meta.member) >= cfg.memberConcurrency) {
          continue
        }
        eligible.push(waiter)
      }
    }
    if (eligible.length === 0) {
      return null
    }
    // 预约承诺优先：已预约请求在车道容量内按到达顺序兑现。
    const reserved = eligible.filter(waiter => waiter.meta.reservationId)
    if (reserved.length > 0) {
      return reserved.sort((a, b) => a.enqueuedAt - b.enqueuedAt)[0]
    }
    // 普通请求按馆站最近获配顺序轮转，保证单馆不能连续占满机会。
    const byMember = new Map()
    for (const waiter of eligible) {
      const group = byMember.get(waiter.meta.member) ?? []
      group.push(waiter)
      byMember.set(waiter.meta.member, group)
    }
    let chosenMember = null
    let chosenLast = Infinity
    for (const [member] of byMember) {
      const last = this.memberLastGranted.get(member) ?? -1
      if (last < chosenLast) {
        chosenLast = last
        chosenMember = member
      }
    }
    return byMember.get(chosenMember)
      .sort((a, b) => a.enqueuedAt - b.enqueuedAt)[0]
  }

  grantWork(waiter) {
    const queue = this.laneWaiters[waiter.meta.lane]
    const index = queue.indexOf(waiter)
    if (index !== -1) {
      queue.splice(index, 1)
    }
    this.gauges.workActive += 1
    this.gauges.laneActive[waiter.meta.lane] += 1
    this.gauges.memberActive.set(
      waiter.meta.member, this.memberActiveCount(waiter.meta.member) + 1,
    )
    this.memberLastGranted.set(waiter.meta.member, ++this.grantSequence)
    const waitMs = waiter.waitMs()
    const lease = this.makeWorkLease(waiter)
    if (!waiter.grant(lease)) {
      this.releaseWorkCounts(waiter.meta)
      return
    }
    this.counters.workAdmitted += 1
    this.counters.byLane[waiter.meta.lane] += 1
    this.record({
      kind: 'work_admit', stage: 'work', member: waiter.meta.member,
      lane: waiter.meta.lane, action: waiter.meta.action ?? null,
      messageId: waiter.meta.messageId ?? null,
      reservationId: waiter.meta.reservationId ?? null, waitMs,
    })
  }

  makeWorkLease(waiter) {
    let released = false
    const startedAt = performance.now()
    return {
      stage: 'work',
      member: waiter.meta.member,
      lane: waiter.meta.lane,
      waitMs: waiter.waitMs(),
      runMs: () => Math.round(performance.now() - startedAt),
      release: () => {
        if (released) {
          return
        }
        released = true
        this.releaseWorkCounts(waiter.meta)
        this.pumpWork()
      },
    }
  }

  releaseWorkCounts(meta) {
    this.gauges.workActive = Math.max(0, this.gauges.workActive - 1)
    this.gauges.laneActive[meta.lane] = Math.max(0, this.gauges.laneActive[meta.lane] - 1)
    const next = this.memberActiveCount(meta.member) - 1
    if (next <= 0) {
      this.gauges.memberActive.delete(meta.member)
    } else {
      this.gauges.memberActive.set(meta.member, next)
    }
  }

  pumpWork() {
    let guard = 0
    while (guard++ < 10_000) {
      const waiter = this.pickWorkWaiter()
      if (!waiter) {
        break
      }
      this.grantWork(waiter)
    }
    this.refreshWaitingGauges()
  }

  recordJobDone(lease, meta, status, outcome) {
    this.counters.completed += 1
    this.record({
      kind: 'job_done', stage: 'work', member: meta.member, lane: meta.lane,
      action: meta.action ?? null, messageId: meta.messageId ?? null,
      reservationId: meta.reservationId ?? null, httpStatus: status ?? null,
      outcome: outcome ?? (status >= 400 ? 'rejected' : 'ok'),
      waitMs: lease?.waitMs ?? null, runMs: lease?.runMs?.() ?? null,
    })
  }

  recordReply(kind, meta) {
    if (kind === 'lost') {
      this.counters.replyLost += 1
    } else if (kind === 'error') {
      this.counters.replyError += 1
    } else {
      this.counters.replyDelivered += 1
      return
    }
    this.record({
      kind: kind === 'lost' ? 'reply_lost' : 'reply_error',
      stage: 'return', member: meta.member ?? null, lane: meta.lane ?? null,
      action: meta.action ?? null, messageId: meta.messageId ?? null,
      reservationId: meta.reservationId ?? null,
    })
  }

  update(patch) {
    this.config = mergeLoadConfig(this.config, patch ?? {})
    this.record({ kind: 'limits_change', outcome: JSON.stringify(patch ?? {}) })
    this.pumpVerify()
    this.pumpWork()
    return this.snapshot()
  }

  applyProfile(name) {
    this.config = profileConfig(name)
    this.record({ kind: 'profile_change', outcome: name })
    this.pumpVerify()
    this.pumpWork()
    return this.snapshot()
  }

  snapshot() {
    return {
      at: this.clock(),
      config: structuredClone(this.config),
      counters: {
        ...this.counters,
        byLane: { ...this.counters.byLane },
      },
      gauges: {
        verifyActive: this.gauges.verifyActive,
        verifyWaiting: this.gauges.verifyWaiting,
        workActive: this.gauges.workActive,
        laneActive: { ...this.gauges.laneActive },
        laneWaiting: { ...this.gauges.laneWaiting },
        memberActive: Object.fromEntries(this.gauges.memberActive),
      },
      drill: this.drill.snapshot(),
    }
  }
}
