import { useEffect, useState } from 'react';
import { api, formatTime, STATUS_LABEL, ACTIVE_STATUSES, timeLeft } from '../api.js';
import { useNow, usePolling } from '../hooks.js';

// 버튼 활성화는 화면 안내용입니다. 시간 조건(5분, 10분)의 최종 검사는 서버가 합니다.

export default function OwnerPage() {
  const { data: stores, error, reload: reloadStores } = usePolling(() => api('/owner/stores'), 0);
  const [selectedId, setSelectedId] = useState(null);
  const [showCreate, setShowCreate] = useState(false);

  useEffect(() => {
    if (stores?.length && !stores.some(s => s.id === selectedId)) setSelectedId(stores[0].id);
  }, [stores, selectedId]);

  const store = stores?.find(s => s.id === selectedId);

  return (
    <section>
      <div className="row-between">
        <h1>매장 관리</h1>
        <button onClick={() => setShowCreate(v => !v)}>{showCreate ? '닫기' : '+ 매장 등록'}</button>
      </div>
      {error && <p className="error">{error.message}</p>}
      {showCreate && <StoreForm onSaved={async s => { setShowCreate(false); await reloadStores(); setSelectedId(s.id); }} />}

      {stores?.length === 0 && !showCreate && <div className="card muted">관리 중인 매장이 없습니다. 매장을 등록해주세요.</div>}
      {stores?.length > 1 && (
        <div className="tabs">
          {stores.map(s => (
            <button key={s.id} className={s.id === selectedId ? 'tab active' : 'tab'} onClick={() => setSelectedId(s.id)}>{s.name}</button>
          ))}
        </div>
      )}
      {store && <StoreDashboard key={store.id} store={store} onStoreChanged={reloadStores} />}
    </section>
  );
}

