import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { createRelay } from '../http/server.js'
import { StationClient } from '../station/client.js'
import { Outbox } from '../station/outbox.js'
import { backupDatabase, inspectDatabase } from '../register/maintenance.js'
import { createKeyPair, demoBundle, demoSettings } from '../tools/provision.js'

const runCli = promisify(execFile)

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitUntil(predicate, { timeout = 5_000, interval = 5, label = '条件' } = {}) {
  const started = Date.now()
  while (true) {
    const value = predicate()
    if (value) {
      return value
    }
    if (Date.now() - started > timeout) {
      throw new Error('等待超时：' + label)
    }
    await sleep(interval)
  }
}

async function makeHarness(t, load, { adminToken = null, bundle = demoBundle() } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'library-overload-'))
  const database = join(directory, 'relay.sqlite')
  const instances = []
  async function start(extra = {}) {
    const instance = createRelay({
      config: bundle.directory,
      relayPrivateKey: bundle.relay.pem,
      relayKeyId: bundle.relayKeyId,
      database,
      load,
      clock: Date.now,
      log: () => {},
      adminToken,
      ...extra,
    })
    const { port } = await instance.listen()
    const endpoint = 'http://127.0.0.1:' + port
    instances.push(instance)
    return { instance, endpoint }
  }
  const first = await start()
  t.after(async () => {
    await Promise.all(instances.map(instance => instance.close().catch(() => {})))
    await rm(directory, { recursive: true, force: true })
  })
  function client(endpoint, id, pem = bundle.stations[id]?.pem, overrides = {}) {
    return new StationClient(
      { ...demoSettings(bundle, id, endpoint), timeoutMs: 10_000, ...overrides },
      pem,
    )
  }
  async function postRaw(endpoint, envelope, headers = {}) {
    const response = await fetch(endpoint + '/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(envelope),
    })
    let body = null
    try {
      body = await response.json()
    } catch {
      // 未签名错误可能无 JSON。
    }
    return { status: response.status, body, headers: response.headers }
  }
  async function restart(loadOverride = undefined) {
    for (const instance of instances.splice(0)) {
      await instance.close().catch(() => {})
    }
    return start({ load: loadOverride ?? load })
  }
  return {
    directory, database, bundle, instances, start, restart, client, postRaw,
    ...first,
  }
}

function deferredError(code) {
  return error => error.deferred === true && error.code === code
}

function signedFault(code, status = 409) {
  return error => error.code === code && error.authenticated === true && error.status === status
}

