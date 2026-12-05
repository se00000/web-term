// 진짜 동시성 테스트: 서버 프로세스 4개가 같은 SQLite 파일을 공유합니다.
//
// 기존 waiting.test.js의 "20명 동시 등록"은 서버가 한 프로세스라 요청이 사실상 하나씩 처리됩니다.
// 여기서는 프로세스를 여러 개 띄워 요청이 실제로 겹치게 만들고,
// 선착순 순번, 1인 1웨이팅, 상태 조건이 DB 수준에서 지켜지는지 확인합니다.
//
// 보호 장치: BEGIN IMMEDIATE(쓰기 잠금을 먼저 잡고 검사→저장), busy_timeout(잠금 대기),
//            UNIQUE(store, date, ticket_no)와 부분 유니크 인덱스(1인 1웨이팅, 최종 방어선).
// 한계: 여러 번 반복해 통과해도 "경쟁이 절대 없다"는 증명은 아닙니다(보고서에 함께 적을 것).
import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.js';
import { hashPassword } from '../src/auth.js';

const WORKERS = 4;
const CUSTOMERS = 40;
const ROUNDS = 5;
const PASSWORD = 'race-password-1';

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'waiting-race-'));
  const path = join(dir, 'shared.sqlite');
  const secret = randomBytes(48).toString('hex');
  const db = openDb(path);
  const children = [];

  t.after(async () => {
    for (const p of children) {
      if (p.exitCode === null) { p.send('stop'); await new Promise(r => p.once('exit', r)); }
    }
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 준비 데이터: 사장님 1명 + 매장 1개(접수 중, 최대 6명) + 손님 40명. 해시는 한 번만 계산해 재사용(속도용)
  const { salt, hash } = hashPassword(PASSWORD);
  const at = new Date().toISOString();
  const addUser = db.prepare(`INSERT INTO users (email, name, role, salt, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)`);
  addUser.run('owner@race.test', '사장', 'OWNER', salt, hash, at);
  for (let i = 0; i < CUSTOMERS; i++) addUser.run(`c${i}@race.test`, `손님${i}`, 'CUSTOMER', salt, hash, at);
  db.prepare(`INSERT INTO stores (id, owner_id, name, address, max_party, is_accepting, created_at)
              VALUES (1, 1, '경쟁매장', '주소', 6, 1, ?)`).run(at);

  const worker = () => new Promise((resolve, reject) => {
    const p = fork(fileURLToPath(new URL('./server-worker.js', import.meta.url)), [path, secret], { silent: true });
    children.push(p);
    p.once('message', m => resolve(`http://127.0.0.1:${m.port}`));
    p.once('error', reject);
    p.once('exit', code => reject(new Error(`서버 프로세스 종료: ${code}`)));
  });
  const servers = await Promise.all(Array.from({ length: WORKERS }, worker));

  const req = async (base, path, { token, method = 'POST', body } = {}) => {
    const r = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, data: await r.json() };
  };
  const login = async (type, email) =>
    (await req(servers[0], `/api/auth/${type}/login`, { body: { email, password: PASSWORD } })).data.accessToken;

  const customerTokens = [];
  for (let i = 0; i < CUSTOMERS; i++) customerTokens.push(await login('customer', `c${i}@race.test`));
  const ownerToken = await login('owner', 'owner@race.test');

  const reset = () => db.exec('DELETE FROM waiting_edits; DELETE FROM waiting_logs; DELETE FROM waitings;');
  const count = (sql, ...p) => db.prepare(sql).get(...p).n;
  // i번째 요청은 i % 4 번째 서버로 보냄 → 서로 다른 프로세스에서 동시에 처리
  const on = i => servers[i % WORKERS];

  return { db, servers, req, customerTokens, ownerToken, reset, count, on };
}

test('동시성(프로세스 4개): 손님 40명이 동시에 등록해도 순번 1~40이 빠짐없이, 겹치지 않게 발급된다', { timeout: 120000 }, async t => {
  const s = await setup(t);

  for (let round = 0; round < ROUNDS; round++) {
    s.reset();
    const results = await Promise.all(s.customerTokens.map((token, i) =>
      s.req(s.on(i), '/api/stores/1/waitings', { token, body: { partySize: 2 } })));

    const failed = results.filter(r => r.status !== 201);
    assert.equal(failed.length, 0, `${round + 1}회차 실패 응답: ${JSON.stringify(failed.slice(0, 3))}`);

    const tickets = results.map(r => r.data.ticketNo).sort((a, b) => a - b);
    assert.deepEqual(tickets, Array.from({ length: CUSTOMERS }, (_, i) => i + 1), `${round + 1}회차 순번`);
    assert.equal(s.count('SELECT COUNT(*) AS n FROM waitings'), CUSTOMERS);
    assert.equal(s.count('SELECT COUNT(DISTINCT ticket_no) AS n FROM waitings'), CUSTOMERS);
    assert.equal(s.count(`SELECT COUNT(*) AS n FROM waiting_logs WHERE action = 'REGISTER'`), CUSTOMERS); // 이력도 정확히 1건씩
  }
});

