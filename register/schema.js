const version = 1

const schema = `
  CREATE TABLE identity (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    audience TEXT NOT NULL,
    policy_revision INTEGER NOT NULL,
    policy_digest TEXT NOT NULL
  ) STRICT;
  CREATE TABLE copies (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    label TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 0),
    state TEXT NOT NULL CHECK (json_valid(state))
  ) STRICT;
  CREATE TABLE events (
    sequence INTEGER PRIMARY KEY,
    copy_id TEXT NOT NULL REFERENCES copies(id),
    revision INTEGER NOT NULL CHECK (revision > 0),
    sender TEXT NOT NULL,
    message_id TEXT NOT NULL,
    previous_hash TEXT NOT NULL,
    event_hash TEXT NOT NULL UNIQUE,
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    UNIQUE (copy_id, revision),
    UNIQUE (sender, message_id)
  ) STRICT;
  CREATE TABLE event_access (
    member TEXT NOT NULL,
    sequence INTEGER NOT NULL REFERENCES events(sequence),
    PRIMARY KEY (member, sequence)
  ) WITHOUT ROWID, STRICT;
  CREATE INDEX event_access_by_sequence ON event_access(sequence, member);
  CREATE TABLE transfers (
    id TEXT PRIMARY KEY,
    copy_id TEXT NOT NULL REFERENCES copies(id),
    opened_at INTEGER NOT NULL UNIQUE REFERENCES events(sequence),
    closed_at INTEGER UNIQUE REFERENCES events(sequence)
  ) STRICT;
  CREATE TABLE inspections (
    owner TEXT NOT NULL,
    inspection_id TEXT NOT NULL,
    sequence INTEGER NOT NULL UNIQUE REFERENCES events(sequence),
    PRIMARY KEY (owner, inspection_id)
  ) WITHOUT ROWID, STRICT;
  CREATE UNIQUE INDEX one_open_transfer ON transfers(copy_id) WHERE closed_at IS NULL;
`

export function transaction(db, write, work) {
  db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], '事务处理及回滚均失败')
    }
    throw error
  }
}

export function configure(db) {
  db.exec('PRAGMA busy_timeout = 4000')
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = FULL')
  db.exec('PRAGMA foreign_keys = ON')
  transaction(db, true, () => {
    const actual = db.prepare('PRAGMA user_version').get().user_version
    if (actual === version) {
      return
    }
    if (actual !== 0) {
      throw new Error('数据库版本与当前接力站不兼容')
    }
    db.exec(schema)
    db.exec('PRAGMA user_version = 1')
  })
}

export function statements(db) {
  return {
    identity: db.prepare('SELECT audience, policy_revision, policy_digest FROM identity WHERE singleton = 1'),
    insertIdentity: db.prepare('INSERT INTO identity VALUES (1, ?, ?, ?)'),
    updatePolicy: db.prepare('UPDATE identity SET policy_revision = ?, policy_digest = ? WHERE singleton = 1'),
    copy: db.prepare('SELECT id, owner, label, revision, state FROM copies WHERE id = ?'),
    insertCopy: db.prepare('INSERT INTO copies VALUES (?, ?, ?, 0, ?)'),
    changeCopy: db.prepare('UPDATE copies SET revision = ?, state = ? WHERE id = ? AND revision = ?'),
    head: db.prepare('SELECT sequence, event_hash FROM events ORDER BY sequence DESC LIMIT 1'),
    message: db.prepare('SELECT sequence, payload, event_hash FROM events WHERE sender = ? AND message_id = ?'),
    insertEvent: db.prepare(`
      INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `),
    addAccess: db.prepare('INSERT INTO event_access VALUES (?, ?)'),
    transfer: db.prepare('SELECT copy_id, opened_at, closed_at FROM transfers WHERE id = ?'),
    startTransfer: db.prepare('INSERT INTO transfers VALUES (?, ?, ?, NULL)'),
    inspection: db.prepare('SELECT sequence FROM inspections WHERE owner = ? AND inspection_id = ?'),
    addInspection: db.prepare('INSERT INTO inspections VALUES (?, ?, ?)'),
    closeTransfer: db.prepare('UPDATE transfers SET closed_at = ? WHERE id = ? AND copy_id = ? AND closed_at IS NULL'),
    activity: db.prepare(`
      SELECT e.sequence, e.payload
      FROM event_access a JOIN events e ON a.sequence = e.sequence
      WHERE a.member = ? AND a.sequence > ?
      ORDER BY a.sequence LIMIT ?
    `),
    copyActivity: db.prepare(`
      SELECT e.sequence, e.payload
      FROM event_access a JOIN events e ON a.sequence = e.sequence
      WHERE a.member = ? AND a.sequence > ? AND e.copy_id = ?
      ORDER BY a.sequence LIMIT ?
    `),
    hasHistory: db.prepare(`
      SELECT 1 FROM event_access a JOIN events e ON a.sequence = e.sequence
      WHERE a.member = ? AND e.copy_id = ? LIMIT 1
    `),
  }
}
