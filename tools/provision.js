import { createPublicKey, generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { ACTIONS, identifier, integer, shape, text, unique } from '../federation/contract.js'
import { readDirectory } from '../federation/directory.js'
import { decodeJson } from '../federation/json.js'

export function createKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    pem: privateKey.export({ format: 'pem', type: 'pkcs8' }),
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
  }
}

export function derivePublic(pem) {
  const key = createPublicKey(pem)
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error('需要 Ed25519 密钥')
  }
  return key.export({ format: 'der', type: 'spki' }).toString('base64url')
}

export function makeMember(member, signer, now) {
  const keyId = 'key-' + member
  return {
    id: member,
    mode: 'active',
    keys: [{
      id: keyId,
      publicKey: signer.publicKey,
      notBefore: now - 60_000,
      expiresAt: now + 86_400_000,
      actions: [...ACTIONS],
    }],
  }
}

export function demoBundle(now = Date.now()) {
  const ids = ['river-lib', 'garden-lib', 'hill-lib', 'lake-lib']
  const stations = Object.fromEntries(ids.map(id => [id, createKeyPair()]))
  const relay = createKeyPair()
  const directory = {
    audience: 'demo-federation',
    revision: 1,
    members: ids.map(id => makeMember(id, stations[id], now)),
    channels: [
      { owner: 'river-lib', borrower: 'garden-lib', returnHubs: ['hill-lib'] },
      { owner: 'lake-lib', borrower: 'hill-lib', returnHubs: [] },
    ],
    inventory: [
      { id: 'copy-river', owner: 'river-lib', label: '渡口藏书样本' },
      { id: 'copy-river-two', owner: 'river-lib', label: '码头藏书样本' },
      { id: 'copy-lake', owner: 'lake-lib', label: '湖畔藏书样本' },
    ],
  }
  return { stations, directory, relay, relayKeyId: 'relay-demo' }
}

export function demoSettings(bundle, sender, endpoint) {
  return {
    audience: bundle.directory.audience,
    sender,
    keyId: 'key-' + sender,
    endpoint,
    relayKeyId: bundle.relayKeyId,
    relayPublicKey: bundle.relay.publicKey,
  }
}

function json(value) {
  return JSON.stringify(value, null, 2) + '\n'
}

async function exclusive(path, contents, mode = 0o600) {
  await writeFile(path, contents, { flag: 'wx', mode })
}

async function writeDemo(output, endpoint) {
  const base = resolve(output)
  await mkdir(base, { recursive: true, mode: 0o700 })
  const folder = await mkdtemp(base + sep + 'relay-demo-')
  const bundle = demoBundle()
  try {
    await exclusive(resolve(folder, 'directory.json'), json(bundle.directory))
    await exclusive(resolve(folder, 'relay.pem'), bundle.relay.pem)
    for (const [member, key] of Object.entries(bundle.stations)) {
      await exclusive(resolve(folder, member + '.pem'), key.pem)
      await exclusive(resolve(folder, member + '.json'), json(demoSettings(bundle, member, endpoint)))
    }
  } catch (error) {
    await rm(folder, { recursive: true, force: true })
    throw error
  }
  return { folder: relative(process.cwd(), folder), audience: bundle.directory.audience, relayKeyId: bundle.relayKeyId }
}

export function checkEnrollment(trust, packet) {
  const directory = readDirectory(trust)
  shape(packet, 'enrollment', ['member', 'keyId', 'publicKey', 'starts', 'expires', 'actions'])
  const memberId = identifier(packet.member, 'enrollment.member')
  const member = directory.members.get(memberId)
  if (!member) {
    throw new Error('需先登记馆站信息')
  }
  identifier(packet.keyId, 'enrollment.keyId')
  if (member.keys.has(packet.keyId)) {
    throw new Error('馆站已经使用该密钥编号')
  }
  text(packet.publicKey, 'enrollment.publicKey', 120)
  integer(packet.starts, 'enrollment.starts')
  integer(packet.expires, 'enrollment.expires', packet.starts + 1)
  if (!Array.isArray(packet.actions)) {
    throw new Error('开通动作需使用数组')
  }
  unique(packet.actions, 'enrollment.actions')
  const replacement = structuredClone(trust)
  replacement.revision++
  const row = replacement.members.find(entry => entry.id === memberId)
  row.keys.push({
    id: packet.keyId,
    publicKey: packet.publicKey,
    notBefore: packet.starts,
    expiresAt: packet.expires,
    actions: packet.actions,
  })
  readDirectory(replacement)
  return replacement
}

async function runCommand(values, command) {
  switch (command) {
    case 'demo':
      if (!values.output) {
        throw new Error('demo 需要 --output 作为本地演练目录')
      }
      return writeDemo(values.output, values.endpoint ?? 'http://127.0.0.1:8080')
    case 'key':
      if (!values.output) {
        throw new Error('key 需要 --output 作为新私钥文件')
      }
      {
        const key = createKeyPair()
        await exclusive(values.output, key.pem)
        return { publicKey: key.publicKey }
      }
    case 'public':
      if (!values.key) {
        throw new Error('public 需要 --key')
      }
      return { publicKey: derivePublic(await readFile(values.key)) }
    case 'check':
    case 'enroll':
      if (!values.directory) {
        throw new Error('需要 --directory 馆站目录')
      }
      {
        const config = decodeJson(await readFile(values.directory))
        const directory = readDirectory(config)
        if (command === 'check') {
          return {
            audience: directory.audience,
            revision: directory.revision,
            members: directory.members.size,
            channels: directory.channels.size,
            inventory: directory.inventory.length,
          }
        }
        if (!values.packet || !values.output) {
          throw new Error('enroll 需要 --packet 和新目录文件 --output')
        }
        const replacement = checkEnrollment(config, decodeJson(await readFile(values.packet)))
        await exclusive(values.output, json(replacement))
        return { revision: replacement.revision, output: values.output }
      }
    default:
      throw new Error('可用操作为 demo、key、public、check 或 enroll')
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      output: { type: 'string' },
      endpoint: { type: 'string' },
      key: { type: 'string' },
      directory: { type: 'string' },
      packet: { type: 'string' },
    },
  })
  if (positionals.length !== 1) {
    throw new Error('需要一个配置操作')
  }
  console.log(json(await runCommand(values, positionals[0])).trimEnd())
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
