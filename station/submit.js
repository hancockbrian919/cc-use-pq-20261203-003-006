import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { OPERATIONS, identifier } from '../federation/contract.js'
import { decodeJson } from '../federation/json.js'
import { RelayReplyError, StationClient } from './client.js'

async function parse() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      settings: { type: 'string' },
      key: { type: 'string' },
      ca: { type: 'string' },
      body: { type: 'string' },
      'message-id': { type: 'string' },
      'reservation-id': { type: 'string' },
    },
  })
  if (!values.settings || !values.key || !values.body || positionals.length !== 1) {
    throw new Error('请指定一个操作及 --settings、--key、--body')
  }
  const [action] = positionals
  if (OPERATIONS.includes(action) && !values['message-id']) {
    throw new Error('办理消息需要调用方指定 --message-id，以便补领回执')
  }
  if (values['message-id'] !== undefined) {
    identifier(values['message-id'], 'message-id')
  }
  if (values['reservation-id'] !== undefined) {
    identifier(values['reservation-id'], 'reservation-id')
  }
  const [settings, key, ca, bodyFile] = await Promise.all([
    readFile(values.settings).then(decodeJson),
    readFile(values.key),
    values.ca && readFile(values.ca),
    readFile(values.body).then(decodeJson),
  ])
  if (values['reservation-id'] !== undefined) {
    bodyFile.reservationId = values['reservation-id']
  }
  return {
    client: new StationClient(settings, key, { ca }),
    action,
    body: bodyFile,
    messageId: values['message-id'],
  }
}

async function main() {
  const { client, action, body, messageId } = await parse()
  const response = await client.send(action, body, messageId)
  console.log(JSON.stringify(response.body, null, 2))
}

main().catch(error => {
  if (error instanceof RelayReplyError) {
    console.error(JSON.stringify({
      状态: error.deferred
        ? '服务暂缓办理：本次结果仍未明，待空闲后用同一通信编号补领或使用预约'
        : error.authenticated ? '对端已确认拒绝' : '办理结果待确认',
      消息: error.message,
      代码: error.code,
      HTTP: error.status,
      可重试: error.deferred || !error.authenticated,
      建议等待毫秒: error.retryAfterMs ?? null,
    }))
    // 退出码 2：已核验的业务拒绝；3：未能确认（含暂缓、丢信、超时）；1：本地准备错误。
    process.exitCode = error.authenticated && !error.deferred ? 2 : 3
  } else {
    console.error('消息准备失败', error.message)
    process.exitCode = 1
  }
})
