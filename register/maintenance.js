import { chmod, link, mkdtemp, rm, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync, backup } from 'node:sqlite'
import { digest, identifier } from '../federation/contract.js'
import { verifyRegister } from './integrity.js'
import { transaction } from './schema.js'

function open(path) {
  const db = new DatabaseSync(path, { readOnly: true, allowExtension: false })
  try {
    db.exec('PRAGMA query_only = ON')
    db.exec('PRAGMA busy_timeout = 4000')
    const version = db.prepare('PRAGMA user_version').get().user_version
    if (version !== 1 && version !== 2) {
      throw new Error('台账版本无法识别')
    }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function verified(db) {
  return transaction(db, false, () => {
    const identity = db.prepare('SELECT audience, policy_revision FROM identity WHERE singleton = 1').get()
    if (!identity) {
      throw new Error('台账尚未绑定接收范围')
    }
    const report = verifyRegister(db, identity.audience)
    return { ...report, audience: identity.audience, policyRevision: identity.policy_revision }
  })
}

export function inspectDatabase(path, { audience, head } = {}) {
  if (audience !== undefined) {
    identifier(audience, 'audience')
  }
  if (head !== undefined) {
    digest(head, 'head')
  }
  const db = open(resolve(path))
  try {
    const report = verified(db)
    if (audience !== undefined && report.audience !== audience) {
      throw new Error('备份所绑定的接收范围与预期不符')
    }
    if (head !== undefined && report.head !== head) {
      throw new Error('台账末端摘要与独立记录不一致')
    }
    return report
  } finally {
    db.close()
  }
}

export async function backupDatabase(input, output) {
  const source = resolve(input)
  const destination = resolve(output)
  if (source === destination) {
    throw new Error('备份目标必须为新文件')
  }
  const db = open(source)
  let temporary
  try {
    const directory = dirname(destination)
    if (!(await stat(directory)).isDirectory()) {
      throw new Error('备份所在目录不存在')
    }
    temporary = await mkdtemp(join(directory, '.' + basename(destination) + '-'))
    const snapshot = join(temporary, 'copy.sqlite')
    await backup(db, snapshot, { rate: 32 })
    await chmod(snapshot, 0o600)
    const report = inspectDatabase(snapshot)
    await link(snapshot, destination)
    return report
  } finally {
    db.close()
    if (temporary) {
      await rm(temporary, { recursive: true, force: true })
    }
  }
}