function StoreDashboard({ store, onStoreChanged }) {
  const { data: waitings, error, reload } = usePolling(() => api(`/owner/stores/${store.id}/waitings`), 5000, [store.id]);
  const [message, setMessage] = useState(null);
  const [pending, setPending] = useState(null);
  const [editing, setEditing] = useState(false);
  const now = useNow();

  async function run(key, fn, success) {
    setPending(key);
    setMessage(null);
    try {
      const r = await fn();
      setMessage({ type: 'ok', text: typeof success === 'function' ? success(r) : success });
    } catch (err) {
      setMessage({ type: 'error', text: err.message });
    } finally {
      setPending(null);
      await Promise.all([reload(), onStoreChanged()]);
    }
  }

  const nextText = r => (r.nextAsked ? ` 다음 순번 ${r.nextAsked.ticketNo}번에게 출발 확인을 요청했습니다.` : '');
  const act = (w, action) => run(`${w.id}-${action}`,
    () => api(`/owner/waitings/${w.id}/${action}`, { method: 'POST', body: {} }),
    r => {
      if (action === 'ask') return `${w.ticketNo}번 손님에게 출발 확인을 요청했습니다. 손님이 "갈게요"를 누르면 준비하세요.`;
      if (action === 'seat') return `${w.ticketNo}번 입장 처리했습니다.`;
      if (action === 'no-response') {
        return (r.cancelled
          ? `${w.ticketNo}번: 두 번째 응답이 없어 취소했습니다. (노쇼 제재 없음)`
          : `${w.ticketNo}번: 응답이 없어 3팀 뒤로 미뤘습니다.`) + nextText(r);
      }
      return `${w.ticketNo}번 노쇼 처리했습니다.${r.penaltyUntil ? ' (노쇼 누적으로 이용 제한)' : ''}` + nextText(r);
    });

  const toggleAccepting = () => run('toggle',
    () => api(`/owner/stores/${store.id}`, { method: 'PATCH', body: { isAccepting: !store.isAccepting } }),
    store.isAccepting ? '접수를 마감했습니다.' : '접수를 시작했습니다.');

  const closeDay = () => {
    if (!window.confirm('영업을 종료할까요? 접수가 마감되고, 남은 웨이팅이 모두 취소됩니다.')) return;
    run('close', () => api(`/owner/stores/${store.id}/close-day`, { method: 'POST', body: {} }),
      r => `영업 종료: 남은 웨이팅 ${r.closedCount}건을 종료했습니다.`);
  };

  const deactivate = () => {
    if (!window.confirm(`'${store.name}' 매장을 닫을까요? 손님 목록에서 사라집니다. (기록은 보존됩니다)`)) return;
    run('delete', () => api(`/owner/stores/${store.id}`, { method: 'DELETE' }), '매장을 닫았습니다.');
  };

  const active = waitings?.filter(w => ACTIVE_STATUSES.includes(w.status)) ?? [];
  const done = waitings?.filter(w => !ACTIVE_STATUSES.includes(w.status)) ?? [];
  const firstWaitingId = active.find(w => w.status === 'WAITING')?.id;
  const count = status => active.filter(w => w.status === status).length;

  return (
    <>
      <div className="card">
        <div className="row-between">
          <div>
            <h2>{store.name}</h2>
            <p className="muted small">{store.category} | {store.sido} {store.district} | {store.address} | 최대 {store.maxParty}명</p>
          </div>
          <span className={store.isAccepting ? 'badge ok' : 'badge off'}>{store.isAccepting ? '접수 중' : '접수 마감'}</span>
        </div>
        <div className="button-row">
          <button onClick={toggleAccepting} disabled={pending === 'toggle'}>{store.isAccepting ? '접수 마감' : '접수 시작'}</button>
          <button onClick={closeDay} disabled={pending === 'close'}>영업 종료</button>
          <button onClick={() => setEditing(v => !v)}>{editing ? '수정 닫기' : '정보 수정'}</button>
          <button className="danger ghost" onClick={deactivate} disabled={pending === 'delete'}>매장 닫기</button>
        </div>
        {editing && <StoreForm store={store} onSaved={async () => { setEditing(false); await onStoreChanged(); }} />}
      </div>

      {message && <div className={message.type === 'ok' ? 'alert ok' : 'alert'}>{message.text}</div>}
      {error && <p className="error">{error.message}</p>}

      {/* PC: 왼쪽 대기열, 오른쪽 오늘 현황, 처리 완료 / 모바일: 위아래로 */}
      <div className="owner-columns">
      <div className="card queue-card">
        <h2>대기 중 <span className="muted">({active.length}팀)</span></h2>
        {active.length === 0 && <p className="muted">대기 중인 손님이 없습니다.</p>}
        <ul className="queue">
          {active.map(w => {
            const answerLeft = timeLeft(w.answerBy, now);   // ASKED: 손님 응답 남은 시간
            const arriveLeft = timeLeft(w.arriveBy, now);   // COMING: 도착 기준까지 남은 시간
            return (
              <li key={w.id} className={`queue-item status-${w.status.toLowerCase()}`}>
                <div className="queue-no">{w.ticketNo}</div>
                <div className="queue-info">
                  <strong>{w.customerName}</strong> | {w.partySize}명
                  {w.status === 'COMING' && <span className="prep-badge">준비하세요</span>}
                  {w.postponed && w.status === 'WAITING' && <span className="badge">미룸 1회</span>}
                  <p className="muted small">
                    {w.status === 'WAITING' && <>대기 중 | 등록 {formatTime(w.createdAt)}</>}
                    {w.status === 'ASKED' && (answerLeft
                      ? <>손님 응답 기다리는 중 (남은 {answerLeft})</>
                      : <>응답 없음 (5분 지남)</>)}
                    {w.status === 'COMING' && (arriveLeft
                      ? <>손님이 오는 중 | {formatTime(w.arriveBy)}까지 도착 (남은 {arriveLeft})</>
                      : <>도착 기준 시간 지남</>)}
                  </p>
                </div>
                <div className="queue-actions">
                  {w.status === 'WAITING' && (
                    <button className="primary" onClick={() => act(w, 'ask')}
                      disabled={pending === `${w.id}-ask` || w.id !== firstWaitingId}
                      title={w.id !== firstWaitingId ? '선착순: 맨 앞 순번부터 요청할 수 있습니다' : ''}>출발 확인 요청</button>
                  )}
                  {w.status === 'ASKED' && (
                    <button onClick={() => act(w, 'no-response')} disabled={pending === `${w.id}-no-response`}
                      title={answerLeft ? '확인 요청 후 5분이 지나야 처리할 수 있습니다' : ''}>
                      {answerLeft ? `응답 없음 (${answerLeft} 후)` : '응답 없음 처리'}
                    </button>
                  )}
                  {w.status === 'COMING' && <>
                    <button className="primary" onClick={() => act(w, 'seat')} disabled={pending === `${w.id}-seat`}>입장</button>
                    <button className="danger" onClick={() => act(w, 'no-show')} disabled={pending === `${w.id}-no-show`}
                      title={arriveLeft ? '"갈게요" 후 10분이 지나야 노쇼 처리할 수 있습니다' : ''}>
                      {arriveLeft ? `노쇼 (${arriveLeft} 후)` : '노쇼'}
                    </button>
                  </>}
                </div>
              </li>
            );
          })}
        </ul>
      </div>

      <div className="owner-side">
        <div className="card">
          <h2>오늘 현황</h2>
          <dl className="owner-stats">
            <div><dt>대기</dt><dd>{count('WAITING')}</dd></div>
            <div><dt>응답 대기</dt><dd>{count('ASKED')}</dd></div>
            <div><dt>오는 중</dt><dd>{count('COMING')}</dd></div>
            <div><dt>입장</dt><dd>{done.filter(w => w.status === 'SEATED').length}</dd></div>
            <div><dt>노쇼</dt><dd>{done.filter(w => w.status === 'NO_SHOW').length}</dd></div>
          </dl>
        </div>
        <div className="card">
          <h2>오늘 처리 완료 <span className="muted">({done.length}건)</span></h2>
          {done.length === 0 && <p className="muted small">아직 처리한 웨이팅이 없습니다.</p>}
          <ul className="queue compact">
            {done.map(w => (
              <li key={w.id} className={`queue-item status-${w.status.toLowerCase()}`}>
                <div className="queue-no">{w.ticketNo}</div>
                <div className="queue-info">{w.customerName} | {w.partySize}명</div>
                <span className="badge">{STATUS_LABEL[w.status]} {formatTime(w.finishedAt)}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
      </div>
    </>
  );
}

function StoreForm({ store, onSaved }) {
  const [form, setForm] = useState({
    name: store?.name ?? '',
    address: store?.address ?? '',
    sido: store?.sido ?? '',
    district: store?.district ?? '',
    category: store?.category ?? '',
    maxParty: store?.maxParty ?? 4,
  });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const { data: catalog } = usePolling(() => api('/catalog'), 0);
  const set = key => e => setForm({ ...form, [key]: e.target.value });

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const body = {
        name: form.name, address: form.address,
        sido: form.sido, district: form.district, category: form.category,
        maxParty: Number(form.maxParty),
      };
      const saved = store
        ? await api(`/owner/stores/${store.id}`, { method: 'PATCH', body })
        : await api('/owner/stores', { method: 'POST', body });
      await onSaved(saved);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className={store ? 'subform' : 'card'} onSubmit={submit}>
      {!store && <h2>새 매장 등록</h2>}
      <label>매장 이름<input value={form.name} onChange={set('name')} maxLength={40} required /></label>
      <label>음식 종류
        <select value={form.category} onChange={set('category')} required>
          <option value="" disabled>선택하세요</option>
          {catalog?.categories.map(c => <option key={c.name} value={c.name}>{c.name}</option>)}
        </select>
      </label>
      <div className="form-row">
        <label>시/도
          <select value={form.sido} onChange={set('sido')} required>
            <option value="" disabled>선택</option>
            {catalog?.sidos.map(s => <option key={s.name} value={s.name}>{s.name}</option>)}
          </select>
        </label>
        <label>구/군<input value={form.district} onChange={set('district')} maxLength={20} placeholder="예: 덕진구" required /></label>
      </div>
      <label>상세 주소<input value={form.address} onChange={set('address')} maxLength={100} required /></label>
      <label>최대 인원 (1~20)<input type="number" min={1} max={20} value={form.maxParty} onChange={set('maxParty')} required /></label>
      {error && <p className="error">{error}</p>}
      <button className="primary" disabled={busy}>{busy ? '저장 중…' : '저장'}</button>
      {!store && <p className="muted small">등록 직후에는 접수 마감 상태입니다. '접수 시작'을 눌러 웨이팅을 받으세요.</p>}
    </form>
  );
}
