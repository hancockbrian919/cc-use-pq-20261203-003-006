import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { decodeJson } from '../federation/json.js'
import { RelayReplyError, StationClient } from './client.js'
import { Outbox } from './outbox.js'

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      settings: { type: 'string' },
      key: { type: 'string' },
      ca: { type: 'string' },
      store: { type: 'string', default: 'state/outbox' },
      body: { type: 'string' },
      'reservation-id': { type: 'string' },
    },
  })
  if (!values.settings || !values.key) {
    throw new Error('请指定 --settings 和 --key')
  }
  const [settings, key, ca] = await Promise.all([
    readFile(values.settings).then(decodeJson),
    readFile(values.key),
    values.ca && readFile(values.ca),
  ])
  const queue = new Outbox(values.store, new StationClient(settings, key, { ca }))
  const [command, ...args] = positionals
  let result
  switch (command) {
    case 'stage':
      if (args.length !== 2 || !values.body) {
        throw new Error('stage 需要办理动作、通信编号和 --body')
      }
      result = await queue.stage(
        args[0],
        decodeJson(await readFile(values.body)),
        args[1],
        { reservationId: values['reservation-id'] ?? null },
      )
      break
    case 'deliver':
    case 'recover':
      if (args.length !== 1 || values.body) {
        throw new Error('deliver 和 recover 需要已登记的通信编号')
      }
      result = command === 'deliver' ? await queue.deliver(args[0]) : await queue.recover(args[0])
      break
    case 'list':
      if (args.length || values.body) {
        throw new Error('list 仅列出待发目录的办理状态')
      }
      result = await queue.list()
      break
    default:
      throw new Error('可用操作为 stage、deliver、recover 或 list')
  }
  console.log(JSON.stringify(result, null, 2))
}

main().catch(error => {
  if (error instanceof RelayReplyError) {
    console.error(JSON.stringify({
      代码: error.code,
      HTTP: error.status,
      状态: error.deferred
        ? '服务暂缓：记录仍为结果未明，稍后重试 deliver/recover 或查询预约'
        : error.authenticated ? '对端已确认拒绝' : '办理结果待确认',
      建议等待毫秒: error.retryAfterMs ?? null,
    }))
    process.exitCode = error.authenticated && !error.deferred ? 2 : 3
  } else {
    console.error(error.message)
    process.exitCode = 1
  }
})
