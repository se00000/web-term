import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, formatTime, STATUS_LABEL, ACTIVE_STATUSES as ACTIVE, timeLeft } from '../api.js';
import { useAuth } from '../auth.jsx';
import { useNow, usePolling } from '../hooks.js';
import { categoryIcon, coverStyle } from '../catalogIcons.js';

export default function MyWaitingPage() {
  const { user } = useAuth();
  const { data, error, loading, reload } = usePolling(() => api('/me/waiting'), 5000);
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [notice, setNotice] = useState('');
  const now = useNow();
  const w = data?.waiting;

  /** 출발 확인 요청에 응답: 'confirm'(지금 갈게요) / 'delay'(조금 늦어요) */
  async function answer(action) {
    if (action === 'delay' && !window.confirm('순서를 3팀 뒤로 미룰까요? 미루기는 한 번만 할 수 있어요.')) return;
    setBusy(true);
    setActionError('');
    setNotice('');
    try {
      await api(`/waitings/${w.id}/${action}`, { method: 'POST', body: {} });
      setNotice(action === 'confirm'
        ? '매장에 알렸어요. 이제 매장에서 자리를 준비해요.'
        : '순서를 뒤로 미뤘어요. 번호표 번호는 그대로예요.');
      await reload();
    } catch (err) {
      setActionError(err.message);
      await reload();
    } finally {
      setBusy(false);
    }
  }

  async function cancel() {
    if (!window.confirm('웨이팅을 취소할까요? 취소하면 순번이 사라집니다.')) return;
    setBusy(true);
    setActionError('');
    try {
      await api(`/waitings/${w.id}/cancel`, { method: 'POST', body: {} });
      await reload();
    } catch (err) {
      setActionError(err.message);
      await reload();
    } finally {
      setBusy(false);
    }
  }

  if (loading && !data) return <p className="muted center">불러오는 중…</p>;
  if (error) return <p className="error">{error.message}</p>;

  return (
    <div className="page">
      <h1 className="page-title">내 웨이팅</h1>
      {user.penaltyUntil && new Date(user.penaltyUntil) > new Date() && (
        <div className="alert">노쇼 누적으로 {new Date(user.penaltyUntil).toLocaleString('ko-KR')}까지 웨이팅을 등록할 수 없어요.</div>
      )}

      {!w && (
        <div className="empty">
          <span>🎫</span>
          <p>아직 웨이팅 내역이 없어요</p>
          <Link to="/" className="cta-button inline">매장 둘러보기</Link>
        </div>
      )}

      {w && (
        <div className="ticket-layout">
        <article className={`ticket status-${w.status.toLowerCase()}`}>
          <Link to={`/stores/${w.storeId}`} className="ticket-top" style={coverStyle(w.storeCategory)}>
            <span className="ticket-top-icon" aria-hidden="true">{categoryIcon(w.storeCategory)}</span>
            <span className="ticket-store">{w.storeName}</span>
            <span className="ticket-date">{w.serviceDate}</span>
          </Link>

          <div className="ticket-body">
            <span className="ticket-status">{STATUS_LABEL[w.status]}</span>
            <p className="ticket-label">내 번호</p>
            <div className="ticket-no">{w.ticketNo}</div>

            {w.status === 'WAITING' && (
              <>
                <QueueDots ahead={w.aheadCount} />
                <p className="ahead">
                  {w.aheadCount === 0 ? <>다음 차례예요! <br />곧 출발 확인 요청이 와요</> : <>내 앞에 <b>{w.aheadCount}팀</b> 남았어요</>}
                </p>
                {w.postponed && <p className="postponed-note">순서를 한 번 미뤘어요. 다음 요청에는 미룰 수 없어요.</p>}
              </>
            )}
            {w.status === 'ASKED' && (
              <AnswerBox waiting={w} left={timeLeft(w.answerBy, now)} busy={busy} onAnswer={answer} />
            )}
            {w.status === 'COMING' && (
              <p className="ahead called">
                <b>매장에서 자리를 준비하고 있어요!</b><br />
                <span>
                  {timeLeft(w.arriveBy, now)
                    ? <>{formatTime(w.arriveBy)}까지 도착해주세요 (남은 시간 {timeLeft(w.arriveBy, now)})</>
                    : '도착 시간이 지났어요. 서둘러 와주세요. 오지 않으면 노쇼로 처리될 수 있어요.'}
                </span>
              </p>
            )}
            {w.status === 'SEATED' && <p className="ahead">입장 완료! 맛있게 드세요 😋</p>}
          </div>

          <div className="ticket-cut" aria-hidden="true" />

          {editing && w.status === 'WAITING' && (
            <PartySizeEditor waiting={w}
              onDone={async message => { setEditing(false); setActionError(''); setNotice(message); await reload(); }}
              onCancel={() => setEditing(false)} />
          )}

          <dl className="ticket-facts">
            <div>
              <dt>인원</dt>
              <dd>
                {w.partySize}명
                {w.status === 'WAITING' && !editing && (
                  <button type="button" className="fact-edit" onClick={() => { setNotice(''); setEditing(true); }}>변경</button>
                )}
              </dd>
            </div>
            <div><dt>등록</dt><dd>{formatTime(w.createdAt)}</dd></div>
            <div><dt>{w.finishedAt ? '종료' : '상태'}</dt><dd>{w.finishedAt ? formatTime(w.finishedAt) : STATUS_LABEL[w.status]}</dd></div>
          </dl>

          <div className="ticket-actions">
            {ACTIVE.includes(w.status)
              ? <button type="button" className="text-danger" onClick={cancel} disabled={busy}>{busy ? '취소 중…' : '웨이팅 취소하기'}</button>
              : <Link to="/" className="cta-button">다른 매장 둘러보기</Link>}
            {actionError && <p className="error">{actionError}</p>}
            {notice && <p className="ok-note">{notice}</p>}
            <p className="refresh-note">5초마다 자동으로 새로고침돼요</p>
          </div>
        </article>
        <aside className="guide">
          <h2>이용 안내</h2>
          <ol>
            <li><b>차례가 되면 출발 확인 요청</b><span>매장이 앞 순번부터 "지금 올 수 있나요?"를 물어요. 이 화면은 5초마다 새로고침돼요.</span></li>
            <li><b>5분 안에 응답</b><span>"지금 갈게요"를 누르면 그때부터 매장이 자리를 준비해요. 응답이 없으면 순서가 뒤로 밀려요.</span></li>
            <li><b>늦을 것 같으면 미루기</b><span>"조금 늦어요"로 3팀 뒤로 미룰 수 있어요. 미루기는 한 번만 돼요.</span></li>
            <li><b>갈게요 후 10분 안에 도착</b><span>확인하고도 오지 않으면 노쇼예요. 최근 30일 노쇼 2회면 7일 동안 이용이 제한돼요.</span></li>
            <li><b>한 번에 한 곳만</b><span>다른 매장에 줄 서려면 지금 웨이팅을 먼저 취소해주세요.</span></li>
          </ol>
          <Link to={`/stores/${w.storeId}`} className="guide-link">매장 정보 보기</Link>
        </aside>
        </div>
      )}
    </div>
  );
}

