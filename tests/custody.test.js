import assert from 'node:assert/strict'
import { test } from 'node:test'
import { copy, dispatch, fault, setup } from './support.js'

test('馆站签收和代收职责改变复本版本，并在原馆重启后继续入库', async t => {
  const rig = await setup(t)
  const live = await rig.start()
  const owner = live.station('river-lib')
  const borrower = live.station('garden-lib')
  const hub = live.station('hill-lib')
  const outsider = live.station('lake-lib')
  await assert.rejects(outsider.send('status', { copyId: copy.copyId }), fault(404, 'COPY_UNAVAILABLE'))
  await assert.rejects(borrower.send('receive', { ...copy, expectedRevision: 0 }),
    fault(404, 'COPY_UNAVAILABLE'))
  const started = await owner.send('dispatch', dispatch, 'initial-dispatch')
  assert.equal(started.status, 201)
  assert.equal(started.body.result.receipt.phase, 'dispatched')
  assert.equal(started.body.result.receipt.revision, 1)
  assert.equal(started.body.result.receipt.sequence, 1)
  await assert.rejects(hub.send('return', { ...copy, expectedRevision: 1 }), fault(404, 'COPY_UNAVAILABLE'))
  const signedIn = await borrower.send('receive', { ...copy, expectedRevision: 1 }, 'signed-receive')
  assert.equal(signedIn.body.result.receipt.phase, 'loaned')
  assert.equal(signedIn.body.result.receipt.revision, 2)
  const hubView = (await hub.send('status', { copyId: copy.copyId })).body.result
  assert.deepEqual(hubView.transfer, { id: copy.transferId })
  assert.equal(hubView.role, 'eligible-return-hub')
  assert.equal(Object.hasOwn(hubView, 'currentHolder'), false)
  assert.equal(Object.hasOwn(hubView, 'label'), false)
  await assert.rejects(owner.send('shelve', { ...copy, expectedRevision: 2 }), fault(409, 'PHASE_CONFLICT'))
  const returned = await hub.send('return', {
    ...copy,
    expectedRevision: 2,
    condition: 'review',
  }, 'receive-return')
  assert.equal(returned.body.result.receipt.phase, 'returning')
  await assert.rejects(hub.send('shelve', { ...copy, expectedRevision: 3 }), fault(404, 'COPY_UNAVAILABLE'))
  const before = live.instance.check()
  await live.stop()
  const recovered = await rig.start()
  assert.deepEqual(recovered.instance.check(), before)
  const nextOwner = recovered.station('river-lib')
  const atCounter = (await nextOwner.send('status', { copyId: copy.copyId })).body.result
  assert.equal(atCounter.currentHolder, 'hill-lib')
  assert.equal(atCounter.transfer.condition, 'review')
  assert.deepEqual(atCounter.allowedHubs, ['hill-lib'])
  const message = await nextOwner.send('shelve', { ...copy, expectedRevision: 3 }, 'shelve-one')
  assert.equal(message.body.result.receipt.phase, 'needs-review')
  assert.equal(message.body.result.receipt.condition, 'review')
  await assert.rejects(nextOwner.send('dispatch', { ...dispatch, expectedRevision: 4 }),
    fault(409, 'PHASE_CONFLICT'))
  const hubAfter = (await recovered.station('hill-lib').send('status', { copyId: copy.copyId })).body.result
  assert.deepEqual(hubAfter, { copyId: copy.copyId, activeAccess: false })
  const history = (await recovered.station('hill-lib').send('activity', { after: 0, limit: 10 })).body.result
  assert.deepEqual(history.events.map(event => event.action), ['return', 'shelve'])
  assert.deepEqual(history.events.map(event => event.sender), ['self', 'participant'])
  assert.equal(recovered.instance.check().sequence, 4)
})

