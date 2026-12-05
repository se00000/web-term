// 출발 확인 단계 규칙 (매장이 준비하기 전에 손님이 정말 오는지 확인)
//   WAITING → ASKED(출발 확인 요청, 5분 응답) → COMING(지금 갈게요, 이때부터 준비) → SEATED / NO_SHOW
//   ASKED → WAITING: 조금 늦어요 또는 응답 없음 (웨이팅당 1번, 3팀 뒤로)
//   ASKED → CANCELLED: 두 번째 응답 없음 (노쇼 제재 없음)
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fixture } from './helpers.js';
import { openDb } from '../src/db.js';

/** 손님 n명을 차례로 등록하고 [{token, id, ticketNo}] 반환 */
async function line(f, names) {
  const out = [];
  for (const name of names) {
    const c = await f.customer(name);
    const w = (await f.register(c.token)).data;
    out.push({ token: c.token, id: w.id, ticketNo: w.ticketNo, userId: c.id });
  }
  return out;
}
/** 진행 중인 웨이팅의 줄 순서 (번호표 번호로 표시) */
const order = f => f.db.prepare(`SELECT ticket_no FROM waitings WHERE status IN ('WAITING','ASKED','COMING') ORDER BY queue_pos`)
  .all().map(r => r.ticket_no);

// ───────── 지금 갈게요 ─────────

test('지금 갈게요: 확인 요청 후 5분 안이면 COMING, 5분이 지나면 409 ANSWER_EXPIRED', async t => {
  const f = await fixture(t);
  const [a, b] = await line(f, ['in-time', 'too-late']);

  await f.owner(f.ownerA, a.id, 'ask');
  f.clock.advance(4);
  const ok = await f.answer(a.token, a.id, 'confirm');
  assert.equal(ok.status, 200);
  assert.equal(ok.data.status, 'COMING');
  assert.ok(ok.data.arriveBy, '도착 기준 시각이 함께 온다');

  await f.owner(f.ownerA, a.id, 'seat');
  await f.owner(f.ownerA, b.id, 'ask');
  f.clock.advance(5);
  const late = await f.answer(b.token, b.id, 'confirm');
  assert.equal(late.status, 409);
  assert.equal(late.data.code, 'ANSWER_EXPIRED');
  assert.equal(f.row(b.id).status, 'ASKED');
});

// ───────── 조금 늦어요 ─────────

test('조금 늦어요: 3팀 뒤로 가고, 번호표 번호는 그대로, 다음 순번에게 자동으로 확인 요청', async t => {
  const f = await fixture(t);
  const [a, b] = await line(f, ['d-a', 'd-b', 'd-c', 'd-d', 'd-e']);   // 줄: 1 2 3 4 5

  await f.owner(f.ownerA, a.id, 'ask');
  const r = await f.answer(a.token, a.id, 'delay');
  assert.equal(r.status, 200);
  assert.equal(r.data.waiting.status, 'WAITING');
  assert.equal(r.data.waiting.ticketNo, 1);          // 번호표는 바뀌지 않음
  assert.equal(r.data.waiting.postponed, true);
  assert.equal(r.data.waiting.aheadCount, 3);        // 2(확인 요청 중), 3, 4가 앞에
  assert.deepEqual(order(f), [2, 3, 4, 1, 5]);
  assert.equal(r.data.nextAsked.id, b.id);
  assert.equal(f.row(b.id).status, 'ASKED');
});

test('조금 늦어요: 뒤에 3팀이 안 되면 맨 뒤로, 뒤에 아무도 없으면 409 NOTHING_BEHIND', async t => {
  const f = await fixture(t);
  const [a, b] = await line(f, ['short-a', 'short-b']);

  await f.owner(f.ownerA, a.id, 'ask');
  await f.answer(a.token, a.id, 'delay');
  assert.deepEqual(order(f), [2, 1]);

  // 이제 2번(b)이 확인 요청을 받았고, b 뒤에는 이미 미룬 a 한 팀이 있음 → b는 미룰 수 있음
  // a를 혼자 남기기 위해 b를 입장시킨 뒤, a에게 다시 요청
  await f.answer(b.token, b.id, 'confirm');
  await f.owner(f.ownerA, b.id, 'seat');
  const c = (await line(f, ['alone']))[0];
  await f.cancel(c.token, c.id);                     // 뒤에 아무도 없게
  await f.owner(f.ownerA, a.id, 'ask');
  f.db.prepare('UPDATE waitings SET postponed = 0 WHERE id = ?').run(a.id); // "1번만" 규칙과 분리해서 확인
  const none = await f.answer(a.token, a.id, 'delay');
  assert.equal(none.status, 409);
  assert.equal(none.data.code, 'NOTHING_BEHIND');
  assert.equal(f.row(a.id).status, 'ASKED');
});

