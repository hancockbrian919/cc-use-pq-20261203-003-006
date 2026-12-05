import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { SCOPE_LANES, identifier, integer } from '../federation/contract.js'
import { decodeJson } from '../federation/json.js'
import { RelayReplyError, StationClient } from './client.js'
import { AppointmentStore } from './appointments.js'

function newId(prefix) {
  return prefix + randomUUID()
}

async function readInputs(values) {
  if (!values.settings || !values.key) {
    throw new Error('请指定 --settings 和 --key')
  }
  const [settings, key, ca] = await Promise.all([
    readFile(values.settings).then(decodeJson),
    readFile(values.key),
    values.ca && readFile(values.ca),
  ])
  if (values.endpoint) {
    settings.endpoint = values.endpoint
  }
  return { settings, key, ca }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      settings: { type: 'string' },
      key: { type: 'string' },
      ca: { type: 'string' },
      store: { type: 'string', default: 'state/appointments' },
      endpoint: { type: 'string' },
      scope: { type: 'string' },
      actions: { type: 'string' },
      'ttl-ms': { type: 'string' },
      id: { type: 'string' },
      to: { type: 'string' },
    },
  })
  const [command] = positionals
  const { settings, key, ca } = await readInputs(values)
  const client = new StationClient(settings, key, { ca })
  const store = new AppointmentStore(values.store, settings)
  let output

  switch (command) {
    case 'reserve': {
      if (!values.scope || !SCOPE_LANES.includes(values.scope)) {
        throw new Error('reserve 需要 --scope，取值为 write、reclaim、query 或 any')
      }
      const reservationId = values.id ?? newId('res-')
      identifier(reservationId, '--id')
      const scope = { lane: values.scope }
      if (values.actions) {
        scope.actions = values.actions.split(',').map(action => action.trim()).filter(Boolean)
      }
      const body = { reservationId, scope }
      if (values['ttl-ms'] !== undefined) {
        const ttlMs = Number(values['ttl-ms'])
        integer(ttlMs, '--ttl-ms', 1_000, 86_400_000)
        body.ttlMs = ttlMs
      }
      const messageId = newId('appt-')
      const reply = await client.send('reserve', body, messageId)
      const reservation = reply.body.result.reservation
      await store.save({ savedAt: Date.now(), command, messageId, reservation, acknowledgment: reply.body })
      output = reservation
      break
    }
    case 'status': {
      if (!values.id) {
        throw new Error('status 需要 --id 预约编号')
      }
      identifier(values.id, '--id')
      const reply = await client.send('reservation', { reservationId: values.id }, newId('apptq-'))
      const reservation = reply.body.result.reservation
      try {
        const local = await store.load(values.id)
        await store.save({ ...local, reservation, acknowledgment: reply.body, checkedAt: Date.now() })
      } catch {
        await store.save({ savedAt: Date.now(), command: 'status', reservation, acknowledgment: reply.body })
      }
      output = reservation
      break
    }
    case 'lend': {
      if (!values.id || !values.to) {
        throw new Error('lend 需要 --id 预约编号和 --to 借入馆站')
      }
      identifier(values.id, '--id')
      identifier(values.to, '--to')
      const reply = await client.send('lend', { reservationId: values.id, to: values.to }, newId('lend-'))
      const reservation = reply.body.result.reservation
      try {
        const local = await store.load(values.id)
        await store.save({ ...local, reservation, acknowledgment: reply.body, lentAt: Date.now() })
      } catch {
        await store.save({ savedAt: Date.now(), command: 'lend', reservation, acknowledgment: reply.body })
      }
      output = reservation
      break
    }
    case 'list':
      output = await store.list()
      break
    default:
      throw new Error('可用操作为 reserve、status、lend 或 list')
  }
  console.log(JSON.stringify(output, null, 2))
}

main().catch(error => {
  if (error instanceof RelayReplyError) {
    console.error(JSON.stringify({
      代码: error.code,
      HTTP: error.status,
      状态: error.deferred ? '服务暂缓，预约安排仍可稍后查询' : error.authenticated ? '对端已确认拒绝' : '办理结果待确认',
    }))
    process.exitCode = error.authenticated && !error.deferred ? 2 : 3
  } else {
    console.error(error.message)
    process.exitCode = 1
  }
})