test('核验与业务两级队列有界、可观察，超量连接得到明确暂缓且服务恢复', async t => {
  const h = await makeHarness(t, {
    verifyConcurrency: 1, verifyQueue: 2, verifyWaitMs: 1_000,
    workConcurrency: 3,
    laneConcurrency: { write: 1, reclaim: 1, read: 1 },
    laneQueue: { write: 8, reclaim: 8, read: 16 },
    laneWaitMs: { write: 1_000, reclaim: 1_000, read: 1_000 },
    memberConcurrency: 4,
    drillVerifyMs: 0, drillWorkMs: 20,
  }, { adminToken: 'drill-admin-token' })
  const river = h.client(h.endpoint, 'river-lib')

  // 管理观察需要令牌；无令牌拒绝。
  const noToken = await fetch(h.endpoint + '/admin/load')
  assert.equal(noToken.status, 401)
  const admin = await fetch(h.endpoint + '/admin/load', {
    headers: { authorization: 'Bearer drill-admin-token' },
  }).then(r => r.json())
  assert.equal(admin.config.verifyConcurrency, 1)
  assert.equal(admin.config.laneConcurrency.read, 1)
  assert.ok(admin.ledger.pressure)

  // 挂住核验槽：1 个在核验、2 个排队，其余立即收到有界暂缓。
  h.instance.drill.hold('verify')
  const six = Promise.all([...Array(6)].map((_, i) =>
    h.postRaw(h.endpoint, river.envelope('activity', { after: 0, limit: 5 }, 'va-burst-' + i))))
  await waitUntil(() => {
    const g = h.instance.load.snapshot().gauges
    return g.verifyActive === 1 && g.verifyWaiting === 2
  }, { label: '核验队列达到 1+2' })
  const extras = await Promise.all([10, 11].map(i =>
    h.postRaw(h.endpoint, river.envelope('activity', { after: 0, limit: 5 }, 'va-extra-' + i))))
  for (const reply of extras) {
    assert.equal(reply.status, 503)
    assert.equal(reply.body.error.code, 'CAPACITY_VERIFY_DEFERRED')
    assert.ok(reply.headers.get('retry-after'))
  }

  h.instance.drill.release('verify')
  const sixReplies = await six
  const admitted = sixReplies.filter(r => r.status === 200)
  const rejected = sixReplies.filter(r => r.status === 503)
  assert.equal(admitted.length, 3)
  assert.equal(rejected.length, 3)
  for (const reply of rejected) {
    assert.equal(reply.body.error.code, 'CAPACITY_VERIFY_DEFERRED')
  }

  await waitUntil(() => h.instance.load.snapshot().gauges.verifyActive === 0
    && h.instance.load.snapshot().gauges.verifyWaiting === 0)

  // 运行时调整范围（切换负荷设定）立即生效并泵动队列。
  const updated = await fetch(h.endpoint + '/admin/load', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer drill-admin-token' },
    body: JSON.stringify({ verifyConcurrency: 4 }),
  }).then(r => r.json())
  assert.equal(updated.snapshot.config.verifyConcurrency, 4)

  // 风暴过后正常签名请求照常办理。
  const after = await river.send('status', { copyId: 'copy-river' }, 'va-after')
  assert.equal(after.status, 200)
  const report = h.instance.ledger.report()
  assert.ok(report.pressure.verify_deferred >= 5)
  assert.ok(report.pressure.verify_admitted >= 3)
})

