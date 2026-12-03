import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRelay } from '../http/server.js'
import { backupDatabase, inspectDatabase } from '../register/maintenance.js'
import { StationClient } from '../station/client.js'
import { Outbox } from '../station/outbox.js'
import { demoBundle, demoSettings } from './provision.js'

const temporary = await mkdtemp(join(tmpdir(), 'library-service-'))
const database = join(temporary, 'relay.sqlite')
const bundle = demoBundle()
const options = {
  config: bundle.directory,
  relayPrivateKey: bundle.relay.pem,
  relayKeyId: bundle.relayKeyId,
  database,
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
} finally {
  if (service) {
    await service.close()
  }
  await rm(temporary, { recursive: true, force: true })
}
