import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRelay } from '../http/server.js'
import { backupDatabase, inspectDatabase } from '../register/maintenance.js'
import { StationClient } from '../station/client.js'
import { Outbox } from '../station/outbox.js'
import { demoBundle, demoSettings } from './provision.js'

const temporary = await mkdtemp(join(tmpdir(), 'library-service-'))
const database = join(temporary, 'relay.sqlite')
const bundle = demoBundle()
const loadConfig = {
  verifyConcurrency: 8,
  verifyQueue: 256,
  verifyWaitMs: 4_000,
  workConcurrency: 8,
  laneConcurrency: { write: 4, reclaim: 2, read: 1 },
  laneQueue: { write: 32, reclaim: 32, read: 4 },
  laneWaitMs: { write: 4_000, reclaim: 4_000, read: 2_000 },
  memberConcurrency: 4,
}
const options = {
  config: bundle.directory,
  relayPrivateKey: bundle.relay.pem,
  relayKeyId: bundle.relayKeyId,
  database,
  load: loadConfig,
}
let service
try {
  async function start() {
    service = createRelay(options)
    const { port } = await service.listen()
    const url = 'http://127.0.0.1:' + port
    return sender => new StationClient(demoSettings(bundle, sender, url), bundle.stations[sender].pem)
  }

  let station = await start()
  const ref = { copyId: 'copy-river', transferId: 'loan-main' }
  const owner = station('river-lib')
  const queuePath = join(temporary, 'outbox')
  const queue = new Outbox(queuePath, owner)
  await queue.stage('dispatch', { ...ref, expectedRevision: 0, borrower: 'garden-lib' }, 'send-main')
  const { body } = await owner.send('dispatch', { ...ref, expectedRevision: 0, borrower: 'garden-lib' }, 'send-main')
  assert.equal(body.result.receipt.phase, 'dispatched')
  const borrower = station('garden-lib')
  const received = await borrower.send('receive', { ...ref, expectedRevision: 1 }, 'read-main')
  assert.equal(received.body.result.receipt.phase, 'loaned')
  const hub = station('hill-lib')
  const returned = await hub.send('return', { ...ref, expectedRevision: 2, condition: 'review' }, 'give-main')
  assert.equal(returned.body.result.receipt.phase, 'returning')
  await service.close()
  station = await start()
  const after = station('river-lib')
  const recovered = await new Outbox(queuePath, after).recover('send-main')
  assert.deepEqual(recovered.receipt, body.result.receipt)
  const shelved = await after.send('shelve', { ...ref, expectedRevision: 3 }, 'shelve-main')
  assert.equal(shelved.body.result.receipt.phase, 'needs-review')
  const history = await station('hill-lib').send('activity', { after: 0, limit: 10 })
  assert.deepEqual(history.body.result.events.map(event => event.action), ['return', 'shelve'])
  const backup = join(temporary, 'copy.sqlite')
  const report = await backupDatabase(database, backup)
  assert.deepEqual(inspectDatabase(backup, { audience: bundle.directory.audience, head: report.head }), report)
  assert.equal(report.sequence, 4)
  console.log(JSON.stringify({
    回执: recovered.receipt.sequence,
    归还后的原馆状态: shelved.body.result.receipt.phase,
    代收馆可见动作: history.body.result.events.map(event => event.action),
    备份事件数: report.sequence,
    摘要一致: true,
  }))

  // ---- 防过载与预约机会演练：全部使用本地正常签名的合成请求 ----
  const liveUrl = 'http://127.0.0.1:' + service.server.address().port
  const waitForGauge = async (predicate, timeout = 5_000) => {
    const started = Date.now()
    while (!predicate()) {
      if (Date.now() - started > timeout) {
        throw new Error('等待负荷指标超时')
      }
      await new Promise(resolve => setTimeout(resolve, 5))
    }
  }
  const admin = await fetch(liveUrl + '/admin/load').then(response => response.json())
  assert.equal(admin.config.laneConcurrency.read, 1)
  assert.ok(admin.gauges && admin.counters)

  // 湖馆预约一次写车道机会，借给山馆，由山馆凭核验后的原身份兑现。
  const lake = station('lake-lib')
  const hill = station('hill-lib')
  const reserved = await lake.send('reserve', {
    reservationId: 'acc-res-lake', scope: { lane: 'write' }, ttlMs: 600_000,
  }, 'acc-appt-lake')
  assert.equal(reserved.status, 201)
  await lake.send('lend', { reservationId: 'acc-res-lake', to: 'hill-lib' }, 'acc-lend-lake')
  const lakeDispatch = await lake.send('dispatch', {
    copyId: 'copy-lake', transferId: 'loan-acc-lake', expectedRevision: 0, borrower: 'hill-lib',
  }, 'acc-lake-dispatch')
  assert.equal(lakeDispatch.body.result.receipt.sequence, 5)
  const hillReceive = await hill.send('receive', {
    copyId: 'copy-lake', transferId: 'loan-acc-lake', expectedRevision: 1,
    reservationId: 'acc-res-lake',
  }, 'acc-lake-receive')
  assert.equal(hillReceive.status, 201)
  assert.equal(hillReceive.body.result.receipt.sequence, 6)
  const ticket = await hill.send('reservation', { reservationId: 'acc-res-lake' }, 'acc-appt-q')
  assert.equal(ticket.body.result.reservation.status, 'used')
  assert.equal(ticket.body.result.reservation.usedSequence, 6)
  assert.equal(ticket.body.result.reservation.usedMember, 'hill-lib')

  // 读车道洪峰配合演练屏障：1 个在办、4 个排队、其余立即收到有界暂缓，释放后全部收敛。
  service.drill.hold('read')
  const burst = Promise.all([...Array(8)].map((_, i) => {
    const envelope = station('river-lib').envelope('activity', { after: 0, limit: 5 }, 'acc-burst-' + i)
    return fetch(liveUrl + '/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(envelope),
    }).then(async response => ({
      status: response.status,
      code: (await response.json().catch(() => ({})))?.error?.code ?? null,
    }))
  }))
  await waitForGauge(() => service.load.snapshot().gauges.laneActive.read === 1
    && service.load.snapshot().gauges.laneWaiting.read === 4)
  // 等所有并发请求完成准入判定：屏障仍占着车道，迟到者会稳定收到队列满暂缓。
  await new Promise(resolve => setTimeout(resolve, 200))
  service.drill.release('read')
  const burstReplies = await burst
  assert.ok(burstReplies.every(reply => reply.status === 200
    || (reply.status === 503 && String(reply.code).startsWith('CAPACITY_'))))
  assert.ok(burstReplies.some(reply => reply.status === 503))
  await waitForGauge(() => service.load.snapshot().gauges.laneActive.read === 0
    && service.load.snapshot().gauges.laneWaiting.read === 0)

  // 值班台账 CLI 从台账分辨三类压力并核对预约安排。
  const loadCliPath = fileURLToPath(new URL('./load.js', import.meta.url))
  const loadStats = JSON.parse(execFileSync(process.execPath,
    [loadCliPath, 'stats', '--database', database], { encoding: 'utf8' }))
  assert.equal(loadStats['压力分辨']['发出预约'], 1)
  assert.equal(loadStats['压力分辨']['借出预约'], 1)
  assert.ok(loadStats['压力分辨']['业务排队暂缓'] >= 1)
  // tools/load.js live 的子进程 HTTP 路径由 tests/overload.test.js 以异步子进程覆盖
  // （这里若用同步 exec 会冻结本进程内的服务事件循环）。

  // 再次重启：已发出的安排仍有可核对结局，最终备份包含预约核对结果。
  await service.close()
  station = await start()
  const restartedHill = station('hill-lib')
  const durable = await restartedHill.send('reservation', {
    reservationId: 'acc-res-lake',
  }, 'acc-appt-restart')
  assert.equal(durable.body.result.reservation.status, 'used')
  assert.equal(durable.body.result.reservation.usedSequence, 6)
  assert.equal(service.check().sequence, 6)
  const finalBackup = join(temporary, 'copy-final.sqlite')
  const finalReport = await backupDatabase(database, finalBackup)
  assert.deepEqual(inspectDatabase(finalBackup, {
    audience: bundle.directory.audience, head: finalReport.head,
  }), finalReport)
  assert.equal(finalReport.sequence, 6)
  assert.equal(finalReport.reservations, 1)
  assert.equal(finalReport.reservationsUsed, 1)
  console.log(JSON.stringify({
    预约兑现: { 编号: 'acc-res-lake', 兑现事件序号: 6, 持有馆: 'hill-lib' },
    洪峰HTTP状态: burstReplies.map(reply => reply.status),
    压力台账: loadStats['压力分辨'],
    实时负荷观察: {
      配置车道: admin.config.laneConcurrency,
      '洪峰后排空 gauges': service.load.snapshot().gauges,
    },
    最终备份事件数: finalReport.sequence,
    预约核对: `${finalReport.reservationsUsed}/${finalReport.reservations} 已兑现`,
  }))
} finally {
  if (service) {
    await service.close()
  }
  await rm(temporary, { recursive: true, force: true })
}