test('单馆查询风暴不占掉他馆归还与补领，同馆换密钥和地址只计一份身份份额', async t => {
  const now = Date.now()
  const bundle = demoBundle(now)
  const altKey = createKeyPair()
  const config = structuredClone(bundle.directory)
  config.revision = 2
  config.members.find(member => member.id === 'river-lib').keys.push({
    id: 'key-river-alt',
    publicKey: altKey.publicKey,
    notBefore: now - 60_000,
    expiresAt: now + 86_400_000,
    actions: [...config.members.find(member => member.id === 'river-lib').keys[0].actions],
  })
  const h = await makeHarness(t, {
    verifyConcurrency: 4, verifyQueue: 64, verifyWaitMs: 5_000,
    workConcurrency: 6,
    laneConcurrency: { write: 2, reclaim: 2, read: 1 },
    laneQueue: { write: 16, reclaim: 16, read: 32 },
    laneWaitMs: { write: 5_000, reclaim: 5_000, read: 5_000 },
    memberConcurrency: 1,
    drillVerifyMs: 0, drillWorkMs: 60,
  }, { bundle: { ...bundle, directory: config } })
  const second = await h.start() // 第二个获准监听地址，共用同一台账与目录
  const riverA = h.client(h.endpoint, 'river-lib')
  const riverB = h.client(second.endpoint, 'river-lib', altKey.pem, { keyId: 'key-river-alt' })
  const garden = h.client(h.endpoint, 'garden-lib')
  const lake = h.client(h.endpoint, 'lake-lib')
  const hill = h.client(h.endpoint, 'hill-lib')

  // 准备两笔在途调书：河→园（代收山馆），湖→山。
  await riverA.send('dispatch', {
    copyId: 'copy-river', transferId: 'loan-iso', expectedRevision: 0, borrower: 'garden-lib',
  }, 'iso-dispatch')
  await garden.send('receive', {
    copyId: 'copy-river', transferId: 'loan-iso', expectedRevision: 1,
  }, 'iso-receive')
  await lake.send('dispatch', {
    copyId: 'copy-lake', transferId: 'loan-lake', expectedRevision: 0, borrower: 'hill-lib',
  }, 'lake-dispatch')
  await hill.send('receive', {
    copyId: 'copy-lake', transferId: 'loan-lake', expectedRevision: 1,
  }, 'lake-receive')

  // 河馆活动查询风暴占满 read 车道（每笔演练 60ms，单车道串行）。
  const storm = Promise.all([...Array(8)].map((_, i) =>
    riverA.send('activity', { after: 0, limit: 10 }, 'iso-read-' + i)))
  await waitUntil(() => h.instance.load.snapshot().gauges.laneActive.read === 1,
    { label: 'read 车道开始繁忙' })

  const returnStarted = Date.now()
  const returned = await garden.send('return', {
    copyId: 'copy-river', transferId: 'loan-iso', expectedRevision: 2, condition: 'intact',
  }, 'iso-return')
  const returnElapsed = Date.now() - returnStarted
  assert.equal(returned.status, 201)
  assert.equal(returned.body.result.receipt.phase, 'returning')
  assert.ok(returnElapsed < 2_000, `他馆归还被查询风暴阻塞：${returnElapsed}ms`)

  const reclaimed = await hill.send('receipt', { messageId: 'lake-receive' }, 'hill-reclaim')
  assert.equal(reclaimed.status, 200)
  assert.equal(reclaimed.body.result.sequence, 4)

  const pages = await storm
  assert.equal(pages.length, 8)
  assert.ok(pages.every(reply => reply.status === 200))

  // 台账中他馆归还的业务等待很短，没有排在河馆查询之后。
  const admits = h.instance.ledger.recent(500).filter(row => row.kind === 'work_admit')
  const returnAdmit = admits.find(row => row.message_id === 'iso-return')
  assert.ok(returnAdmit, '台账应记录归还准入')
  assert.ok(returnAdmit.wait_ms < 500, `归还等待 ${returnAdmit.wait_ms}ms 过长`)

  // 同馆换密钥、换监听地址的并发探测：member 份额上限始终为 1。
  h.instance.load.update({ drillWorkMs: 120 })
  const observed = new Map()
  const sampler = setInterval(() => {
    const members = h.instance.load.snapshot().gauges.memberActive
    for (const [member, count] of Object.entries(members)) {
      observed.set(member, Math.max(observed.get(member) ?? 0, count))
    }
  }, 2)
  try {
    const probe = await Promise.all([
      riverA.send('status', { copyId: 'copy-river' }, 'member-a1'),
      riverB.send('status', { copyId: 'copy-river' }, 'member-b1'),
      riverA.send('status', { copyId: 'copy-river' }, 'member-a2'),
      riverB.send('status', { copyId: 'copy-river' }, 'member-b2'),
    ])
    assert.ok(probe.every(reply => reply.status === 200))
    assert.equal(observed.get('river-lib') ?? 0, 1, '同馆多密钥/多连接不得多占份额')
    const gardenView = await garden.send('status', { copyId: 'copy-river' }, 'member-g')
    assert.equal(gardenView.status, 200)
    assert.equal(observed.get('garden-lib') ?? 0, 1)
  } finally {
    clearInterval(sampler)
  }

  // 伪造/无效身份洪流：自报 sender 只进 raw_sender 观察列，不计入 member 份额。
  const spoofClient = h.client(h.endpoint, 'river-lib', createKeyPair().pem)
  const spoofed = await Promise.all([...Array(8)].map((_, i) =>
    h.postRaw(h.endpoint, spoofClient.envelope('status', { copyId: 'copy-river' }, 'spoof-' + i))))
  assert.ok(spoofed.every(r => [401, 503].includes(r.status)))
  assert.ok(spoofed.some(r => r.status === 401 && ['SIGNATURE_INVALID', 'KEY_UNAVAILABLE'].includes(r.body?.error?.code)))
  await waitUntil(() => h.instance.load.snapshot().gauges.verifyActive === 0)
  const failures = h.instance.ledger.recent(500).filter(row => row.kind === 'verify_failure')
  assert.ok(failures.length >= 8)
  assert.ok(failures.every(row => row.member === null), '身份未核实不得按馆站标识计入份额')
  assert.ok(failures.some(row => row.raw_sender === 'river-lib'))
  const healthy = await riverA.send('status', { copyId: 'copy-river' }, 'spoof-after')
  assert.equal(healthy.status, 200)
})

