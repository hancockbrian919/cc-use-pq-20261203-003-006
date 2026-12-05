import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRelay } from '../http/server.js'
import { StationClient } from '../station/client.js'
import { demoBundle, demoSettings } from '../tools/provision.js'

export const copy = { copyId: 'copy-river', transferId: 'loan-one' }
export const dispatch = { ...copy, expectedRevision: 0, borrower: 'garden-lib' }

export async function setup(t) {
  const temporary = await mkdtemp(join(tmpdir(), 'library-tests-'))
  const database = join(temporary, 'relay.sqlite')
  const time = { now: Date.UTC(2026, 11, 3) }
  const bundle = demoBundle(time.now)
  const active = new Set()
  t.after(async () => {
    await Promise.all([...active].map(relay => relay.close()))
    await rm(temporary, { recursive: true, force: true })
  })
  async function start({
    config = bundle.directory, db = database, relay = bundle.relay, relayKeyId = bundle.relayKeyId,
    load = undefined, clock = () => time.now, adminToken = null,
  } = {}) {
    const instance = createRelay({
      database: db,
      config,
      relayPrivateKey: relay.pem,
      relayKeyId,
      clock,
      load,
      adminToken,
      log: () => {},
    })
    active.add(instance)
    const { port } = await instance.listen()
    const endpoint = 'http://127.0.0.1:' + port
    function station(id, overrides = {}, pem = bundle.stations[id].pem, clock = () => time.now) {
      return new StationClient({ ...demoSettings(bundle, id, endpoint), ...overrides }, pem, { clock })
    }
    async function post(envelope, headers = { 'content-type': 'application/json' }) {
      const body = typeof envelope === 'string' || envelope instanceof Uint8Array
        ? envelope : JSON.stringify(envelope)
      const response = await fetch(endpoint + '/v1/messages', { method: 'POST', headers, body })
      return { status: response.status, body: await response.json(), headers: response.headers }
    }
    return {
      instance,
      endpoint,
      station,
      post,
      async stop() {
        await instance.close()
        active.delete(instance)
      },
    }
  }
  return { start, time, bundle, temporary, database }
}

export function fault(status, code, authenticated = true) {
  return error => error.status === status && error.code === code && error.authenticated === authenticated
}
