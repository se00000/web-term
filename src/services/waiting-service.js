import { AppError, badInput, forbidden, invalidState, notFound } from '../errors.js';
import { addDays, addMinutes, iso, minutesSince, seoulDate } from '../time.js';
import { ACTIVE_STATUSES as ACTIVE } from '../db.js';

/**
 * 업무 규칙 상수. 보고서와 설계 문서의 규칙 표와 같은 값입니다.
 *
 * 흐름: WAITING → (사장님 출발 확인 요청) ASKED → (손님 "지금 갈게요") COMING → SEATED / NO_SHOW
 * 핵심 아이디어: 매장은 손님이 "갈게요"라고 확인한 뒤(COMING)에만 자리를 준비합니다.
 * 확인하지 않은 손님 때문에 미리 준비했다가 헛수고하는 일을 막기 위해서입니다.
 */
export const RULES = {
  ASK_TIMEOUT_MIN: 5,        // 출발 확인 요청에 응답할 수 있는 시간
  ARRIVAL_TIMEOUT_MIN: 10,   // "갈게요" 후 이 시간이 지나야 노쇼 처리 가능
  POSTPONE_TEAMS: 3,         // 미루기(늦어요, 응답 없음) 때 뒤로 보내는 팀 수
  NO_SHOW_LIMIT: 2,          // 최근 NO_SHOW_WINDOW_DAYS 안에 이 횟수가 되면
  NO_SHOW_WINDOW_DAYS: 30,
  PENALTY_DAYS: 7,           // 이 기간 동안 등록 금지
};

const deadline = (isoString, minutes) => (isoString ? iso(addMinutes(new Date(isoString), minutes)) : null);

export const toWaitingDto = w => w && ({
  id: w.id,
  storeId: w.store_id,
  storeName: w.store_name,
  storeCategory: w.store_category,
  storeMaxParty: w.store_max_party,
  userId: w.user_id,
  customerName: w.customer_name,
  serviceDate: w.service_date,
  ticketNo: w.ticket_no,
  partySize: w.party_size,
  status: w.status,
  postponed: Boolean(w.postponed),
  createdAt: w.created_at,
  askedAt: w.asked_at,
  comingAt: w.coming_at,
  finishedAt: w.finished_at,
  answerBy: w.status === 'ASKED' ? deadline(w.asked_at, RULES.ASK_TIMEOUT_MIN) : null,      // 손님 응답 마감
  arriveBy: w.status === 'COMING' ? deadline(w.coming_at, RULES.ARRIVAL_TIMEOUT_MIN) : null, // 도착 기준 시각
});