test('预约机会可跨地址凭原身份使用、可借出且唯一兑现，重启后结局可核对', async t => {
  const h = await makeHarness(t, { memberConcurrency: 4 })
  const second = await h.start()
  const river = h.client(h.endpoint, 'river-lib')
  const riverB = h.client(second.endpoint, 'river-lib')
  const garden = h.client(h.endpoint, 'garden-lib')
  const gardenB = h.client(second.endpoint, 'garden-lib')
  const hill = h.client(h.endpoint, 'hill-lib')

  // 河馆预约一次写车道机会，并从另一个监听地址查询。
  const reserved = await river.send('reserve', {
    reservationId: 'res-c-main', scope: { lane: 'write' }, ttlMs: 600_000,
  }, 'appt-main')
  assert.equal(reserved.status, 201)
  assert.equal(reserved.body.result.reservation.status, 'available')
  const queried = await riverB.send('reservation', { reservationId: 'res-c-main' }, 'appt-q-main')
  assert.equal(queried.body.result.reservation.holder, 'river-lib')

  // 同一空闲机会的两次借出竞争：只有一个馆得到承诺。
  await river.send('reserve', {
    reservationId: 'res-c-lend', scope: { lane: 'any' }, ttlMs: 600_000,
  }, 'appt-lend')
  const lendRace = await Promise.allSettled([
    river.send('lend', { reservationId: 'res-c-lend', to: 'garden-lib' }, 'lend-g'),
    river.send('lend', { reservationId: 'res-c-lend', to: 'hill-lib' }, 'lend-h'),
  ])
  const fulfilled = lendRace.filter(r => r.status === 'fulfilled')
  const rejected = lendRace.filter(r => r.status === 'rejected')
  assert.equal(fulfilled.length, 1)
  assert.equal(rejected.length, 1)
  const winner = fulfilled[0].value.body.result.reservation
  assert.equal(winner.lendCount, 1)
  assert.ok(['garden-lib', 'hill-lib'].includes(winner.holder))
  const loserError = rejected[0].reason
  assert.ok([403, 409].includes(loserError.status))
  const afterLend = await river.send('reservation', { reservationId: 'res-c-lend' }, 'appt-q-lend')
  assert.equal(afterLend.body.result.reservation.holder, winner.holder)

  // 准备调书，随后把主预约借给园馆，由园馆从第二个地址凭核验身份兑现。
  await river.send('dispatch', {
    copyId: 'copy-river', transferId: 'loan-c', expectedRevision: 0, borrower: 'garden-lib',
  }, 'c-dispatch')
  await river.send('lend', { reservationId: 'res-c-main', to: 'garden-lib' }, 'lend-main')
  const used = await gardenB.send('receive', {
    copyId: 'copy-river', transferId: 'loan-c', expectedRevision: 1,
    reservationId: 'res-c-main',
  }, 'c-receive')
  assert.equal(used.status, 201)
  assert.equal(used.body.result.receipt.sequence, 2)
  const ticket = (await garden.send('reservation', { reservationId: 'res-c-main' }, 'q-used-g')).body.result.reservation
  assert.equal(ticket.status, 'used')
  assert.equal(ticket.holder, 'garden-lib')
  assert.equal(ticket.usedMember, 'garden-lib')
  assert.equal(ticket.usedMessageId, 'c-receive')
  assert.equal(ticket.usedSequence, 2)
  assert.equal(ticket.usedKind, 'commit')
  const ownerView = await riverB.send('reservation', { reservationId: 'res-c-main' }, 'q-used-r')
  assert.equal(ownerView.body.result.reservation.status, 'used')
  await assert.rejects(
    hill.send('reservation', { reservationId: 'res-c-main' }, 'q-outsider'),
    error => error.status === 404 && error.code === 'RESERVATION_NOT_FOUND',
  )

  // 同号重放不产生第二笔事务、不二次扣减；另一笔办理误用已用承诺被拒。
  const replay = await garden.send('receive', {
    copyId: 'copy-river', transferId: 'loan-c', expectedRevision: 1,
    reservationId: 'res-c-main',
  }, 'c-receive')
  assert.equal(replay.status, 200)
  assert.equal(replay.body.result.repeated, true)
  assert.equal(replay.body.result.receipt.sequence, 2)
  await assert.rejects(
    garden.send('status', { copyId: 'copy-river', reservationId: 'res-c-main' }, 'c-reuse'),
    signedFault('RESERVATION_USED'),
  )

  // 范围不覆盖时事务回滚、机会仍可继续；显式动作范围同样生效。
  await river.send('reserve', {
    reservationId: 'res-c-read', scope: { lane: 'query' }, ttlMs: 600_000,
  }, 'appt-read')
  await assert.rejects(
    river.send('dispatch', {
      copyId: 'copy-river', transferId: 'loan-c', expectedRevision: 2, borrower: 'garden-lib',
      reservationId: 'res-c-read',
    }, 'c-scope-bad'),
    signedFault('RESERVATION_SCOPE'),
  )
  const stillAvailable = await river.send('reservation', { reservationId: 'res-c-read' }, 'q-read')
  assert.equal(stillAvailable.body.result.reservation.status, 'available')
  const queryUsed = await river.send('activity', { after: 0, limit: 5, reservationId: 'res-c-read' }, 'c-read-use')
  assert.equal(queryUsed.status, 200)
  assert.equal((await river.send('reservation', { reservationId: 'res-c-read' }, 'q-read2')).body.result.reservation.status, 'used')

  await river.send('reserve', {
    reservationId: 'res-c-act', scope: { lane: 'any', actions: ['status'] }, ttlMs: 600_000,
  }, 'appt-act')
  await assert.rejects(
    river.send('activity', { after: 0, limit: 5, reservationId: 'res-c-act' }, 'c-act-bad'),
    signedFault('RESERVATION_SCOPE'),
  )
  await river.send('status', { copyId: 'copy-river', reservationId: 'res-c-act' }, 'c-act-use')

  // 过期机会明确不可兑现。
  await river.send('reserve', {
    reservationId: 'res-c-exp', scope: { lane: 'any' }, ttlMs: 1_000,
  }, 'appt-exp')
  await sleep(1_150)
  const expiredView = await river.send('reservation', { reservationId: 'res-c-exp' }, 'q-exp')
  assert.equal(expiredView.body.result.reservation.status, 'expired')
  await assert.rejects(
    river.send('status', { copyId: 'copy-river', reservationId: 'res-c-exp' }, 'c-exp-use'),
    signedFault('RESERVATION_EXPIRED'),
  )

  // 重启后已发出的安排仍有可核对结局。
  const restarted = await h.restart()
  const restartedGarden = h.client(restarted.endpoint, 'garden-lib')
  const afterRestart = await restartedGarden.send('reservation', { reservationId: 'res-c-main' }, 'q-restart')
  assert.equal(afterRestart.body.result.reservation.status, 'used')
  assert.equal(afterRestart.body.result.reservation.usedSequence, 2)
  const check = restarted.instance.check()
  assert.equal(check.sequence, 2)
  assert.equal(check.reservations, 5)
  assert.equal(check.reservationsUsed, 3)

  const backup = join(h.directory, 'c-backup.sqlite')
  await backupDatabase(h.database, backup)
  const report = inspectDatabase(backup, { audience: h.bundle.directory.audience })
  assert.equal(report.reservations, 5)
  assert.equal(report.reservationsUsed, 3)
  const db = new DatabaseSync(h.database, { readOnly: true })
  try {
    const row = db.prepare('SELECT status, used_sequence, used_member FROM reservations WHERE id = ?')
      .get('res-c-main')
    assert.deepEqual({ ...row }, { status: 'used', used_sequence: 2, used_member: 'garden-lib' })
  } finally {
    db.close()
  }
})

