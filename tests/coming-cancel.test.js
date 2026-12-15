import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.js';

test('COMING 상태 손님이 취소하면 CANCELLED로 남고, 노쇼 기록 없이 다시 등록할 수 있다', async t => {
  const f = await fixture(t);
  const c = await f.customer('취소손님');

  const reg = await f.register(c.token);
  const wid = reg.data.id;

  await f.bringIn(f.ownerA, c.token, wid);
  assert.equal(f.row(wid).status, 'COMING');

  const res = await f.cancel(c.token, wid);

  assert.equal(res.status, 200);

  assert.equal(f.row(wid).status, 'CANCELLED');

  const noShow = f.count("SELECT COUNT(*) AS n FROM waitings WHERE status = 'NO_SHOW'");
  assert.equal(noShow, 0);

  const again = await f.register(c.token);
  assert.equal(again.status, 201);
});