test('回执重签、跨馆通信编号隔离与回执查询服务约束一致', async t => {
  const rig = await setup(t)
  const live = await rig.start()
  const owner = live.station('river-lib')
  const borrower = live.station('garden-lib')
  const original = await owner.send('dispatch', dispatch, 'same-number')
  rig.time.now += 200
  const copyAgain = await owner.send('dispatch', {
    borrower: dispatch.borrower,
    ...copy,
    expectedRevision: 0,
  }, 'same-number')
  assert.equal(copyAgain.status, 200)
  assert.equal(copyAgain.body.result.repeated, true)
  assert.deepEqual(copyAgain.body.result.receipt, original.body.result.receipt)
  assert.notEqual(copyAgain.body.requestDigest, original.body.requestDigest)
  await assert.rejects(borrower.send('receipt', { messageId: 'same-number' }),
    fault(404, 'RECEIPT_UNAVAILABLE'))
  await assert.rejects(owner.send('dispatch', { ...dispatch, transferId: 'another-loan' }, 'same-number'),
    fault(409, 'MESSAGE_ID_CONFLICT'))
  const accepted = await borrower.send('receive', { ...copy, expectedRevision: 1 }, 'same-number')
  assert.equal(accepted.status, 201)
  const ownerFound = await owner.send('receipt', { messageId: 'same-number' }, 'lookup-own')
  const borrowerFound = await borrower.send('receipt', { messageId: 'same-number' }, 'lookup-own')
  assert.deepEqual(ownerFound.body.result, original.body.result.receipt)
  assert.deepEqual(borrowerFound.body.result, accepted.body.result.receipt)
  assert.notEqual(ownerFound.body.result.eventDigest, borrowerFound.body.result.eventDigest)
  rig.time.now += 200_000
  assert.equal((await live.post(owner.envelope('status', { copyId: copy.copyId }))).status, 200)
  const pending = owner.envelope('status', { copyId: copy.copyId })
  rig.time.now += 200_000
  const expired = await live.post(pending)
  assert.equal(expired.status, 401)
  assert.equal(expired.body.error.code, 'MESSAGE_TIME')
  assert.equal(live.instance.check().sequence, 2)
})

test('竞争归还中只有一个馆站能接管，干净归还后新调书不泄漏给旧参与方', async t => {
  const rig = await setup(t)
  const live = await rig.start()
  const peer = await rig.start()
  const owner = live.station('river-lib')
  const borrower = live.station('garden-lib')
  const hub = peer.station('hill-lib')
  await owner.send('dispatch', dispatch, 'send-copy')
  await borrower.send('receive', { ...copy, expectedRevision: 1 }, 'confirm-copy')
  const attempts = await Promise.allSettled([
    borrower.send('return', { ...copy, expectedRevision: 2 }, 'return-first'),
    hub.send('return', { ...copy, expectedRevision: 2 }, 'return-second'),
  ])
  assert.equal(attempts.filter(row => row.status === 'fulfilled').length, 1)
  const loser = attempts.find(row => row.status === 'rejected').reason
  assert.ok([404, 409].includes(loser.status))
  const phase = (await owner.send('status', { copyId: copy.copyId })).body.result
  const winner = attempts[0].status === 'fulfilled' ? 'garden-lib' : 'hill-lib'
  assert.equal(phase.currentHolder, winner)
  assert.equal(phase.transfer.returnHub, winner)
  assert.equal(phase.revision, 3)
  const shelved = await owner.send('shelve', { ...copy, expectedRevision: 3 }, 'finish-one')
  assert.equal(shelved.body.result.receipt.phase, 'available')
  await assert.rejects(owner.send('dispatch', { ...dispatch, expectedRevision: 4 }, 'reuse-transfer'),
    fault(409, 'TRANSFER_ID_CONFLICT'))
  const newDispatch = await owner.send('dispatch', {
    ...dispatch,
    transferId: 'loan-two',
    expectedRevision: 4,
  }, 'send-again')
  assert.equal(newDispatch.body.result.receipt.sequence, 5)
  const hubStatus = hub.send('status', { copyId: copy.copyId })
  if (winner === 'hill-lib') {
    assert.equal((await hubStatus).body.result.activeAccess, false)
  } else {
    await assert.rejects(hubStatus, fault(404, 'COPY_UNAVAILABLE'))
  }
  const page = (await owner.send('activity', { after: 0, limit: 2, copyId: copy.copyId })).body.result
  assert.equal(page.nextAfter, 2)
  assert.equal(page.hasMore, true)
  const tail = (await owner.send('activity', { after: page.nextAfter, limit: 10 })).body.result
  assert.deepEqual(tail.events.map(event => event.sequence), [3, 4, 5])
  assert.equal(tail.hasMore, false)
})