test('回信丢失后补领遇忙保持结果未明，空闲后补领成功且台账只产生一笔事务', async t => {
  const h = await makeHarness(t, {
    verifyConcurrency: 4, verifyQueue: 32, verifyWaitMs: 3_000,
    workConcurrency: 2,
    laneConcurrency: { write: 1, reclaim: 1, read: 1 },
    laneQueue: { write: 8, reclaim: 8, read: 8 },
    laneWaitMs: { write: 800, reclaim: 150, read: 800 },
    memberConcurrency: 4,
    drillWorkMs: 0,
  })
  const river = h.client(h.endpoint, 'river-lib')
  const queueRoot = join(h.directory, 'outbox')
  const queue = new Outbox(queueRoot, river)
  const intentBody = {
    copyId: 'copy-river', transferId: 'loan-lost', expectedRevision: 0, borrower: 'garden-lib',
  }
  await queue.stage('dispatch', intentBody, 'lost-reply-1')

  // 服务已办结（事务提交）但回信在回程被演练丢弃。
  h.instance.drill.dropReplyOnce('lost-reply-1')
  await assert.rejects(queue.deliver('lost-reply-1'), error => error.name === 'RelayReplyError')
  assert.equal(h.instance.check().sequence, 1)
  assert.equal((await queue.list())[0].state, 'pending')
  assert.ok(h.instance.ledger.pressure().reply_lost >= 1)

  // 用屏障占住补领车道，使下一次补领在有界等待后收到已签名暂缓。
  h.instance.drill.hold('reclaim')
  const holder = river.send('receipt', { messageId: 'busy-holder' }, 'busy-holder-envelope')
  await waitUntil(() => h.instance.load.snapshot().gauges.laneActive.reclaim === 1,
    { label: '补领车道被占' })
  await assert.rejects(queue.recover('lost-reply-1'), deferredError('CAPACITY_WORK_DEFERRED'))
  assert.equal((await queue.list())[0].state, 'pending')
  const pressureWhileBusy = h.instance.ledger.pressure()
  assert.ok(pressureWhileBusy.work_deferred >= 1)

  // 其他车道（普通活动查询）在忙时仍可进展。
  const readWhileBusy = await river.send('activity', { after: 0, limit: 5 }, 'busy-read')
  assert.equal(readWhileBusy.status, 200)

  h.instance.drill.release('reclaim')
  await assert.rejects(holder, error => error.status === 404 && error.code === 'RECEIPT_UNAVAILABLE')

  // 空闲后补领成功，馆站记录从“结果未明”变为已确认，回执与台账事件一致。
  const recovered = await queue.recover('lost-reply-1')
  assert.equal(recovered.receipt.sequence, 1)
  assert.equal(recovered.receipt.action, 'dispatch')
  assert.equal((await queue.list())[0].state, 'confirmed')
  const direct = await river.send('receipt', { messageId: 'lost-reply-1' }, 'direct-rec')
  assert.deepEqual(direct.body.result, recovered.receipt)
  assert.equal(h.instance.check().sequence, 1)

  // 重启后用全新待发目录按同一通信编号补领，仍取回同一笔回执，不新增容量扣减。
  const restarted = await h.restart()
  const restartedRiver = h.client(restarted.endpoint, 'river-lib')
  const freshQueue = new Outbox(join(h.directory, 'outbox-fresh'), restartedRiver)
  await freshQueue.stage('dispatch', intentBody, 'lost-reply-1')
  const afterRestart = await freshQueue.recover('lost-reply-1')
  assert.equal(afterRestart.receipt.sequence, 1)
  assert.equal(restarted.instance.check().sequence, 1)
})

