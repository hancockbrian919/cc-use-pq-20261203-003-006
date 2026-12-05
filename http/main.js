import { readFile, mkdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { decodeJson } from '../federation/json.js'
import { createRelay } from './server.js'

async function main() {
  const { values } = parseArgs({ options: {
    directory: { type: 'string' },
    database: { type: 'string', default: 'state/custody.sqlite' },
    'relay-key': { type: 'string' },
    'relay-key-id': { type: 'string' },
    'load-config': { type: 'string' },
    'admin-token': { type: 'string' },
    'tls-key': { type: 'string' },
    'tls-cert': { type: 'string' },
    host: { type: 'string', default: '127.0.0.1' },
    port: { type: 'string', default: '8080' },
  } })
  if (!values.directory || !values['relay-key'] || !values['relay-key-id']) {
    throw new Error('请指定 --directory、--relay-key 和 --relay-key-id')
  }
  if (Boolean(values['tls-key']) !== Boolean(values['tls-cert'])) {
    throw new Error('TLS 证书与私钥路径应同时提供')
  }
  const port = Number(values.port)
  if (!/^[0-9]+$/.test(values.port) || !Number.isInteger(port) || port > 65535) {
    throw new Error('监听端口不合法')
  }
  process.umask(0o077)
  const database = resolve(values.database)
  const [config, relayPrivateKey, tls, loadConfig] = await Promise.all([
    readFile(values.directory).then(decodeJson),
    readFile(values['relay-key']),
    values['tls-key'] && Promise.all([readFile(values['tls-key']), readFile(values['tls-cert'])])
      .then(([key, cert]) => ({ key, cert })),
    values['load-config'] ? readFile(values['load-config']).then(decodeJson) : undefined,
  ])
  await mkdir(dirname(database), { recursive: true, mode: 0o700 })
  const relay = createRelay({
    config, relayKeyId: values['relay-key-id'], relayPrivateKey, database, tls,
    load: loadConfig, adminToken: values['admin-token'] || null,
  })
  let address
  try {
    address = await relay.listen({ host: values.host, port })
  } catch (error) {
    await relay.close()
    throw error
  }
  console.log(JSON.stringify({
    event: '接力站已启动', address, tls: Boolean(tls),
    loadProfile: relay.governor.config.profile,
    load: {
      verifyConcurrency: relay.governor.config.verifyConcurrency,
      workConcurrency: relay.governor.config.workConcurrency,
      lanes: relay.governor.config.laneConcurrency,
      memberConcurrency: relay.governor.config.memberConcurrency,
    },
    admin: values['admin-token'] ? 'token' : 'loopback-open',
  }))
  async function shutdown() {
    try {
      await relay.close()
    } catch {
      process.exitCode = 1
    }
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

main().catch(error => {
  console.error('启动失败', error.message)
  process.exitCode = 1
})
