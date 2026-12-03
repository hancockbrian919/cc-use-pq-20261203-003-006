import assert from 'node:assert/strict'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { backupDatabase, inspectDatabase } from '../register/maintenance.js'
import { Outbox } from '../station/outbox.js'
import { copy, dispatch, fault, setup } from './support.js'

test('事务中断时复本、权限记录及回执均不提交，同一编号可安全重试', async t => {
  const rig = await setup(t)
  const live = await rig.start()
  const owner = live.station('river-lib')
  const external = new DatabaseSync(rig.database)
  t.after(() => external.close())
  external.exec(`
    CREATE TRIGGER simulate_full_before_update
    BEFORE UPDATE OF state ON copies
    BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END;
  `)
  const failed = await live.post(owner.envelope('dispatch', dispatch, 'retry-write'))
  assert.equal(failed.status, 503)
  assert.equal(failed.body.error.code, 'SERVICE_UNAVAILABLE')
  const state = (await owner.send('status', { copyId: copy.copyId })).body.result
  assert.equal(state.phase, 'available')
  assert.equal(state.revision, 0)
  assert.equal(external.prepare('SELECT count(*) AS n FROM events').get().n, 0)
  assert.equal(external.prepare('SELECT count(*) AS n FROM transfers').get().n, 0)
  assert.equal(external.prepare('SELECT count(*) AS n FROM event_access').get().n, 0)
  await assert.rejects(owner.send('receipt', { messageId: 'retry-write' }), fault(404, 'RECEIPT_UNAVAILABLE'))
  external.exec('DROP TRIGGER simulate_full_before_update')
  const recovered = await owner.send('dispatch', dispatch, 'retry-write')
  assert.equal(recovered.body.result.receipt.sequence, 1)
  assert.equal(recovered.body.result.repeated, false)
  assert.equal(live.instance.check().transfers, 1)
})

test('发送方进程恢复后补领原信封回执，并识别相同编号的另一份办理意图', async t => {
  const rig = await setup(t)
  const live = await rig.start()
  const owner = live.station('river-lib')
  const root = join(rig.temporary, 'queue')
  const first = new Outbox(root, owner)
  await first.stage('dispatch', dispatch, 'queue-one')
  assert.deepEqual(await first.list(), [{
    messageId: 'queue-one',
    action: 'dispatch',
    copyId: 'copy-river',
    state: 'pending',
  }])
  await assert.rejects(first.stage('dispatch', { ...dispatch, transferId: 'other-id' }, 'queue-one'),
    error => error.code === 'OUTBOX_ID_CONFLICT')
  await assert.rejects(first.recover('queue-one'), fault(404, 'RECEIPT_UNAVAILABLE'))
  const remote = await owner.send('dispatch', dispatch, 'queue-one')
  const resumed = new Outbox(root, owner)
  const recovered = await resumed.recover('queue-one')
  assert.deepEqual(recovered.receipt, remote.body.result.receipt)
  assert.deepEqual(await resumed.deliver('queue-one'), recovered)
  assert.equal((await resumed.list())[0].state, 'confirmed')

  const altered = new Outbox(join(rig.temporary, 'other-queue'), owner)
  await altered.stage('dispatch', { ...dispatch, borrower: 'lake-lib' }, 'queue-one')
  await assert.rejects(altered.recover('queue-one'), /回执与待发记录/)
  assert.equal((await altered.list())[0].state, 'pending')
  assert.equal(live.instance.check().sequence, 1)
})

test('并行发送同一待发记录只产生一项远端事务和一个本地完成凭据', async t => {
  const rig = await setup(t)
  const live = await rig.start()
  const owner = live.station('river-lib')
  const root = join(rig.temporary, 'queue')
  const first = new Outbox(root, owner)
  const second = new Outbox(root, owner)
  const [one, two] = await Promise.all([
    first.stage('dispatch', dispatch, 'queue-race'),
    second.stage('dispatch', dispatch, 'queue-race'),
  ])
  assert.equal(one.digest, two.digest)
  const results = await Promise.all([first.deliver('queue-race'), second.deliver('queue-race')])
  assert.deepEqual(results[0], results[1])
  assert.equal(results[0].receipt.sequence, 1)
  assert.equal(live.instance.check().sequence, 1)
  assert.equal((await first.list())[0].state, 'confirmed')
  const hub = new Outbox(root, live.station('hill-lib'))
  assert.deepEqual(await hub.list(), [])
})

test('在线备份生效后能独立核对末端摘要，并拒绝覆盖或错配备份', async t => {
  const rig = await setup(t)
  const live = await rig.start()
  const owner = live.station('river-lib')
  await owner.send('dispatch', dispatch, 'before-backup')
  const path = join(rig.temporary, 'backup.sqlite')
  const snapshot = await backupDatabase(rig.database, path)
  assert.equal(snapshot.sequence, 1)
  assert.equal((await stat(path)).mode & 0o777, 0o600)
  const compare = inspectDatabase(path, { audience: 'demo-federation', head: snapshot.head })
  assert.deepEqual(compare, snapshot)
  await assert.rejects(backupDatabase(rig.database, path), { code: 'EEXIST' })
  await live.station('garden-lib').send('receive', { ...copy, expectedRevision: 1 }, 'after-backup')
  const fresh = live.instance.check()
  assert.equal(fresh.sequence, 2)
  assert.notEqual(fresh.head, snapshot.head)
  assert.throws(() => inspectDatabase(path, { head: fresh.head }), /独立记录/)
  assert.throws(() => inspectDatabase(path, { audience: 'other-federation' }), /接收范围/)
  const restored = await rig.start({ db: path })
  const state = (await restored.station('river-lib').send('status', { copyId: copy.copyId })).body.result
  assert.equal(state.phase, 'dispatched')
  const sameReceipt = await restored.station('river-lib').send('receipt', { messageId: 'before-backup' })
  assert.equal(sameReceipt.body.result.sequence, 1)
  assert.equal(restored.instance.check().head, snapshot.head)
})

test('台账检查能够辨别访问索引、复本视图与历史事件的失配', async t => {
  const rig = await setup(t)
  const live = await rig.start()
  await live.station('river-lib').send('dispatch', dispatch, 'proof-before')
  const backup = join(rig.temporary, 'for-inspection.sqlite')
  await backupDatabase(rig.database, backup)
  const data = new DatabaseSync(backup)
  try {
    data.prepare('INSERT INTO event_access VALUES (?, ?)').run('lake-lib', 1)
    assert.throws(() => inspectDatabase(backup), /事件访问范围不一致/)
    data.prepare('DELETE FROM event_access WHERE member = ?').run('lake-lib')
    const previous = data.prepare('SELECT state FROM copies WHERE id = ?').get(copy.copyId).state
    const changed = JSON.parse(previous)
    changed.currentHolder = 'lake-lib'
    data.prepare('UPDATE copies SET state = ? WHERE id = ?').run(JSON.stringify(changed), copy.copyId)
    assert.throws(() => inspectDatabase(backup), /复本材料化状态与事件不一致/)
    data.prepare('UPDATE copies SET state = ? WHERE id = ?').run(previous, copy.copyId)
    data.prepare('UPDATE events SET previous_hash = ? WHERE sequence = ?').run('0'.repeat(64), 1)
    assert.throws(() => inspectDatabase(backup), /前序摘要不一致/)
  } finally {
    data.close()
  }
  assert.equal(live.instance.check().sequence, 1)
})