test('切换到空闲负荷设定时，先前排队的普通查询获得进展', async t => {
  const h = await makeHarness(t, {
    verifyConcurrency: 4, verifyQueue: 64, verifyWaitMs: 5_000,
    workConcurrency: 2,
    laneConcurrency: { write: 1, reclaim: 1, read: 1 },
    laneQueue: { write: 16, reclaim: 16, read: 32 },
    laneWaitMs: { write: 8_000, reclaim: 8_000, read: 8_000 },
    memberConcurrency: 8,
    drillWorkMs: 0,
  })
  const river = h.client(h.endpoint, 'river-lib')
  const garden = h.client(h.endpoint, 'garden-lib')

  h.instance.drill.hold('read')
  const holder = river.send('activity', { after: 0, limit: 5 }, 'idle-holder')
  await waitUntil(() => h.instance.load.snapshot().gauges.laneActive.read === 1)
  const queued = [
    river.send('activity', { after: 0, limit: 5 }, 'idle-q-1'),
    river.send('activity', { after: 0, limit: 5 }, 'idle-q-2'),
    river.send('activity', { after: 0, limit: 5 }, 'idle-q-3'),
    garden.send('activity', { after: 0, limit: 5 }, 'idle-q-4'),
    garden.send('activity', { after: 0, limit: 5 }, 'idle-q-5'),
  ]
  await waitUntil(() => h.instance.load.snapshot().gauges.laneWaiting.read === 5,
    { label: '5 个普通查询排队' })
  await sleep(120)
  assert.equal(h.instance.load.snapshot().gauges.laneActive.read, 1)
  assert.equal(h.instance.load.snapshot().gauges.laneWaiting.read, 5)

  // 切换空闲时段：提高总槽与 read 车道上限，调度立即泵动等待队列。
  h.instance.load.update({
    workConcurrency: 8,
    laneConcurrency: { read: 8 },
    memberConcurrency: 8,
  })
  const snap = h.instance.load.snapshot().gauges
  assert.equal(snap.laneWaiting.read, 0)
  assert.equal(snap.laneActive.read, 6)

  h.instance.drill.release('read')
  const results = await Promise.all([holder, ...queued])
  assert.equal(results.length, 6)
  assert.ok(results.every(reply => reply.status === 200))
  await waitUntil(() => h.instance.load.snapshot().gauges.laneActive.read === 0)

  const profile = h.instance.load.applyProfile('idle')
  assert.equal(profile.config.workConcurrency, 32)
  assert.equal(profile.config.laneConcurrency.read, 16)
})