test('조금 늦어요: 웨이팅당 1번만 (두 번째는 409 ALREADY_POSTPONED)', async t => {
  const f = await fixture(t);
  const [a, b, c] = await line(f, ['once-a', 'once-b', 'once-c']);

  await f.owner(f.ownerA, a.id, 'ask');
  await f.answer(a.token, a.id, 'delay');            // 줄: 2 3 1 (2는 자동 확인 요청)
  await f.answer(b.token, b.id, 'confirm');
  await f.owner(f.ownerA, b.id, 'seat');
  await f.owner(f.ownerA, c.id, 'ask');
  await f.answer(c.token, c.id, 'confirm');
  await f.owner(f.ownerA, c.id, 'seat');
  await line(f, ['once-d']);                         // a 뒤에 1팀
  await f.owner(f.ownerA, a.id, 'ask');

  const again = await f.answer(a.token, a.id, 'delay');
  assert.equal(again.status, 409);
  assert.equal(again.data.code, 'ALREADY_POSTPONED');
});

// ───────── 응답 없음 ─────────

test('응답 없음: 5분 전에는 409, 5분 후 처음이면 3팀 뒤로 미루고 다음 순번에게 확인 요청', async t => {
  const f = await fixture(t);
  const [a, b] = await line(f, ['nr-a', 'nr-b', 'nr-c', 'nr-d', 'nr-e']);

  await f.owner(f.ownerA, a.id, 'ask');
  f.clock.advance(4);
  const early = await f.owner(f.ownerA, a.id, 'no-response');
  assert.equal(early.status, 409);
  assert.equal(early.data.code, 'ANSWER_NOT_EXPIRED');

  f.clock.advance(1);
  const r = await f.owner(f.ownerA, a.id, 'no-response');
  assert.equal(r.status, 200);
  assert.equal(r.data.cancelled, false);
  assert.equal(r.data.waiting.status, 'WAITING');
  assert.deepEqual(order(f), [2, 3, 4, 1, 5]);
  assert.equal(r.data.nextAsked.id, b.id);
  // 미뤄진 손님이 예전 요청에 뒤늦게 "갈게요"를 눌러도 반영되지 않음
  assert.equal((await f.answer(a.token, a.id, 'confirm')).status, 409);
});

test('응답 없음 두 번째: 취소되지만 노쇼 제재는 없다 ("갈게요"라고 한 적이 없으므로)', async t => {
  const f = await fixture(t);
  const [a] = await line(f, ['nr2-a']);              // 혼자 대기

  await f.owner(f.ownerA, a.id, 'ask');
  f.clock.advance(5);
  const first = await f.owner(f.ownerA, a.id, 'no-response');
  assert.equal(first.data.cancelled, false);
  assert.equal(first.data.nextAsked.id, a.id);        // 뒤에 아무도 없어 바로 다시 확인 요청
  assert.equal(f.row(a.id).postponed, 1);

  f.clock.advance(5);
  const second = await f.owner(f.ownerA, a.id, 'no-response');
  assert.equal(second.status, 200);
  assert.equal(second.data.cancelled, true);
  assert.equal(f.row(a.id).status, 'CANCELLED');
  assert.equal(f.db.prepare('SELECT penalty_until FROM users WHERE id = ?').get(a.userId).penalty_until, null);
  assert.equal(f.count(`SELECT COUNT(*) AS n FROM waiting_logs WHERE action = 'NO_RESPONSE_CANCEL'`), 1);
});

test('권한, 상태: 응답 없음 처리는 그 매장 사장님만, ASKED일 때만', async t => {
  const f = await fixture(t);
  const [a] = await line(f, ['nr-perm']);
  assert.equal((await f.owner(f.ownerA, a.id, 'no-response')).status, 409);   // WAITING
  await f.owner(f.ownerA, a.id, 'ask');
  f.clock.advance(5);
  assert.equal((await f.owner(f.ownerB, a.id, 'no-response')).status, 403);
  assert.equal((await f.owner(a.token, a.id, 'no-response')).status, 403);
  assert.equal(f.row(a.id).status, 'ASKED');
});

