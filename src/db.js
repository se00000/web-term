import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CATEGORIES, SIDOS, sqlIn } from './catalog.js';

export const defaultDbPath = fileURLToPath(new URL('../data/app.sqlite', import.meta.url));

// WAITING 대기 → ASKED 출발 확인 요청됨(손님 응답 대기) → COMING 손님이 "지금 갈게요"(이때부터 매장이 준비)
// → SEATED 입장 / NO_SHOW 노쇼 / CANCELLED 취소
export const WAITING_STATUSES = ['WAITING', 'ASKED', 'COMING', 'SEATED', 'CANCELLED', 'NO_SHOW'];
export const ACTIVE_STATUSES = ['WAITING', 'ASKED', 'COMING'];
export const LOG_ACTIONS = [
  'REGISTER', 'CANCEL', 'ASK', 'AUTO_ASK', 'CONFIRM', 'DELAY', 'NO_RESPONSE', 'NO_RESPONSE_CANCEL',
  'SEAT', 'NO_SHOW', 'CLOSE', 'EXPIRE',
];
const statusCheck = sqlIn(WAITING_STATUSES);
const activeIn = sqlIn(ACTIVE_STATUSES);

const waitingsTable = name => `
CREATE TABLE IF NOT EXISTS ${name} (
  id           INTEGER PRIMARY KEY,
  store_id     INTEGER NOT NULL REFERENCES stores(id),
  user_id      INTEGER NOT NULL REFERENCES users(id),
  service_date TEXT NOT NULL,
  ticket_no    INTEGER NOT NULL CHECK (ticket_no > 0),  -- 번호표 번호 (바뀌지 않음)
  queue_pos    REAL NOT NULL,                           -- 줄 순서 (미루기로 바뀔 수 있음)
  party_size   INTEGER NOT NULL CHECK (party_size > 0),
  status       TEXT NOT NULL CHECK (status ${statusCheck}),
  postponed    INTEGER NOT NULL DEFAULT 0 CHECK (postponed IN (0,1)),  -- 미루기 사용 여부 (1번만)
  created_at   TEXT NOT NULL,
  asked_at     TEXT,     -- 출발 확인 요청 시각 (5분 응답 기준)
  coming_at    TEXT,     -- 손님이 "지금 갈게요" 누른 시각 (10분 노쇼 기준)
  finished_at  TEXT,
  -- 같은 매장, 같은 날 순번은 겹칠 수 없습니다.
  UNIQUE (store_id, service_date, ticket_no)
);`;

const waitingLogsTable = name => `
CREATE TABLE IF NOT EXISTS ${name} (
  id          INTEGER PRIMARY KEY,
  waiting_id  INTEGER NOT NULL REFERENCES waitings(id),
  actor_id    INTEGER REFERENCES users(id),   -- NULL = 시스템 처리
  action      TEXT NOT NULL CHECK (action ${sqlIn(LOG_ACTIONS)}),
  from_status TEXT CHECK (from_status ${statusCheck}),
  to_status   TEXT NOT NULL CHECK (to_status ${statusCheck}),
  created_at  TEXT NOT NULL
);`;

// 지역, 음식 종류 컬럼. 이 컬럼이 생기기 전에 만든 DB에는 openDb가 ALTER TABLE로 추가합니다.
const STORE_EXTRA_COLUMNS = [
  ['sido', `TEXT NOT NULL DEFAULT '전북' CHECK (sido ${sqlIn(SIDOS)})`],
  ['district', `TEXT NOT NULL DEFAULT ''`],
  ['category', `TEXT NOT NULL DEFAULT '기타' CHECK (category ${sqlIn(CATEGORIES)})`],
];

