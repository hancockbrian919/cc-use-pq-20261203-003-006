import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { identifier } from '../federation/contract.js'
import { decodeJson } from '../federation/json.js'

async function syncDirectory(directory) {
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY)
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

// 预约备忘是服务端台账的本地缓存，更新时以临时文件 + 原子改名覆盖。
async function replaceRecord(directory, name, data) {
  const temporary = join(directory, '.' + randomUUID() + '.stage')
  const file = await open(temporary, 'wx', 0o600)
  try {
    try {
      await file.writeFile(JSON.stringify(data, null, 2) + '\n', 'utf8')
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(temporary, join(directory, name))
    await syncDirectory(directory)
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
}

// 馆站本机的预约记录只作操作员备忘；权威结局在接力站台账中，可用 status 随时核对。
export class AppointmentStore {
  constructor(root, settings) {
    this.root = resolve(root)
    this.directory = join(this.root, settings.audience, settings.sender)
  }

  async open() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
  }

  name(id) {
    return identifier(id, 'reservationId') + '.appointment.json'
  }

  async save(record) {
    await this.open()
    await replaceRecord(this.directory, this.name(record.reservation.reservationId), record)
    return record
  }

  async load(id) {
    return decodeJson(await readFile(join(this.directory, this.name(id))))
  }

  async list() {
    let files
    try {
      files = await readdir(this.directory)
    } catch (error) {
      if (error.code === 'ENOENT') {
        return []
      }
      throw error
    }
    const records = []
    for (const file of files) {
      if (!file.endsWith('.appointment.json')) {
        continue
      }
      try {
        const record = decodeJson(await readFile(join(this.directory, file)))
        records.push({
          reservationId: record.reservation.reservationId,
          status: record.reservation.status,
          scope: record.reservation.scope,
          holder: record.reservation.holder,
          expiresAt: record.reservation.expiresAt,
          usedSequence: record.reservation.usedSequence,
        })
      } catch {
        // 本地备忘损坏不影响向服务核对。
      }
    }
    return records.sort((a, b) => a.reservationId.localeCompare(b.reservationId))
  }
}