/**
 * 인원 변경 (대기 중일 때만). 순번은 그대로 유지됩니다.
 * 저장 직전에 매장이 출발 확인을 요청하면 서버가 409로 거절하고, 그 이유를 보여줍니다.
 */
function PartySizeEditor({ waiting, onDone, onCancel }) {
  const max = waiting.storeMaxParty;
  const [size, setSize] = useState(waiting.partySize);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save() {
    if (size === waiting.partySize) { onCancel(); return; }
    setBusy(true);
    setError('');
    try {
      await api(`/waitings/${waiting.id}`, { method: 'PATCH', body: { partySize: size } });
      await onDone(`인원을 ${size}명으로 바꿨어요. 순번은 그대로예요.`);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  return (
    <div className="party-editor">
      <p className="party-editor-title">인원 변경 <span>최대 {max}명 | 순번은 그대로 유지돼요</span></p>
      <div className="party-editor-row">
        <div className="stepper" role="group" aria-label="인원">
          <button type="button" onClick={() => setSize(Math.max(1, size - 1))} disabled={size <= 1 || busy} aria-label="인원 줄이기">−</button>
          <span aria-live="polite"><b>{size}</b>명</span>
          <button type="button" onClick={() => setSize(Math.min(max, size + 1))} disabled={size >= max || busy} aria-label="인원 늘리기">+</button>
        </div>
        <button type="button" onClick={onCancel} disabled={busy}>취소</button>
        <button type="button" className="primary" onClick={save} disabled={busy}>{busy ? '저장 중…' : '저장'}</button>
      </div>
      {error && <p className="error">{error}</p>}
    </div>
  );
}

/**
 * 출발 확인 요청에 대한 응답 상자.
 * 미루기 버튼은 아직 미룬 적이 없고 뒤에 기다리는 팀이 있을 때만 보입니다. (최종 검사는 서버)
 */
function AnswerBox({ waiting, left, busy, onAnswer }) {
  const canDelay = !waiting.postponed && waiting.behindCount > 0;
  return (
    <div className="answer-box">
      <p className="answer-title">매장에서 출발 확인을 요청했어요</p>
      {left
        ? <p className="answer-sub">지금 올 수 있다면 <b>{left}</b> 안에 알려주세요. 확인한 손님 자리만 준비해요.</p>
        : <p className="answer-sub expired">응답 시간이 지났어요. 매장에서 순서를 조정할 거예요.</p>}
      <div className="answer-actions">
        <button type="button" className="cta-button" onClick={() => onAnswer('confirm')} disabled={busy || !left}>지금 갈게요</button>
        {canDelay && (
          <button type="button" className="ghost-button" onClick={() => onAnswer('delay')} disabled={busy || !left}>조금 늦어요 (3팀 뒤로)</button>
        )}
      </div>
      {!canDelay && (
        <p className="answer-note">{waiting.postponed ? '이미 한 번 미뤄서 더 미룰 수 없어요.' : '뒤에 기다리는 팀이 없어 미룰 수 없어요.'}</p>
      )}
    </div>
  );
}

/** 내 앞 대기 팀을 점으로 표시 (최대 8개, 넘으면 +N) */
function QueueDots({ ahead }) {
  const shown = Math.min(ahead, 8);
  return (
    <div className="queue-dots" aria-hidden="true">
      <span className="door">입구</span>
      {Array.from({ length: shown }, (_, i) => <i key={i} />)}
      {ahead > shown && <span className="more">+{ahead - shown}</span>}
      <i className="me">나</i>
    </div>
  );
}