test('目录换版阻止旧实例，原调书保留代收范围并使用当前馆站权限', async t => {
  const rig = await setup(t)
  const old = await rig.start()
  await old.station('river-lib').send('dispatch', dispatch, 'under-one')
  await old.station('garden-lib').send('receive', { ...copy, expectedRevision: 1 }, 'signed-one')
  const update = structuredClone(rig.bundle.directory)
  update.revision = 2
  update.channels[0].returnHubs = []
  update.members.find(member => member.id === 'hill-lib').mode = 'return-only'
  const current = await rig.start({ config: update })
  await assert.rejects(old.station('river-lib').send('status', { copyId: copy.copyId }),
    fault(503, 'DIRECTORY_CHANGED'))
  const oldOriginal = current.station('river-lib')
  const ownerState = (await oldOriginal.send('status', { copyId: copy.copyId })).body.result
  assert.equal(ownerState.transfer.dispatchPolicy, 1)
  assert.deepEqual(ownerState.allowedHubs, ['hill-lib'])
  const returnOld = await current.station('hill-lib').send('return', {
    ...copy,
    expectedRevision: 2,
  }, 'return-one')
  assert.equal(returnOld.body.result.receipt.policyRevision, 2)
  await oldOriginal.send('shelve', { ...copy, expectedRevision: 3 }, 'shelve-two')
  const next = { ...copy, transferId: 'loan-new' }
  await oldOriginal.send('dispatch', { ...next, expectedRevision: 4, borrower: 'garden-lib' }, 'new-policy')
  await current.station('garden-lib').send('receive', { ...next, expectedRevision: 5 }, 'new-receive')
  await assert.rejects(current.station('hill-lib').send('return', { ...next, expectedRevision: 6 }),
    fault(404, 'COPY_UNAVAILABLE'))
  const history = (await current.station('hill-lib').send('activity', { after: 0, limit: 10 })).body.result
  assert.deepEqual(history.events.map(event => event.transferId), ['loan-one', 'loan-one'])
  await assert.rejects(rig.start(), /目录回退/)
  update.inventory[0].label = '不同的标签'
  await assert.rejects(rig.start({ config: update }), /同版内容变更/)
  assert.equal(current.instance.check().sequence, 6)
})

test('隔离后的书况核验按原调书关联，放行和停借分别影响下一次发运', async t => {
  const rig = await setup(t)
  const live = await rig.start()
  const owner = live.station('river-lib')
  const borrower = live.station('garden-lib')
  const other = live.station('hill-lib')
  const second = { copyId: 'copy-river-two', transferId: 'loan-second-copy' }

  async function quarantine(ref, suffix) {
    await owner.send('dispatch', { ...ref, expectedRevision: 0, borrower: 'garden-lib' }, 'open-' + suffix)
    await borrower.send('receive', { ...ref, expectedRevision: 1 }, 'get-' + suffix)
    await other.send('return', { ...ref, expectedRevision: 2, condition: 'review' }, 'give-' + suffix)
    await owner.send('shelve', { ...ref, expectedRevision: 3 }, 'close-' + suffix)
  }

  await quarantine(copy, 'one')
  await quarantine(second, 'two')
  const report = { ...copy, expectedRevision: 4, inspectionId: 'care-one', finding: 'repaired' }
  await assert.rejects(other.send('inspect', report), fault(404, 'COPY_UNAVAILABLE'))
  await assert.rejects(owner.send('inspect', { ...report, ...second, copyId: copy.copyId }),
    fault(409, 'INSPECTION_TRANSFER'))
  const quarantined = (await owner.send('status', { copyId: copy.copyId })).body.result
  assert.equal(quarantined.review.transferId, copy.transferId)
  assert.equal(quarantined.review.finding, null)
  const cleared = await owner.send('inspect', report, 'repair-one')
  assert.equal(cleared.body.result.receipt.decision, 'release')
  assert.equal(cleared.body.result.receipt.inspectionId, 'care-one')
  assert.equal(cleared.body.result.receipt.revision, 5)
  const replayed = await owner.send('inspect', report, 'repair-one')
  assert.equal(replayed.body.result.repeated, true)
  assert.deepEqual(replayed.body.result.receipt, cleared.body.result.receipt)
  await assert.rejects(owner.send('inspect', { ...report, ...second }), fault(409, 'INSPECTION_ID_CONFLICT'))
  const withdrawn = await owner.send('inspect', {
    ...report,
    ...second,
    inspectionId: 'care-two',
    finding: 'unsafe',
  }, 'withdraw-two')
  assert.equal(withdrawn.body.result.receipt.phase, 'withdrawn')
  await assert.rejects(owner.send('dispatch', {
    ...second,
    expectedRevision: 5,
    borrower: 'garden-lib',
    transferId: 'not-allowed',
  }), fault(409, 'PHASE_CONFLICT'))
  const accepted = await owner.send('dispatch', { ...dispatch, expectedRevision: 5, transferId: 'loan-after' })
  assert.equal(accepted.body.result.receipt.phase, 'dispatched')
  const ownerView = (await owner.send('status', { copyId: second.copyId })).body.result
  assert.equal(ownerView.review.inspectionId, 'care-two')
  assert.equal(ownerView.review.finding, 'unsafe')
  const outsideView = (await other.send('status', { copyId: second.copyId })).body.result
  assert.equal(outsideView.activeAccess, false)
  const ownerHistory = (await owner.send('activity', { after: 0, limit: 20 })).body.result
  assert.deepEqual(ownerHistory.events.filter(event => event.action === 'inspect').map(event => event.decision),
    ['release', 'withdraw'])
  const before = live.instance.check()
  assert.equal(before.inspections, 2)
  await live.stop()
  const after = await rig.start()
  assert.deepEqual(after.instance.check(), before)
})
