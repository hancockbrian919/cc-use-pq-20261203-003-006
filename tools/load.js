import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'
import { resolve } from 'node:path'

// 值班观察入口：
//   node tools/load.js stats --database state/custody.sqlite
//   node tools/load.js reservations --database state/custody.sqlite
//   node tools/load.js live --endpoint http://127.0.0.1:8080 [--token ...]
//   node tools/load.js profile --endpoint http://127.0.0.1:8080 --name idle [--token ...]
//   node tools/load.js limits --endpoint ... --patch '{"laneConcurrency":{"read":8}}'
const PRESSURE_LABELS = [
  ['verify_admitted', '等待核验后准入'],
  ['verify_deferred', '核验排队暂缓'],
  ['verify_failures', '核验失败/身份无效'],
  ['work_admitted', '已核验后业务准入'],
  ['work_deferred', '业务排队暂缓'],
  ['reply_lost', '已办结但回信丢弃'],
  ['reply_errors', '回程发送异常'],
  ['reserved', '发出预约'],
  ['lent', '借出预约'],
  ['redeemed', '兑现预约'],
]

function openLedger(path) {
  const db = new DatabaseSync(resolve(path), { readOnly: true, allowExtension: false })
  try {
    db.exec('PRAGMA query_only = ON')
    const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='load_events'").get()
    if (!has) {
      throw new Error('该台账尚无防过载台账（load_events），请用当前版本服务办理过请求后再观察')
    }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function stats(database) {
  const db = openLedger(database)
  try {
    const pressure = db.prepare(`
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
    `).get()
    const waits = db.prepare(`
      SELECT stage, lane,
             count(*) AS n, coalesce(sum(wait_ms),0) AS wait_total, max(wait_ms) AS wait_max
      FROM load_events WHERE kind IN ('verify_admit','work_admit')
      GROUP BY stage, lane ORDER BY stage, lane
    `).all()
    const deferReasons = db.prepare(`
      SELECT stage, outcome, count(*) AS n FROM load_events
      WHERE kind IN ('verify_defer','work_defer') GROUP BY stage, outcome
    `).all()
    const laneJobs = db.prepare(`
      SELECT lane, http_status, count(*) AS n, coalesce(sum(run_ms),0) AS run_total, max(run_ms) AS run_max
      FROM load_events WHERE kind = 'job_done' GROUP BY lane, http_status ORDER BY lane, http_status
    `).all()
    const reservations = db.prepare('SELECT status, count(*) AS n FROM reservations GROUP BY status').all()
    const recent = db.prepare('SELECT at, kind, stage, member, raw_sender, lane, action, message_id, outcome, wait_ms FROM load_events ORDER BY id DESC LIMIT 12').all()
    return {
      压力分辨: Object.fromEntries(PRESSURE_LABELS.map(([key, label]) => [label, Number(pressure[key] ?? 0)])),
      等待耗时: waits.map(row => ({
        阶段: row.stage === 'verify' ? '等待核验' : '已核验后业务等待',
        车道: row.lane ?? '-', 次数: Number(row.n),
        等待总毫秒: Number(row.wait_total), 最大等待毫秒: Number(row.wait_max),
      })),
      暂缓原因: deferReasons.map(row => ({ 阶段: row.stage, 原因: row.outcome, 次数: Number(row.n) })),
      车道办理: laneJobs.map(row => ({
        车道: row.lane, HTTP: row.http_status, 次数: Number(row.n),
        办理总毫秒: Number(row.run_total), 最大办理毫秒: Number(row.run_max),
      })),
      预约结局: Object.fromEntries(reservations.map(row => [row.status, Number(row.n)])),
      最近台账: recent,
    }
  } finally {
    db.close()
  }
}

function reservations(database, limit = 100) {
  const db = openLedger(database)
  try {
    return db.prepare('SELECT * FROM reservations ORDER BY created_at DESC LIMIT ?').all(limit)
      .map(row => ({ ...row, scope_actions: JSON.parse(row.scope_actions) }))
  } finally {
    db.close()
  }
}

async function adminFetch(endpoint, token, method = 'GET', body) {
  const url = endpoint.replace(/\/$/, '') + '/admin/load'
  const headers = { 'content-type': 'application/json' }
  if (token) {
    headers.authorization = 'Bearer ' + token
  }
  const response = await fetch(url, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
  })
  const text = await response.text()
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`管理接口返回无法解析（HTTP ${response.status}）：${text.slice(0, 200)}`)
  }
  if (!response.ok) {
    throw new Error(`管理接口拒绝（HTTP ${response.status}）：${parsed?.error?.code ?? text}`)
  }
  return parsed
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      database: { type: 'string', default: 'state/custody.sqlite' },
      endpoint: { type: 'string', default: 'http://127.0.0.1:8080' },
      token: { type: 'string' },
      name: { type: 'string' },
      patch: { type: 'string' },
      limit: { type: 'string', default: '100' },
    },
  })
  const [command] = positionals
  let report
  switch (command) {
    case 'stats':
      report = stats(values.database)
      break
    case 'reservations':
      report = reservations(values.database, Number(values.limit))
      break
    case 'live':
      report = await adminFetch(values.endpoint, values.token)
      break
    case 'profile':
      if (!values.name) {
        throw new Error('profile 需要 --name balanced|peak|idle')
      }
      report = await adminFetch(values.endpoint, values.token, 'POST', { profile: values.name })
      break
    case 'limits':
      if (!values.patch) {
        throw new Error('limits 需要 --patch JSON，例如 \'{"laneConcurrency":{"read":8}}\'')
      }
      report = await adminFetch(values.endpoint, values.token, 'POST', JSON.parse(values.patch))
      break
    default:
      throw new Error('可用操作为 stats、reservations、live、profile 或 limits')
  }
  console.log(JSON.stringify(report, null, 2))
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
