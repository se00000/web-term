/** 로그인, 가입 화면 왼쪽 소개 영역 (PC에서만 보임) */
const COPY = {
  customer: {
    title: <>줄 서지 말고,<br />번호표만 받아두세요</>,
    points: ['가고 싶은 식당에 원격으로 줄서기', '내 앞 대기 팀 수를 실시간으로 확인', '차례가 되면 "지금 갈게요"로 응답'],
    art: '🎫',
  },
  owner: {
    title: <>매장 앞 줄,<br />이제 화면 하나로 관리하세요</>,
    points: ['선착순 대기열을 한눈에', '출발 확인한 손님만 자리 준비', '노쇼 시 다음 손님에게 자동 확인 요청'],
    art: '🧾',
  },
};

export default function AuthAside({ type }) {
  const c = COPY[type];
  return (
    <aside className={`auth-aside auth-aside-${type}`} aria-hidden="true">
      <span className="auth-aside-art">{c.art}</span>
      <p className="auth-aside-title">{c.title}</p>
      <ul>{c.points.map(p => <li key={p}>{p}</li>)}</ul>
    </aside>
  );
}
