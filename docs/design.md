# 설계 문서 — 식당 원격 웨이팅

<!--
  작성 안내 (이 회색 주석은 GitHub 화면에는 보이지 않습니다)
  - ```mermaid 블록 안에 그림 코드를 적으면 GitHub에서 그림으로 보입니다.
  - 그림 확인: 코드를 https://mermaid.live 에 붙여 넣거나, 커밋, 푸시 후 GitHub에서 열기
-->

## 1. 서비스 한 줄 정의

> 손님은 식당에 가지 않고도 원격으로 웨이팅을 등록해 선착순 번호표를 받고,
> 사장님은 차례가 된 손님에게 출발 확인을 받은 뒤에만 자리를 준비해, 노쇼로 헛수고하는 일을 줄이는 식당 원격 웨이팅 서비스.

| 구분 | 내용 |
|---|---|
| 사용자 | 손님(CUSTOMER), 매장 사장님(OWNER) |
| 해결하는 문제 | 손님이 온다고 해서 미리 자리를 세팅해 두어도 노쇼가 나면 매장은 할 수 있는 게 없음. 또 손님은 줄을 서서 기다려야 함 |
| 핵심 흐름 | 매장 찾기 → 웨이팅 등록(순번 발급) → 출발 확인 요청 → 손님 "지금 갈게요" → 이때 자리 준비 → 입장 / 노쇼 |
| 핵심 규칙 | 선착순 순번은 겹치거나 빠지지 않음, 한 사람은 한 번에 한 곳만, 맨 앞 순번부터 출발 확인 요청, 5분 안에 응답, 늦으면 한 번만 3팀 뒤로 미루기, "갈게요"라고 확인하고 10분 안에 안 온 손님만 노쇼 제재 |

## 2. 상태전이도 (웨이팅)

<!--
  참고할 코드: src/services/waiting-service.js
  - transition(...) 을 부르는 곳마다 "어떤 상태 → 어떤 상태"인지 나옵니다.
  - register, cancel, ask, confirm, delay, noResponse, seat, noShow, closeDay, register 안의 EXPIRE
-->

```mermaid
stateDiagram-v2
    [*] --> WAITING: 등록 (손님)
    WAITING --> ASKED: 출발 확인 요청 (사장님, 맨 앞 순번만)
    WAITING --> ASKED: 자동 확인 요청 (앞 순번 노쇼, 미루기 처리 시)
    ASKED --> COMING: 지금 갈게요 (본인, 5분 안)
    ASKED --> WAITING: 조금 늦어요 (본인, 5분 안, 1번만, 3팀 뒤로)
    ASKED --> WAITING: 응답 없음 (사장님, 5분 지남, 처음이면 3팀 뒤로)
    ASKED --> CANCELLED: 응답 없음 두 번째 (사장님, 노쇼 제재 없음)
    COMING --> SEATED: 입장 (사장님)
    COMING --> NO_SHOW: 노쇼 처리 (사장님, 갈게요 후 10분)
    WAITING --> CANCELLED: 취소 (본인) / 영업 종료 (사장님) / 자동 만료 (시스템)
    ASKED --> CANCELLED: 취소 (본인) / 영업 종료 (사장님) / 자동 만료 (시스템)
    COMING --> CANCELLED: 취소 (본인) / 영업 종료 (사장님) / 자동 만료 (시스템)
    SEATED --> [*]
    NO_SHOW --> [*]
    CANCELLED --> [*]