export function createWaitingService({ db, tx, now }) {
  const selectWaiting = `SELECT w.*, s.name AS store_name, s.category AS store_category, s.max_party AS store_max_party, u.name AS customer_name
                           FROM waitings w JOIN stores s ON s.id = w.store_id JOIN users u ON u.id = w.user_id`;
  const activeIn = `(${ACTIVE.map(s => `'${s}'`).join(',')})`;
  const getWaiting = id => db.prepare(`${selectWaiting} WHERE w.id = ?`).get(id);
  const getStore = id => db.prepare('SELECT * FROM stores WHERE id = ?').get(id);

  /** 줄 맨 앞의 대기 손님 (줄 순서 queue_pos 기준) */
  const firstInLine = (storeId, date) => db.prepare(
    `SELECT * FROM waitings WHERE store_id = ? AND service_date = ? AND status = 'WAITING'
      ORDER BY queue_pos LIMIT 1`).get(storeId, date);

  /**
   * 상태를 바꾸고 이력을 남깁니다.
   * WHERE에 현재 상태(from)를 함께 걸어서, 그 사이 상태가 바뀌었다면 아무 행도 바뀌지 않고 거절됩니다.
   */
  function transition(w, to, { actorId, action, at, set = {} }) {
    const cols = Object.keys(set);
    const r = db.prepare(
      `UPDATE waitings SET status = ?${cols.map(c => `, ${c} = ?`).join('')} WHERE id = ? AND status = ?`
    ).run(to, ...cols.map(c => set[c]), w.id, w.status);
    if (r.changes !== 1) throw invalidState();
    db.prepare(`INSERT INTO waiting_logs (waiting_id, actor_id, action, from_status, to_status, created_at)
                VALUES (?, ?, ?, ?, ?, ?)`).run(w.id, actorId, action, w.status, to, at);
  }

  function assertOwnStore(actor, storeId) {
    const store = getStore(storeId);
    if (!store) throw notFound('매장');
    if (actor.role !== 'OWNER' || store.owner_id !== actor.id) throw forbidden('이 매장의 사장님만 처리할 수 있습니다.');
    return store;
  }

  /** 사장님 작업 공통: 웨이팅 조회 → 매장 소유 확인 → 필요한 상태 확인 */
  function loadForOwner(actor, waitingId, expectedStatus) {
    const w = getWaiting(waitingId);
    if (!w) throw notFound('웨이팅');
    assertOwnStore(actor, w.store_id);
    if (w.status !== expectedStatus) throw invalidState();
    return w;
  }

  /** 손님 작업 공통: 웨이팅 조회 → 본인 확인 */
  function loadOwn(actor, waitingId, verb) {
    const w = getWaiting(waitingId);
    if (!w) throw notFound('웨이팅');
    if (w.user_id !== actor.id) throw forbidden(`본인 웨이팅만 ${verb} 수 있습니다.`);
    return w;
  }

  /** 내 앞에 있는 진행 중 팀 수 (확인 요청을 받았거나 오는 중인 팀도 내 앞) */
  function aheadOf(w) {
    if (w.status !== 'WAITING') return 0;
    return db.prepare(`SELECT COUNT(*) AS n FROM waitings WHERE store_id = ? AND service_date = ?
                         AND status IN ${activeIn} AND queue_pos < ?`).get(w.store_id, w.service_date, w.queue_pos).n;
  }

  /** 내 뒤에서 기다리는 팀 수 (미루기가 의미 있는지 판단) */
  function behindOf(w) {
    return db.prepare(`SELECT COUNT(*) AS n FROM waitings WHERE store_id = ? AND service_date = ?
                         AND status = 'WAITING' AND queue_pos > ? AND id <> ?`).get(w.store_id, w.service_date, w.queue_pos, w.id).n;
  }

  /**
   * 미룬 뒤의 줄 순서: 뒤에서 기다리는 팀 중 POSTPONE_TEAMS번째 팀 바로 뒤.
   * 뒤에 그만큼 팀이 없으면 맨 뒤로 갑니다. 번호표 번호(ticket_no)는 바뀌지 않습니다.
   */
  function postponedPos(w) {
    const behind = db.prepare(`SELECT queue_pos FROM waitings WHERE store_id = ? AND service_date = ?
                                 AND status = 'WAITING' AND queue_pos > ? AND id <> ?
                               ORDER BY queue_pos LIMIT ?`)
      .all(w.store_id, w.service_date, w.queue_pos, w.id, RULES.POSTPONE_TEAMS + 1).map(r => r.queue_pos);
    if (behind.length > RULES.POSTPONE_TEAMS) {
      return (behind[RULES.POSTPONE_TEAMS - 1] + behind[RULES.POSTPONE_TEAMS]) / 2;
    }
    const max = db.prepare('SELECT MAX(queue_pos) AS m FROM waitings WHERE store_id = ? AND service_date = ?')
      .get(w.store_id, w.service_date).m;
    return max + 1;
  }

  /** 줄 맨 앞의 대기 손님에게 자동으로 출발 확인을 요청합니다. (노쇼, 미루기 뒤에 같은 트랜잭션에서) */
  function askNext(storeId, date, actorId, at) {
    const next = firstInLine(storeId, date);
    if (!next) return null;
    transition(next, 'ASKED', { actorId, action: 'AUTO_ASK', at, set: { asked_at: at } });
    return toWaitingDto(getWaiting(next.id));
  }

  const withQueue = w => ({ ...toWaitingDto(w), aheadCount: aheadOf(w), behindCount: behindOf(w) });

  function assertCanAnswer(w, t) {
    if (w.status !== 'ASKED') throw invalidState('출발 확인 요청을 받은 상태가 아닙니다.');
    if (minutesSince(w.asked_at, t) >= RULES.ASK_TIMEOUT_MIN) {
      throw new AppError(409, 'ANSWER_EXPIRED', `응답 시간(${RULES.ASK_TIMEOUT_MIN}분)이 지났습니다. 매장에 문의해주세요.`);
    }
  }

  return {
    /** 손님: 웨이팅 등록 (선착순 순번 발급) */
    register(actor, storeId, partySize) {
      if (actor.role !== 'CUSTOMER') throw forbidden('손님 계정만 웨이팅을 등록할 수 있습니다.');
      return tx(() => {
        const t = now(), at = iso(t), today = seoulDate(t);

        const store = getStore(storeId);
        if (!store || !store.is_active) throw notFound('매장');
        if (!store.is_accepting) throw new AppError(409, 'NOT_ACCEPTING', '지금은 웨이팅을 받지 않는 매장입니다.');
        if (partySize > store.max_party) throw badInput(`이 매장은 최대 ${store.max_party}명까지 웨이팅할 수 있습니다.`);

        const user = db.prepare('SELECT penalty_until FROM users WHERE id = ?').get(actor.id);
        if (user.penalty_until && user.penalty_until > at) {
          throw new AppError(403, 'PENALTY_ACTIVE', '노쇼 누적으로 웨이팅 등록이 제한된 상태입니다.', { until: user.penalty_until });
        }

        const existing = db.prepare(`SELECT * FROM waitings WHERE user_id = ? AND status IN ${activeIn}`).get(actor.id);
        if (existing) {
          if (existing.service_date >= today) {
            throw new AppError(409, 'ALREADY_WAITING', '이미 진행 중인 웨이팅이 있습니다. 한 번에 한 곳만 웨이팅할 수 있습니다.');
          }
          // 지난 영업일에 정리되지 않은 웨이팅은 자동으로 만료 처리합니다.
          transition(existing, 'CANCELLED', { actorId: null, action: 'EXPIRE', at, set: { finished_at: at } });
        }

        const next = db.prepare(`SELECT COALESCE(MAX(ticket_no), 0) + 1 AS ticket, COALESCE(MAX(queue_pos), 0) + 1 AS pos
                                   FROM waitings WHERE store_id = ? AND service_date = ?`).get(storeId, today);
        const r = db.prepare(`INSERT INTO waitings (store_id, user_id, service_date, ticket_no, queue_pos, party_size, status, created_at)
                              VALUES (?, ?, ?, ?, ?, ?, 'WAITING', ?)`).run(storeId, actor.id, today, next.ticket, next.pos, partySize, at);
        db.prepare(`INSERT INTO waiting_logs (waiting_id, actor_id, action, from_status, to_status, created_at)
                    VALUES (?, ?, 'REGISTER', NULL, 'WAITING', ?)`).run(r.lastInsertRowid, actor.id, at);
        return withQueue(getWaiting(r.lastInsertRowid));
      });
    },

    /** 손님: 본인 웨이팅 취소 (진행 중 어느 단계에서든) */
    cancel(actor, waitingId) {
      return tx(() => {
        const w = loadOwn(actor, waitingId, '취소할');
        if (!ACTIVE.includes(w.status)) throw invalidState('이미 종료된 웨이팅입니다.');
        const at = iso(now());
        transition(w, 'CANCELLED', { actorId: actor.id, action: 'CANCEL', at, set: { finished_at: at } });
        return toWaitingDto(getWaiting(w.id));
      });
    },

    /**
     * 손님: 대기 중인 본인 웨이팅의 인원 변경.
     * WAITING에서만 가능합니다. 출발 확인 요청을 받은 뒤에는 매장이 준비를 시작할 수 있기 때문입니다.
     * 변경과 변경 이력 저장은 하나의 트랜잭션이고, 순번은 그대로입니다.
     */
    changePartySize(actor, waitingId, partySize) {
      return tx(() => {
        const w = loadOwn(actor, waitingId, '변경할');
        if (w.status !== 'WAITING') {
          throw invalidState(['ASKED', 'COMING'].includes(w.status)
            ? '출발 확인 요청을 받은 뒤에는 인원을 바꿀 수 없습니다. 매장에 직접 말씀해주세요.'
            : '이미 종료된 웨이팅입니다.');
        }
        const store = getStore(w.store_id);
        if (partySize > store.max_party) throw badInput(`이 매장은 최대 ${store.max_party}명까지 웨이팅할 수 있습니다.`);

        if (partySize !== w.party_size) {
          // 상태를 WHERE에 함께 걸어, 확인 직후 출발 확인 요청이 온 경우에는 바뀌지 않게 합니다.
          const r = db.prepare(`UPDATE waitings SET party_size = ? WHERE id = ? AND status = 'WAITING'`).run(partySize, w.id);
          if (r.changes !== 1) throw invalidState();
          db.prepare(`INSERT INTO waiting_edits (waiting_id, actor_id, field, old_value, new_value, created_at)
                      VALUES (?, ?, 'party_size', ?, ?, ?)`).run(w.id, actor.id, String(w.party_size), String(partySize), iso(now()));
        }
        return withQueue(getWaiting(w.id));
      });
    },

    /** 손님: 가장 최근 웨이팅 + 내 앞, 내 뒤 팀 수 */
    mine(actor) {
      const w = db.prepare(`${selectWaiting} WHERE w.user_id = ? ORDER BY w.id DESC LIMIT 1`).get(actor.id);
      return w ? withQueue(w) : null;
    },

    /** 사장님: 맨 앞 대기 손님에게 출발 확인 요청 */
    ask(actor, waitingId) {
      return tx(() => {
        const w = loadForOwner(actor, waitingId, 'WAITING');
        const t = now(), at = iso(t);
        if (w.service_date !== seoulDate(t)) throw invalidState('오늘 접수된 웨이팅이 아닙니다.');
        const first = firstInLine(w.store_id, w.service_date);
        if (first.id !== w.id) {
          throw new AppError(409, 'NOT_FIRST_IN_LINE', `선착순에 따라 ${first.ticket_no}번부터 출발 확인을 요청해야 합니다.`);
        }
        transition(w, 'ASKED', { actorId: actor.id, action: 'ASK', at, set: { asked_at: at } });
        return toWaitingDto(getWaiting(w.id));
      });
    },

    /** 손님: "지금 갈게요" (출발 확인 요청 후 5분 안). 이때부터 매장이 자리를 준비합니다. */
    confirm(actor, waitingId) {
      return tx(() => {
        const w = loadOwn(actor, waitingId, '응답할');
        const t = now(), at = iso(t);
        assertCanAnswer(w, t);
        transition(w, 'COMING', { actorId: actor.id, action: 'CONFIRM', at, set: { coming_at: at } });
        return toWaitingDto(getWaiting(w.id));
      });
    },

    /**
     * 손님: "조금 늦어요". 노쇼 대신 순서를 3팀 뒤로 미룹니다.
     * 웨이팅당 1번만, 뒤에 기다리는 팀이 있을 때만 가능합니다.
     * 미루기와 다음 순번 자동 확인 요청은 하나의 트랜잭션입니다.
     */
    delay(actor, waitingId) {
      return tx(() => {
        const w = loadOwn(actor, waitingId, '미룰');
        const t = now(), at = iso(t);
        assertCanAnswer(w, t);
        if (w.postponed) throw new AppError(409, 'ALREADY_POSTPONED', '순서 미루기는 한 번만 할 수 있습니다.');
        if (behindOf(w) === 0) throw new AppError(409, 'NOTHING_BEHIND', '뒤에 기다리는 팀이 없어 순서를 미룰 수 없습니다.');
        transition(w, 'WAITING', {
          actorId: actor.id, action: 'DELAY', at,
          set: { queue_pos: postponedPos(w), postponed: 1, asked_at: null },
        });
        const nextAsked = askNext(w.store_id, w.service_date, actor.id, at);
        return { waiting: withQueue(getWaiting(w.id)), nextAsked };
      });
    },

    /**
     * 사장님: 출발 확인 요청에 5분 동안 응답이 없을 때.
     * 처음이면 3팀 뒤로 미루고, 이미 한 번 미뤘으면 취소합니다(노쇼 제재 없음: "갈게요"라고 한 적이 없으므로).
     * 처리와 다음 순번 자동 확인 요청은 하나의 트랜잭션입니다.
     */
    noResponse(actor, waitingId) {
      return tx(() => {
        const w = loadForOwner(actor, waitingId, 'ASKED');
        const t = now(), at = iso(t);
        if (minutesSince(w.asked_at, t) < RULES.ASK_TIMEOUT_MIN) {
          throw new AppError(409, 'ANSWER_NOT_EXPIRED', `확인 요청 후 ${RULES.ASK_TIMEOUT_MIN}분이 지나야 응답 없음으로 처리할 수 있습니다.`);
        }
        const cancelled = Boolean(w.postponed);
        if (cancelled) {
          transition(w, 'CANCELLED', { actorId: actor.id, action: 'NO_RESPONSE_CANCEL', at, set: { finished_at: at } });
        } else {
          transition(w, 'WAITING', {
            actorId: actor.id, action: 'NO_RESPONSE', at,
            set: { queue_pos: postponedPos(w), postponed: 1, asked_at: null },
          });
        }
        const nextAsked = askNext(w.store_id, w.service_date, actor.id, at);
        return { waiting: toWaitingDto(getWaiting(w.id)), cancelled, nextAsked };
      });
    },

    /** 사장님: 입장 처리 (오는 중인 손님만) */
    seat(actor, waitingId) {
      return tx(() => {
        const w = loadForOwner(actor, waitingId, 'COMING');
        const at = iso(now());
        transition(w, 'SEATED', { actorId: actor.id, action: 'SEAT', at, set: { finished_at: at } });
        return toWaitingDto(getWaiting(w.id));
      });
    },

    /**
     * 사장님: 노쇼 처리. "갈게요"라고 확인하고도 10분 안에 오지 않은 손님만 대상입니다.
     * 아래 세 가지가 하나의 트랜잭션입니다.
     *  1) NO_SHOW로 변경  2) 노쇼 누적 시 이용 제한  3) 다음 순번에게 자동 출발 확인 요청
     */
    noShow(actor, waitingId) {
      return tx(() => {
        const w = loadForOwner(actor, waitingId, 'COMING');
        const t = now(), at = iso(t);
        if (minutesSince(w.coming_at, t) < RULES.ARRIVAL_TIMEOUT_MIN) {
          throw new AppError(409, 'ARRIVAL_NOT_EXPIRED', `출발 확인 후 ${RULES.ARRIVAL_TIMEOUT_MIN}분이 지나야 노쇼 처리할 수 있습니다.`);
        }
        transition(w, 'NO_SHOW', { actorId: actor.id, action: 'NO_SHOW', at, set: { finished_at: at } });

        const since = iso(addDays(t, -RULES.NO_SHOW_WINDOW_DAYS));
        const count = db.prepare(`SELECT COUNT(*) AS n FROM waitings
                                   WHERE user_id = ? AND status = 'NO_SHOW' AND finished_at >= ?`).get(w.user_id, since).n;
        let penaltyUntil = null;
        if (count >= RULES.NO_SHOW_LIMIT) {
          penaltyUntil = iso(addDays(t, RULES.PENALTY_DAYS));
          db.prepare('UPDATE users SET penalty_until = ? WHERE id = ?').run(penaltyUntil, w.user_id);
        }

        const nextAsked = askNext(w.store_id, w.service_date, actor.id, at);
        return { waiting: toWaitingDto(getWaiting(w.id)), noShowCount: count, penaltyUntil, nextAsked };
      });
    },

    /** 사장님: 영업 종료. 접수를 닫고 남은 웨이팅을 한 번에 종료합니다. */
    closeDay(actor, storeId) {
      return tx(() => {
        assertOwnStore(actor, storeId);
        const at = iso(now());
        db.prepare('UPDATE stores SET is_accepting = 0 WHERE id = ?').run(storeId);
        const active = db.prepare(`SELECT * FROM waitings WHERE store_id = ? AND status IN ${activeIn}`).all(storeId);
        for (const w of active) transition(w, 'CANCELLED', { actorId: actor.id, action: 'CLOSE', at, set: { finished_at: at } });
        return { closedCount: active.length };
      });
    },

    /** 사장님: 오늘 매장 웨이팅 목록 (줄 순서대로) */
    listForStore(actor, storeId) {
      assertOwnStore(actor, storeId);
      const rows = db.prepare(`${selectWaiting} WHERE w.store_id = ? AND w.service_date = ? ORDER BY w.queue_pos`)
        .all(storeId, seoulDate(now()));
      return rows.map(toWaitingDto);
    },

    history(actor, waitingId) {
      const w = getWaiting(waitingId);
      if (!w) throw notFound('웨이팅');
      const store = getStore(w.store_id);
      if (w.user_id !== actor.id && store.owner_id !== actor.id) throw forbidden();
      // 상태 변경 이력과 인원 변경 이력을 시간순으로 합쳐서 보여줍니다.
      const statusLogs = db.prepare(`SELECT action, from_status AS fromStatus, to_status AS toStatus, actor_id AS actorId, created_at AS createdAt
                                      FROM waiting_logs WHERE waiting_id = ? ORDER BY id`).all(w.id);
      const edits = db.prepare(`SELECT 'PARTY_SIZE' AS action, old_value AS oldValue, new_value AS newValue, actor_id AS actorId, created_at AS createdAt
                                 FROM waiting_edits WHERE waiting_id = ? ORDER BY id`).all(w.id);
      return [...statusLogs, ...edits].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },
  };
}