test('馆站预约工具与值班台账 CLI 可通过本地正常签名请求完成演练', async t => {
  const h = await makeHarness(t, { memberConcurrency: 4 })
  const settingsPath = join(h.directory, 'river-settings.json')
  const keyPath = join(h.directory, 'river.pem')
  await writeFile(settingsPath, JSON.stringify(demoSettings(h.bundle, 'river-lib', h.endpoint)))
  await writeFile(keyPath, h.bundle.stations['river-lib'].pem, { mode: 0o600 })
  // 必须用异步子进程：同步 execFileSync 会冻结本进程事件循环，导致同进程服务无法应答。
  const appoint = async args => {
    const { stdout } = await runCli(process.execPath,
      [join(process.cwd(), 'station', 'appoint.js'), ...args], { encoding: 'utf8', timeout: 20_000 })
    return JSON.parse(stdout)
  }
  const created = await appoint([
    'reserve', '--settings', settingsPath, '--key', keyPath,
    '--store', join(h.directory, 'appointments'),
    '--scope', 'write', '--id', 'res-cli-1', '--ttl-ms', '600000',
  ])
  assert.equal(created.reservationId, 'res-cli-1')
  assert.equal(created.status, 'available')
  const listed = await appoint([
    'list', '--settings', settingsPath, '--key', keyPath,
    '--store', join(h.directory, 'appointments'),
  ])
  assert.equal(listed[0].reservationId, 'res-cli-1')
  const statused = await appoint([
    'status', '--settings', settingsPath, '--key', keyPath,
    '--store', join(h.directory, 'appointments'), '--id', 'res-cli-1',
  ])
  assert.equal(statused.status, 'available')
  const lent = await appoint([
    'lend', '--settings', settingsPath, '--key', keyPath,
    '--store', join(h.directory, 'appointments'), '--id', 'res-cli-1', '--to', 'garden-lib',
  ])
  assert.equal(lent.holder, 'garden-lib')

  const loadCli = async args => {
    const { stdout } = await runCli(process.execPath,
      [join(process.cwd(), 'tools', 'load.js'), ...args], { encoding: 'utf8', timeout: 20_000 })
    return JSON.parse(stdout)
  }
  const stats = await loadCli(['stats', '--database', h.database])
  assert.equal(stats['压力分辨']['发出预约'], 1)
  assert.equal(stats['压力分辨']['借出预约'], 1)
  const reservations = await loadCli(['reservations', '--database', h.database])
  assert.ok(reservations.some(row => row.id === 'res-cli-1' && row.holder === 'garden-lib'))
  const live = await loadCli(['live', '--endpoint', h.endpoint])
  assert.equal(live.config.profile, 'balanced')
  const switched = await loadCli(['profile', '--endpoint', h.endpoint, '--name', 'peak'])
  assert.equal(switched.snapshot.config.profile, 'peak')
})