```

| 상태 | 뜻 | 매장이 할 일 |
|---|---|---|
| WAITING | 줄 서서 기다리는 중 | 없음 |
| ASKED | 출발 확인을 요청함, 손님 응답 대기 (5분) | **아직 준비하지 않음** |
| COMING | 손님이 "지금 갈게요"를 누름 | **이때부터 자리 준비** |
| SEATED / NO_SHOW / CANCELLED | 끝 | |

**종료 상태:** SEATED(입장 완료), NO_SHOW(노쇼), CANCELLED(취소). 이 세 상태가 되면 더 이상 다른 상태로 바뀌지 않습니다.

## 3. ERD (데이터 모델)

<!--
  참고할 코드: src/db.js 의 CREATE TABLE 문
  - REFERENCES 가 있는 컬럼이 다른 테이블과의 관계(선)입니다.
  - 관계 기호:  ||--o{  = "하나 대 여러 개"
-->

```mermaid
erDiagram
    users ||--o{ waitings : "대기열 등록"
    stores ||--o{ waitings : "매장의 대기열"
    users ||--o{ stores : "소유한 가게"
    waitings ||--o{ waiting_logs : "상태 변경 이력"
    users |o--o{ waiting_logs : "처리한 사람 (NULL = 시스템)"
    waitings ||--o{ waiting_edits : "인원 변경 이력"
    users ||--o{ waiting_edits : "변경한 사람 (손님 본인)"

    stores {
      int id PK
      int owner_id FK "사장님 (users.id)"
      text name
      text sido "시, 도"
      text district "구, 군"
      text category "음식 종류"
      int max_party "최대 인원"
      int is_active "1 운영 중, 0 폐업"
      int is_accepting "접수 중 0/1"
    }
    users {
      int id PK
      text email
      text role
      text penalty_until
    }
    waitings {
      int id PK
      int store_id FK
      int user_id FK
      text service_date "영업일"
      int ticket_no "번호표, 같은 매장 같은 날 안에서 중복 없음, 바뀌지 않음"
      real queue_pos "줄 순서, 미루기로 바뀜"
      int party_size "인원"
      text status "WAITING/ASKED/COMING/SEATED/CANCELLED/NO_SHOW"
      int postponed "미루기 사용 0/1, 1번만"
      text asked_at "출발 확인 요청 시각, 5분 응답 기준"
      text coming_at "갈게요 누른 시각, 10분 노쇼 기준"
    }
    waiting_logs {
      int id PK
      int waiting_id FK
      int actor_id FK
      text action "ASK/CONFIRM/DELAY/NO_RESPONSE 등"
      text from_status
      text to_status
      text created_at
    }
    waiting_edits {
      int id PK
      int waiting_id FK
      int actor_id FK
      text old_value
      text new_value
      text created_at
    }
```

### 주요 제약 조건

| 제약 | 위치 | 막는 것 |
|---|---|---|
| `UNIQUE (store_id, service_date, ticket_no)` | waitings 테이블 | 같은 매장, 같은 날에 같은 순번이 두 번 발급되는 것 |
| `UNIQUE (email)`, 대소문자 무시 | users 테이블 | 같은 이메일로 두 번 가입하는 것 |
| 부분 UNIQUE 인덱스 `(user_id) WHERE status IN ('WAITING','ASKED','COMING')` | waitings 테이블 | 한 사람이 진행 중인 웨이팅을 두 개 가지는 것. 끝난 웨이팅은 제한 없음 |
| `CHECK (postponed IN (0,1))` | waitings 테이블 | 미루기 기록이 0, 1 외의 값이 되는 것 |

## 4. 행동별 실행 주체와 조건

| 행동 | 실행 주체 | 허용 상태 | 그 밖의 조건 | 거절 시 응답 |
|---|---|---|---|---|
| 등록 | 로그인한 손님 | (새로 만듦 → WAITING) | 매장이 운영 중이고 접수 중, 인원 1명~매장 최대, 진행 중인 웨이팅이 없음(전체 매장 통틀어 1개), 노쇼 제한 기간 아님. 지난 영업일에 남은 웨이팅은 이때 자동 만료 | 403 (사장님 계정 / `PENALTY_ACTIVE`), 404, 409 (`NOT_ACCEPTING` / `ALREADY_WAITING`), 400 |
| 인원 변경 | 본인 | WAITING | 인원 1명~매장 최대. 순번은 그대로 | 403, 409 (출발 확인 요청 이후 / 종료됨), 400 |
| 출발 확인 요청 | 그 매장 사장님 | WAITING | 오늘 접수분, 줄 맨 앞 | 403, 409 (`NOT_FIRST_IN_LINE` / 상태) |
| 지금 갈게요 | 본인 | ASKED | 요청 후 5분 안 | 403, 409 (`ANSWER_EXPIRED` / 상태) |
| 조금 늦어요 | 본인 | ASKED | 요청 후 5분 안, 미루기를 쓴 적 없음, 뒤에 기다리는 팀이 있음. 3팀 뒤로 가고 다음 순번에게 자동 확인 요청 (한 트랜잭션) | 403, 409 (`ANSWER_EXPIRED` / `ALREADY_POSTPONED` / `NOTHING_BEHIND`) |
| 응답 없음 처리 | 그 매장 사장님 | ASKED | 요청 후 5분 지남. 처음이면 3팀 뒤로, 이미 미뤘으면 취소(노쇼 제재 없음). 다음 순번 자동 확인 요청 (한 트랜잭션) | 403, 409 (`ANSWER_NOT_EXPIRED` / 상태) |
| 입장 | 그 매장 사장님 | COMING | 없음 | 403, 409 |
| 노쇼 처리 | 그 매장 사장님 | COMING | "갈게요" 후 10분 지남. ① NO_SHOW ② 최근 30일 노쇼 2회면 7일 제한 ③ 다음 순번 자동 확인 요청 (한 트랜잭션) | 403, 409 (`ARRIVAL_NOT_EXPIRED` / 상태) |
| 취소 | 본인 | WAITING, ASKED, COMING | 없음 | 403, 409 |
| 영업 종료 | 그 매장 사장님 | (매장의 WAITING, ASKED, COMING 전부) | 접수 마감과 일괄 취소 (한 트랜잭션) | 403, 404 |
| 매장 닫기(폐업) | 그 매장 사장님 | — | 진행 중 웨이팅이 없을 때만. 행을 지우지 않고 `is_active = 0` | 403, 409 (`HAS_ACTIVE_WAITINGS`) |

- 모든 행동은 서버가 **인증 → 권한(역할, 소유) → 상태, 조건 → 저장** 순서로 검사합니다. 화면에서 버튼을 숨기는 것은 안내일 뿐, 최종 검사는 서버가 합니다.
- 상태를 바꾸는 UPDATE문에는 항상 현재 상태를 조건으로 함께 걸어서(`WHERE id = ? AND status = ?`), 검사 직후 다른 요청이 먼저 상태를 바꾼 경우에는 바뀌지 않습니다.
- 없는 웨이팅, 매장 번호로 요청하면 404, 로그인하지 않았거나 토큰이 잘못되면 401입니다.

## 5. 주요 API

모든 API는 `/api` 아래에 있고, 요청, 응답은 JSON입니다. 로그인이 필요한 API는 `Authorization: Bearer <토큰>` 헤더를 보냅니다.
오류 응답은 항상 `{ "code": "...", "message": "..." }` 형식입니다.

#### 인증

| 메서드 | 경로 | 권한 | 요청 본문 | 성공 응답 | 주요 오류 |
|---|---|---|---|---|---|
| POST | `/api/auth/customer/signup` | 누구나 | `{ email, password, name }` | 201 사용자 정보 (role = CUSTOMER) | 400 입력 오류, 409 `EMAIL_TAKEN` |
| POST | `/api/auth/owner/signup` | 누구나 | `{ email, password, name }` | 201 사용자 정보 (role = OWNER) | 400, 409 `EMAIL_TAKEN` |
| POST | `/api/auth/customer/login` | 누구나 | `{ email, password }` | 200 `{ accessToken, user }` | 401 `INVALID_CREDENTIALS`, 403 `WRONG_ACCOUNT_TYPE` |
| POST | `/api/auth/owner/login` | 누구나 | `{ email, password }` | 200 `{ accessToken, user }` | 401, 403 `WRONG_ACCOUNT_TYPE` |
| GET | `/api/me` | 로그인 | — | 200 내 정보 | 401 |

#### 매장 찾기 (공개)

| 메서드 | 경로 | 권한 | 요청 본문 | 성공 응답 | 주요 오류 |
|---|---|---|---|---|---|
| GET | `/api/catalog` | 누구나 | — | 200 시, 도, 음식 종류 목록과 매장 수 | — |
| GET | `/api/stores?sido=&district=&category=&q=` | 누구나 | — (조건은 모두 선택) | 200 매장 목록 (대기 팀 수 포함) | 400 목록에 없는 값, 지원하지 않는 조건 |
| GET | `/api/stores/:id` | 누구나 | — | 200 매장 정보 | 404 |

#### 웨이팅 (손님)

| 메서드 | 경로 | 권한 | 요청 본문 | 성공 응답 | 주요 오류 |
|---|---|---|---|---|---|
| POST | `/api/stores/:id/waitings` | 손님 | `{ partySize }` | 201 웨이팅 (순번, 내 앞 팀 수) | 400, 403 `PENALTY_ACTIVE`, 404, 409 `NOT_ACCEPTING` / `ALREADY_WAITING` |
| GET | `/api/me/waiting` | 로그인 | — | 200 `{ waiting }` 가장 최근 웨이팅, 내 앞, 뒤 팀 수, 응답 마감(`answerBy`), 도착 기준(`arriveBy`) | 401 |
| PATCH | `/api/waitings/:id` | 본인 | `{ partySize }` | 200 바뀐 웨이팅 | 400, 403, 404, 409 |
| POST | `/api/waitings/:id/confirm` | 본인 | `{}` | 200 웨이팅 (COMING) | 403, 404, 409 `ANSWER_EXPIRED` / 상태 |
| POST | `/api/waitings/:id/delay` | 본인 | `{}` | 200 `{ waiting, nextAsked }` | 403, 404, 409 `ANSWER_EXPIRED` / `ALREADY_POSTPONED` / `NOTHING_BEHIND` |
| POST | `/api/waitings/:id/cancel` | 본인 | `{}` | 200 취소된 웨이팅 | 403, 404, 409 |
| GET | `/api/waitings/:id/history` | 본인, 그 매장 사장님 | — | 200 상태 변경, 인원 변경 이력 (시간순) | 403, 404 |

#### 매장 관리 (사장님)

| 메서드 | 경로 | 권한 | 요청 본문 | 성공 응답 | 주요 오류 |
|---|---|---|---|---|---|
| GET | `/api/owner/stores` | 사장님 | — | 200 내 매장 목록 | 403 |
| POST | `/api/owner/stores` | 사장님 | `{ name, address, sido, district, category, maxParty }` | 201 새 매장 (접수 마감 상태로 시작) | 400, 403 |
| PATCH | `/api/owner/stores/:id` | 그 매장 사장님 | 위 항목 일부 + `isAccepting` | 200 바뀐 매장 | 400, 403, 404 |
| DELETE | `/api/owner/stores/:id` | 그 매장 사장님 | — | 200 `{ id, isActive: false }` (비활성화) | 403, 404, 409 `HAS_ACTIVE_WAITINGS` |
| POST | `/api/owner/stores/:id/close-day` | 그 매장 사장님 | `{}` | 200 `{ closedCount }` 종료한 웨이팅 수 | 403, 404 |
| GET | `/api/owner/stores/:id/waitings` | 그 매장 사장님 | — | 200 오늘 웨이팅 목록 (줄 순서대로) | 403, 404 |

#### 웨이팅 처리 (사장님)

| 메서드 | 경로 | 권한 | 요청 본문 | 성공 응답 | 주요 오류 |
|---|---|---|---|---|---|
| POST | `/api/owner/waitings/:id/ask` | 그 매장 사장님 | `{}` | 200 웨이팅 (ASKED) | 403, 404, 409 `NOT_FIRST_IN_LINE` / 상태 |
| POST | `/api/owner/waitings/:id/no-response` | 그 매장 사장님 | `{}` | 200 `{ waiting, cancelled, nextAsked }` | 403, 404, 409 `ANSWER_NOT_EXPIRED` / 상태 |
| POST | `/api/owner/waitings/:id/seat` | 그 매장 사장님 | `{}` | 200 입장 처리된 웨이팅 | 403, 404, 409 |
| POST | `/api/owner/waitings/:id/no-show` | 그 매장 사장님 | `{}` | 200 `{ waiting, noShowCount, penaltyUntil, nextAsked }` | 403, 404, 409 `ARRIVAL_NOT_EXPIRED` / 상태 |

**상태 코드 정리:** 400 입력 형식 오류, 401 로그인 필요/토큰 오류, 403 권한 없음, 404 대상 없음, 409 현재 상태나 규칙상 허용되지 않음, 500 처리 중 오류(트랜잭션으로 모두 되돌림)

## 6. 설계 결정과 이유

- **출발 확인 단계(ASKED → COMING)를 둔 이유:**
  식당에서 일할 때, 손님이 온다고 해서 미리 자리를 세팅해 두어도 노쇼가 나면 매장이 할 수 있는 게 없었다.
  그래서 차례가 된 손님에게 먼저 "지금 올 수 있나요?"를 묻고, 손님이 "지금 갈게요"를 누른 뒤(COMING)에만 매장이 준비하도록 단계를 나눴다.
  늦을 것 같은 손님은 노쇼 대신 "조금 늦어요"로 한 번 미룰 수 있고, 응답이 없는 손님은 사장님이 5분 뒤 정리한다.
  노쇼 제재는 "갈게요"라고 확인하고도 오지 않은 손님에게만 준다. 확인하지 않은 손님은 매장이 준비한 것이 없기 때문이다.
  (테스트: tests/departure.test.js, 동시성 테스트 "갈게요와 늦어요를 동시에 눌러도 하나만 반영")

- **번호표 번호와 줄 순서를 따로 둔 이유 (ticket_no와 queue_pos):**
  미루기가 생기면서 "몇 번째로 왔는지"와 "지금 몇 번째인지"가 달라졌다. 번호표 번호를 바꾸면 손님이 받은 번호가 달라져 혼란스럽고
  순번 중복 방지 제약도 깨지므로, 번호는 그대로 두고 줄 순서만 바꾼다. 미루기는 뒤 3번째와 4번째 팀 사이 값(소수)을 넣어 다른 손님의 순서를 건드리지 않는다.

- **응답 없음을 사장님 버튼으로 처리한 이유:**
  아무도 누르지 않아도 5분 뒤 자동으로 처리하려면 서버가 주기적으로 검사하는 장치가 필요해 구조가 복잡해진다.
  기존 노쇼 처리(10분 뒤 사장님 버튼)와 같은 방식으로 맞추고, 5분이 지나기 전에는 서버가 거절(409)하도록 했다.

- **순번 중복 방지, 서버 검사와 DB 제약 두 겹:**
  서버는 "이 매장 오늘 순번 중 가장 큰 값 + 1"로 순번을 정하고, 같은 사람이 이미 웨이팅 중인지도 먼저 검사한다.
  하지만 검사와 저장 사이에 다른 요청이 끼어들거나 코드에 실수가 있으면 서버 검사만으로는 뚫릴 수 있다.
  그래서 DB에도 `UNIQUE(store_id, service_date, ticket_no)`와 "1인 1웨이팅" 부분 유니크 인덱스를 걸어,
  서버 검사가 뚫려도 중복 데이터는 저장 단계에서 거절되게 했다.
  (테스트: "DB 최종 방어선: 서버 검사를 우회해 활성 웨이팅을 두 개 넣으려 해도 유니크 인덱스가 막는다")

- **매장 삭제를 비활성화로 처리한 이유:**
  매장을 닫으면 행을 지우지 않고 `is_active = 0`으로만 바꾼다. 지난 웨이팅, 노쇼 기록이 `store_id`로 이 매장을 가리키고 있어서,
  행을 지우면 이력이 끊기거나 외래 키 때문에 삭제 자체가 실패한다. 손님 목록은 `is_active = 1`만 보여주므로 사용자에게는 삭제된 것처럼 보인다.
  진행 중인 웨이팅이 있으면 손님이 갈 곳을 잃으므로 닫기를 거절한다(409 `HAS_ACTIVE_WAITINGS`).

- **인원 변경 이력을 별도 테이블(waiting_edits)에 둔 이유:**
  `waiting_logs`는 "상태가 무엇에서 무엇으로 바뀌었나"를 적는 표라서 `from_status`, `to_status` 칸이 있다.
  인원 변경은 상태가 WAITING 그대로이고 숫자(2명 → 4명)만 바뀌므로, 같은 표에 넣으면 `WAITING → WAITING`이라는 의미 없는 기록이 되고
  정작 "몇 명에서 몇 명으로"는 적을 곳이 없다. 그래서 바뀐 값(`old_value`, `new_value`)을 적는 표를 따로 두었다.

- **출발 확인 요청 후 인원 변경을 막은 이유:**
  출발 확인을 요청하는 순간부터 매장은 그 인원에 맞는 자리를 준비할 수 있다. 그 뒤에 2명 → 6명으로 바뀌면 준비한 자리가 맞지 않는다.
  그래서 인원 변경은 WAITING일 때만 허용하고, UPDATE문에 `AND status = 'WAITING'` 조건을 걸어 요청과 동시에 바꾸는 경우도 막았다.

- **트랜잭션을 BEGIN IMMEDIATE로 시작하는 이유:**
  SQLite의 기본 `BEGIN`은 읽기 잠금으로 시작한다. 두 요청이 동시에 "다음 순번"을 읽은 뒤 둘 다 쓰려고 하면 서로 막혀 한쪽이 실패한다.
  `BEGIN IMMEDIATE`는 시작할 때 쓰기 잠금을 먼저 잡아서, 다른 요청은 앞 요청이 끝날 때까지 기다렸다가 최신 순번을 읽는다.
  실제로 `BEGIN`으로 바꿔 서버 4개로 동시 등록을 시험하자 첫 회차부터 500 오류가 났고, `BEGIN IMMEDIATE`에서는 40명 × 5회 모두 성공했다.
  (근거: docs/evidence/concurrency.md 대조 실험)

- **예전 DB를 자동으로 새 구조로 옮기는 이유:**
  SQLite는 CHECK 제약을 바꿀 수 없어서, 출발 확인 단계를 넣으면서 상태 목록이 바뀐 waitings, waiting_logs 표를 새로 만들고 데이터를 복사한다.
  이미 배포된 서버의 DB도 서버를 다시 켜기만 하면 바뀌도록 했고, 전부 한 트랜잭션이라 중간에 실패하면 원래 DB가 그대로 남는다.
  (예전 CALLED는 매장이 준비하던 단계라 COMING으로 옮김. 테스트: "출발 확인 단계가 없던 예전 DB도 새 구조로 바뀐다")