const schema = `
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('CUSTOMER','OWNER')),
  salt          TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  penalty_until TEXT,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stores (
  id           INTEGER PRIMARY KEY,
  owner_id     INTEGER NOT NULL REFERENCES users(id),
  name         TEXT NOT NULL,
  address      TEXT NOT NULL,
  max_party    INTEGER NOT NULL CHECK (max_party BETWEEN 1 AND 20),
  is_accepting INTEGER NOT NULL DEFAULT 0 CHECK (is_accepting IN (0,1)),
  is_active    INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_at   TEXT NOT NULL,
  ${STORE_EXTRA_COLUMNS.map(([name, def]) => `${name} ${def}`).join(',\n  ')}
);

CREATE INDEX IF NOT EXISTS ix_stores_region   ON stores(sido, district);
CREATE INDEX IF NOT EXISTS ix_stores_category ON stores(category);

${waitingsTable('waitings')}

-- 한 사람은 진행 중(WAITING, ASKED, COMING) 웨이팅을 하나만 가질 수 있습니다.
-- 서버 검사가 1차 방어, 이 인덱스가 최종 방어입니다.
CREATE UNIQUE INDEX IF NOT EXISTS ux_waitings_one_active_per_user
  ON waitings(user_id) WHERE status ${activeIn};

CREATE INDEX IF NOT EXISTS ix_waitings_store_queue ON waitings(store_id, service_date, status, queue_pos);

${waitingLogsTable('waiting_logs')}

-- 상태가 아닌 값(인원 등)의 변경 이력. 누가 언제 무엇을 바꿨는지 남깁니다.
CREATE TABLE IF NOT EXISTS waiting_edits (
  id          INTEGER PRIMARY KEY,
  waiting_id  INTEGER NOT NULL REFERENCES waitings(id),
  actor_id    INTEGER NOT NULL REFERENCES users(id),
  field       TEXT NOT NULL CHECK (field IN ('party_size')),
  old_value   TEXT NOT NULL,
  new_value   TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
`;

export function openDb(path = process.env.DB_PATH || defaultDbPath) {
  if (path !== ':memory:') mkdirSync(dirname(resolve(path)), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
  migrateStores(db);
  migrateWaitingStates(db);
  db.exec(schema);
  return db;
}

/**
 * 출발 확인 단계가 생기기 전 DB(상태 CALLED, 컬럼 called_at)를 새 구조로 옮깁니다.
 * SQLite는 CHECK 제약을 바꿀 수 없어서, 새 테이블을 만들고 데이터를 복사한 뒤 바꿔 끼웁니다.
 * - CALLED → COMING (예전에는 호출되면 곧 매장이 준비했으므로, 새 구조의 "준비 단계"에 해당)
 * - 이력의 CALL, AUTO_CALL → ASK, AUTO_ASK
 * - 줄 순서(queue_pos)는 번호표 번호로 시작
 * 전부 한 트랜잭션이라 중간에 실패하면 원래 DB 그대로 남습니다.
 */
function migrateWaitingStates(db) {
  const row = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'waitings'`).get();
  if (!row || row.sql.includes("'ASKED'")) return;

  const map = col => `CASE ${col} WHEN 'CALLED' THEN 'COMING' ELSE ${col} END`;
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(waitingsTable('waitings_new'));
    db.exec(waitingLogsTable('waiting_logs_new'));
    db.exec(`INSERT INTO waitings_new (id, store_id, user_id, service_date, ticket_no, queue_pos, party_size, status,
                                       postponed, created_at, asked_at, coming_at, finished_at)
             SELECT id, store_id, user_id, service_date, ticket_no, ticket_no, party_size, ${map('status')},
                    0, created_at, called_at, called_at, finished_at FROM waitings`);
    db.exec(`INSERT INTO waiting_logs_new (id, waiting_id, actor_id, action, from_status, to_status, created_at)
             SELECT id, waiting_id, actor_id,
                    CASE action WHEN 'CALL' THEN 'ASK' WHEN 'AUTO_CALL' THEN 'AUTO_ASK' ELSE action END,
                    ${map('from_status')}, ${map('to_status')}, created_at FROM waiting_logs`);
    db.exec('DROP TABLE waiting_logs; DROP TABLE waitings;');
    db.exec('ALTER TABLE waitings_new RENAME TO waitings; ALTER TABLE waiting_logs_new RENAME TO waiting_logs;');
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

/** 예전 스키마의 stores 테이블에 없는 컬럼을 추가합니다. (테이블이 아직 없으면 아무것도 하지 않음) */
function migrateStores(db) {
  const cols = db.prepare('PRAGMA table_info(stores)').all().map(c => c.name);
  if (cols.length === 0) return;
  for (const [name, def] of STORE_EXTRA_COLUMNS) {
    if (!cols.includes(name)) db.exec(`ALTER TABLE stores ADD COLUMN ${name} ${def}`);
  }
}

/**
 * fn 안의 모든 변경을 하나의 트랜잭션으로 묶습니다.
 * BEGIN IMMEDIATE로 시작해 쓰기 잠금을 먼저 잡으므로, 검사와 저장 사이에 다른 요청이 끼어들지 못합니다.
 * fn이 예외를 던지면 전부 되돌립니다.
 */
export function createTx(db) {
  return function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };
}
