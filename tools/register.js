import { parseArgs } from 'node:util'
import { backupDatabase, inspectDatabase } from '../register/maintenance.js'

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      database: { type: 'string' },
      output: { type: 'string' },
      audience: { type: 'string' },
      head: { type: 'string' },
    },
  })
  const [action] = positionals
  if (positionals.length !== 1 || !values.database) {
    throw new Error('请提供 check 或 backup 操作以及 --database')
  }
  let report
  if (action === 'check' && !values.output) {
    report = inspectDatabase(values.database, { audience: values.audience, head: values.head })
  } else if (action === 'backup' && values.output && !values.head && !values.audience) {
    report = await backupDatabase(values.database, values.output)
  } else {
    throw new Error('backup 需要 --output，check 可指定 --audience 和 --head')
  }
  console.log(JSON.stringify(report, null, 2))
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
