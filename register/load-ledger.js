// 防过载台账：把准入、等待、暂缓、核验失败与回程异常持久化到同一 SQLite 台账，
// 供值班人员按“等待核验 / 已核验后业务等待 / 确认回程不畅”三类压力核对处置效果。
export class LoadLedger {
  constructor(db) {
    this.db = db
    this.sql = {
      insert: db.prepare(`
        INSERT INTO load_events
          (at, kind, stage, member, raw_sender, lane, action, message_id, reservation_id,
           http_status, outcome, wait_ms, run_ms, detail)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      pressure: db.prepare(`
        SELECT
          sum(CASE WHEN kind = 'verify_admit' THEN 1 ELSE 0 END) AS verify_admitted,
          sum(CASE WHEN kind = 'verify_defer' THEN 1 ELSE 0 END) AS verify_deferred,
          sum(CASE WHEN kind = 'verify_failure' THEN 1 ELSE 0 END) AS verify_failures,
          sum(CASE WHEN kind = 'work_admit' THEN 1 ELSE 0 END) AS work_admitted,
          sum(CASE WHEN kind = 'work_defer' THEN 1 ELSE 0 END) AS work_deferred,
          sum(CASE WHEN kind = 'reply_lost' THEN 1 ELSE 0 END) AS reply_lost,
          sum(CASE WHEN kind = 'reply_error' THEN 1 ELSE 0 END) AS reply_errors,
          sum(CASE WHEN kind = 'reserve' THEN 1 ELSE 0 END) AS reserved,
          sum(CASE WHEN kind = 'lend' THEN 1 ELSE 0 END) AS lent,
          sum(CASE WHEN kind = 'redeem' THEN 1 ELSE 0 END) AS redeemed
        FROM load_events
      `),
      summary: db.prepare(`
        SELECT kind, stage, lane, outcome, count(*) AS n,
               coalesce(sum(wait_ms), 0) AS wait_total,
               coalesce(max(wait_ms), 0) AS wait_max,
               coalesce(sum(run_ms), 0) AS run_total,
               coalesce(max(run_ms), 0) AS run_max
        FROM load_events GROUP BY kind, stage, lane, outcome ORDER BY kind
      `),
      recent: db.prepare('SELECT * FROM load_events ORDER BY id DESC LIMIT ?'),
      reservationStats: db.prepare('SELECT status, count(*) AS n FROM reservations GROUP BY status'),
      reservationList: db.prepare('SELECT * FROM reservations ORDER BY created_at DESC LIMIT ?'),
    }
    this.errors = 0
  }

  record(event) {
    const row = {
      at: event.at ?? Date.now(),
      kind: event.kind,
      stage: event.stage ?? null,
      member: event.member ?? null,
      rawSender: event.rawSender ?? null,
      lane: event.lane ?? null,
      action: event.action ?? null,
      messageId: event.messageId ?? null,
      reservationId: event.reservationId ?? null,
      httpStatus: event.httpStatus ?? null,
      outcome: event.outcome ?? null,
      waitMs: event.waitMs ?? null,
      runMs: event.runMs ?? null,
      detail: event.detail === undefined ? null
        : (typeof event.detail === 'string' ? event.detail : JSON.stringify(event.detail)),
    }
    try {
      this.sql.insert.run(
        row.at, row.kind, row.stage, row.member, row.rawSender, row.lane, row.action,
        row.messageId, row.reservationId, row.httpStatus, row.outcome,
        row.waitMs, row.runMs, row.detail,
      )
    } catch {
      // 台账记录失败不能反过来拖垮办理；错误数由观察接口暴露。
      this.errors += 1
    }
  }

  pressure() {
    const row = this.sql.pressure.get()
    return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Number(value ?? 0)]))
  }

  breakdown() {
    return this.sql.summary.all().map(row => ({
      kind: row.kind,
      stage: row.stage,
      lane: row.lane,
      outcome: row.outcome,
      count: Number(row.n),
      waitTotalMs: Number(row.wait_total),
      waitMaxMs: Number(row.wait_max),
      runTotalMs: Number(row.run_total),
      runMaxMs: Number(row.run_max),
    }))
  }

  recent(limit = 50) {
    return this.sql.recent.all(limit).map(row => ({
      ...row,
      detail: row.detail ? JSON.parse(row.detail) : null,
    }))
  }

  reservationSummary() {
    const result = { available: 0, used: 0, expired: 0 }
    for (const row of this.sql.reservationStats.all()) {
      result[row.status] = Number(row.n)
    }
    return result
  }

  reservations(limit = 100) {
    return this.sql.reservationList.all(limit).map(row => ({
      ...row,
      scope_actions: JSON.parse(row.scope_actions),
    }))
  }

  report() {
    return {
      pressure: this.pressure(),
      breakdown: this.breakdown(),
      reservations: this.reservationSummary(),
      ledgerErrors: this.errors,
    }
  }
}