test('동시성(프로세스 4개): 같은 손님이 서로 다른 서버로 등록을 8번 동시에 보내도 1건만 저장된다', { timeout: 120000 }, async t => {
  const s = await setup(t);
  const token = s.customerTokens[0];

  for (let round = 0; round < ROUNDS; round++) {
    s.reset();
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      s.req(s.on(i), '/api/stores/1/waitings', { token, body: { partySize: 2 } })));

    assert.equal(results.filter(r => r.status === 201).length, 1, `${round + 1}회차: ${JSON.stringify(results.map(r => r.status))}`);
    assert.ok(results.filter(r => r.status !== 201).every(r => r.status === 409 && r.data.code === 'ALREADY_WAITING'));
    assert.equal(s.count('SELECT COUNT(*) AS n FROM waitings'), 1);
  }
});

test('동시성(프로세스 4개): 사장님 출발 확인 요청과 손님 인원 변경이 겹쳐도 둘 다 반영된 이상한 상태가 생기지 않는다', { timeout: 120000 }, async t => {
  const s = await setup(t);
  const customer = s.customerTokens[0];
  const outcomes = { changeFirst: 0, callFirst: 0 };

  for (let round = 0; round < ROUNDS * 4; round++) {
    s.reset();
    const w = (await s.req(s.on(0), '/api/stores/1/waitings', { token: customer, body: { partySize: 2 } })).data;

    const [call, change] = await Promise.all([
      s.req(s.on(round), `/api/owner/waitings/${w.id}/ask`, { token: s.ownerToken, body: {} }),
      s.req(s.on(round + 1), `/api/waitings/${w.id}`, { token: customer, method: 'PATCH', body: { partySize: 5 } }),
    ]);
    const row = s.db.prepare('SELECT status, party_size FROM waitings WHERE id = ?').get(w.id);

    assert.equal(call.status, 200, '출발 확인 요청은 항상 성공해야 함');
    assert.equal(row.status, 'ASKED');
    if (change.status === 200) {
      // 인원 변경이 먼저 끝난 경우: 5명으로 바뀐 뒤 확인 요청됨
      outcomes.changeFirst++;
      assert.equal(row.party_size, 5);
      assert.equal(s.count('SELECT COUNT(*) AS n FROM waiting_edits'), 1);
    } else {
      // 확인 요청이 먼저 끝난 경우: 변경은 거절되고 인원, 이력 모두 그대로
      outcomes.callFirst++;
      assert.equal(change.status, 409, JSON.stringify(change));
      assert.equal(row.party_size, 2);
      assert.equal(s.count('SELECT COUNT(*) AS n FROM waiting_edits'), 0);
    }
  }
  t.diagnostic(`인원 변경 먼저 ${outcomes.changeFirst}회 / 확인 요청 먼저 ${outcomes.callFirst}회`);
});

test('동시성(프로세스 4개): 같은 손님에게 서버 4곳에서 동시에 출발 확인을 요청해도 한 번만 요청된다', { timeout: 120000 }, async t => {
  const s = await setup(t);

  for (let round = 0; round < ROUNDS * 2; round++) {
    s.reset();
    const w = (await s.req(s.on(0), '/api/stores/1/waitings', { token: s.customerTokens[0], body: { partySize: 2 } })).data;
    const results = await Promise.all(Array.from({ length: 4 }, (_, i) =>
      s.req(s.on(i), `/api/owner/waitings/${w.id}/ask`, { token: s.ownerToken, body: {} })));

    assert.deepEqual(results.map(r => r.status).sort(), [200, 409, 409, 409], JSON.stringify(results.map(r => r.status)));
    assert.equal(s.count(`SELECT COUNT(*) AS n FROM waiting_logs WHERE action = 'ASK'`), 1); // 요청 이력도 1건
  }
});

test('동시성(프로세스 4개): 손님이 "갈게요"와 "늦어요"를 서로 다른 서버로 동시에 눌러도 하나만 반영된다', { timeout: 120000 }, async t => {
  const s = await setup(t);
  const [first, second] = s.customerTokens;
  const outcomes = { confirm: 0, delay: 0 };

  for (let round = 0; round < ROUNDS * 4; round++) {
    s.reset();
    const w = (await s.req(s.on(0), '/api/stores/1/waitings', { token: first, body: { partySize: 2 } })).data;
    await s.req(s.on(1), '/api/stores/1/waitings', { token: second, body: { partySize: 2 } }); // 뒤에 1팀 (미루기 가능)
    await s.req(s.on(2), `/api/owner/waitings/${w.id}/ask`, { token: s.ownerToken, body: {} });

    const [confirm, delay] = await Promise.all([
      s.req(s.on(round), `/api/waitings/${w.id}/confirm`, { token: first, body: {} }),
      s.req(s.on(round + 1), `/api/waitings/${w.id}/delay`, { token: first, body: {} }),
    ]);
    const row = s.db.prepare('SELECT status, postponed FROM waitings WHERE id = ?').get(w.id);

    assert.deepEqual([confirm.status, delay.status].sort(), [200, 409], JSON.stringify([confirm.data, delay.data]));
    if (confirm.status === 200) {
      outcomes.confirm++;
      assert.equal(row.status, 'COMING');
      assert.equal(row.postponed, 0);
    } else {
      outcomes.delay++;
      assert.equal(row.status, 'WAITING');
      assert.equal(row.postponed, 1);
    }
  }
  t.diagnostic(`갈게요 먼저 ${outcomes.confirm}회 / 늦어요 먼저 ${outcomes.delay}회`);
});