test('트랜잭션: 조금 늦어요 처리 중 다음 순번 확인 요청이 실패하면 미루기까지 되돌린다', async t => {
  const f = await fixture(t);
  const [a, b] = await line(f, ['tx-d-a', 'tx-d-b']);
  await f.owner(f.ownerA, a.id, 'ask');
  f.db.exec(`CREATE TRIGGER fail_auto_ask BEFORE INSERT ON waiting_logs WHEN NEW.action = 'AUTO_ASK'
             BEGIN SELECT RAISE(ABORT, 'forced failure'); END;`);

  const r = await f.answer(a.token, a.id, 'delay');
  assert.equal(r.status, 500);
  const row = f.row(a.id);
  assert.equal(row.status, 'ASKED');
  assert.equal(row.postponed, 0);
  assert.deepEqual(order(f), [1, 2]);
  assert.equal(f.row(b.id).status, 'WAITING');
});

// ───────── 예전 DB 변환 ─────────

test('출발 확인 단계가 없던 예전 DB(CALLED)도 열 때 새 구조로 바뀌고 데이터는 유지된다', t => {
  const dir = mkdtempSync(join(tmpdir(), 'waiting-migrate2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'old.sqlite');

  const old = new DatabaseSync(path);
  old.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, name TEXT, role TEXT, salt TEXT, password_hash TEXT, penalty_until TEXT, created_at TEXT);
    CREATE TABLE stores (id INTEGER PRIMARY KEY, owner_id INTEGER, name TEXT, address TEXT, max_party INTEGER, is_accepting INTEGER, is_active INTEGER, created_at TEXT);
    CREATE TABLE waitings (id INTEGER PRIMARY KEY, store_id INTEGER, user_id INTEGER, service_date TEXT, ticket_no INTEGER, party_size INTEGER,
      status TEXT NOT NULL CHECK (status IN ('WAITING','CALLED','SEATED','CANCELLED','NO_SHOW')),
      created_at TEXT, called_at TEXT, finished_at TEXT);
    CREATE TABLE waiting_logs (id INTEGER PRIMARY KEY, waiting_id INTEGER, actor_id INTEGER, action TEXT, from_status TEXT, to_status TEXT, created_at TEXT);
    CREATE TABLE waiting_edits (id INTEGER PRIMARY KEY, waiting_id INTEGER, actor_id INTEGER, field TEXT, old_value TEXT, new_value TEXT, created_at TEXT);
    INSERT INTO users VALUES (1, 'o@o.o', 'o', 'OWNER', 's', 'h', NULL, 'x'), (2, 'c@c.c', 'c', 'CUSTOMER', 's', 'h', NULL, 'x');
    INSERT INTO stores VALUES (1, 1, '옛 매장', '주소', 4, 1, 1, 'x');
    INSERT INTO waitings VALUES (1, 1, 2, '2026-12-01', 7, 2, 'CALLED', 'x', '2026-12-01T03:00:00Z', NULL);
    INSERT INTO waiting_logs VALUES (1, 1, 1, 'CALL', 'WAITING', 'CALLED', 'x');
    INSERT INTO waiting_edits VALUES (1, 1, 2, 'party_size', '1', '2', 'x');`);
  old.close();

  const db = openDb(path);
  const w = db.prepare('SELECT * FROM waitings WHERE id = 1').get();
  assert.equal(w.status, 'COMING');
  assert.equal(w.ticket_no, 7);
  assert.equal(w.queue_pos, 7);
  assert.equal(w.coming_at, '2026-12-01T03:00:00Z');
  const log = db.prepare('SELECT * FROM waiting_logs WHERE id = 1').get();
  assert.deepEqual([log.action, log.to_status], ['ASK', 'COMING']);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM waiting_edits').get().n, 1);   // 다른 표는 그대로
  // 새 제약이 적용됐는지: 예전 상태 값은 더 이상 들어가지 않음
  assert.throws(() => db.prepare(`UPDATE waitings SET status = 'CALLED' WHERE id = 1`).run(), /CHECK/);
  db.close();
});
