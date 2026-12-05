const version = 2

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
  CREATE TABLE reservations (
    id TEXT PRIMARY KEY,
    audience TEXT NOT NULL,
    owner TEXT NOT NULL,
    holder TEXT NOT NULL,
    scope_lane TEXT NOT NULL CHECK (scope_lane IN ('write','reclaim','query','any')),
    scope_actions TEXT NOT NULL CHECK (json_valid(scope_actions)),
    request_digest TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('available','used','expired')),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    used_member TEXT,
    used_message_id TEXT,
    used_sequence INTEGER REFERENCES events(sequence),
    used_kind TEXT CHECK (used_kind IS NULL OR used_kind IN ('commit','query','receipt')),
    lend_count INTEGER NOT NULL DEFAULT 0 CHECK (lend_count >= 0),
    last_lent_to TEXT,
    digest TEXT NOT NULL
  ) STRICT;
  CREATE INDEX reservations_holder_status ON reservations(holder, status);
  CREATE INDEX reservations_owner ON reservations(owner);
  CREATE TABLE load_events (
    id INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    stage TEXT,
    member TEXT,
    raw_sender TEXT,
    lane TEXT,
    action TEXT,
    message_id TEXT,
    reservation_id TEXT,
    http_status INTEGER,
    outcome TEXT,
    wait_ms INTEGER,
    run_ms INTEGER,
    detail TEXT CHECK (detail IS NULL OR json_valid(detail))
  ) STRICT;
  CREATE INDEX load_events_at ON load_events(at);
  CREATE INDEX load_events_kind_at ON load_events(kind, at);
  CREATE INDEX load_events_member ON load_events(member, at);
`

// v1 -> v2：只新增防过载台账与预约安排，不改动既有业务表。
const migrationV2 = `
  CREATE TABLE IF NOT EXISTS reservations (
    id TEXT PRIMARY KEY,
    audience TEXT NOT NULL,
    owner TEXT NOT NULL,
    holder TEXT NOT NULL,
    scope_lane TEXT NOT NULL CHECK (scope_lane IN ('write','reclaim','query','any')),
    scope_actions TEXT NOT NULL CHECK (json_valid(scope_actions)),
    request_digest TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('available','used','expired')),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    used_member TEXT,
    used_message_id TEXT,
    used_sequence INTEGER REFERENCES events(sequence),
    used_kind TEXT CHECK (used_kind IS NULL OR used_kind IN ('commit','query','receipt')),
    lend_count INTEGER NOT NULL DEFAULT 0 CHECK (lend_count >= 0),
    last_lent_to TEXT,
    digest TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS reservations_holder_status ON reservations(holder, status);
  CREATE INDEX IF NOT EXISTS reservations_owner ON reservations(owner);
  CREATE TABLE IF NOT EXISTS load_events (
    id INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    stage TEXT,
    member TEXT,
    raw_sender TEXT,
    lane TEXT,
    action TEXT,
    message_id TEXT,
    reservation_id TEXT,
    http_status INTEGER,
    outcome TEXT,
    wait_ms INTEGER,
    run_ms INTEGER,
    detail TEXT CHECK (detail IS NULL OR json_valid(detail))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS load_events_at ON load_events(at);
  CREATE INDEX IF NOT EXISTS load_events_kind_at ON load_events(kind, at);
  CREATE INDEX IF NOT EXISTS load_events_member ON load_events(member, at);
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
      // 新版本库可能由旧代码创建过部分表；幂等补齐预约/台账表。
      db.exec(migrationV2)
      return
    }
    if (actual === 1) {
      db.exec(migrationV2)
      db.exec('PRAGMA user_version = 2')
      return
    }
    if (actual !== 0) {
      throw new Error('数据库版本与当前接力站不兼容')
    }
    db.exec(schema)
    db.exec('PRAGMA user_version = 2')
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
    reservation: db.prepare('SELECT * FROM reservations WHERE id = ?'),
    insertReservation: db.prepare(`
      INSERT INTO reservations
        (id, audience, owner, holder, scope_lane, scope_actions, request_digest, status,
         created_at, expires_at, lend_count, digest)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'available', ?, ?, 0, ?)
    `),
    countActiveReservations: db.prepare(
      "SELECT count(*) AS n FROM reservations WHERE holder = ? AND status = 'available' AND expires_at > ?",
    ),
    claimReservation: db.prepare(`
      UPDATE reservations
      SET status = 'used', used_at = ?, used_member = ?, used_message_id = ?, used_kind = ?
      WHERE id = ? AND status = 'available' AND holder = ?
        AND expires_at > ?
    `),
    completeReservationSequence: db.prepare(
      'UPDATE reservations SET used_sequence = ? WHERE id = ?',
    ),
    expireReservation: db.prepare(
      "UPDATE reservations SET status = 'expired' WHERE id = ? AND status = 'available' AND expires_at <= ?",
    ),
    lendReservation: db.prepare(`
      UPDATE reservations
      SET holder = ?, lend_count = lend_count + 1, last_lent_to = ?
      WHERE id = ? AND status = 'available' AND holder = ? AND expires_at > ?
    `),
    insertLoadEvent: db.prepare(`
      INSERT INTO load_events
        (at, kind, stage, member, raw_sender, lane, action, message_id, reservation_id,
         http_status, outcome, wait_ms, run_ms, detail)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    loadSummary: db.prepare(`
      SELECT kind, stage, lane, outcome, count(*) AS n,
             coalesce(sum(wait_ms), 0) AS wait_total,
             coalesce(max(wait_ms), 0) AS wait_max,
             coalesce(sum(run_ms), 0) AS run_total,
             coalesce(max(run_ms), 0) AS run_max
      FROM load_events GROUP BY kind, stage, lane, outcome
      ORDER BY kind
    `),
    loadPressure: db.prepare(`
      SELECT
        sum(CASE WHEN kind = 'verify_admit' THEN 1 ELSE 0 END) AS verify_admitted,
        sum(CASE WHEN kind = 'verify_defer' THEN 1 ELSE 0 END) AS verify_deferred,
        sum(CASE WHEN kind = 'verify_failure' THEN 1 ELSE 0 END) AS verify_failures,
        sum(CASE WHEN kind = 'work_admit' THEN 1 ELSE 0 END) AS work_admitted,
        sum(CASE WHEN kind = 'work_defer' THEN 1 ELSE 0 END) AS work_deferred,
        sum(CASE WHEN kind = 'reply_lost' THEN 1 ELSE 0 END) AS reply_lost,
        sum(CASE WHEN kind = 'reply_error' THEN 1 ELSE 0 END) AS reply_errors,
        sum(CASE WHEN kind = 'reserve' THEN 1 ELSE 0 END) AS reserved,
        sum(CASE WHEN kind = 'lend' THEN 1 ELSE 0 END) AS lent,
        sum(CASE WHEN kind = 'redeem' THEN 1 ELSE 0 END) AS redeemed
      FROM load_events
    `),
    loadRecent: db.prepare('SELECT * FROM load_events ORDER BY id DESC LIMIT ?'),
    reservationStats: db.prepare(`
      SELECT status, count(*) AS n FROM reservations GROUP BY status
    `),
    reservationList: db.prepare('SELECT * FROM reservations ORDER BY created_at DESC LIMIT ?'),
  }
}
