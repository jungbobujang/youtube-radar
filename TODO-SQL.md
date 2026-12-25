# TODO — Supabase SQL

밤샘 작업(`night-work` 브랜치)에서 **코드만 올리고 DB 는 건드리지 않았습니다.**
아래를 Supabase 대시보드 > SQL Editor 에 붙여넣고 Run 하세요.

실행 전에도 서버는 죽지 않습니다. 해당 기능만 조용히 비어 있습니다.

**⚠️ 실행 대기 1건 — `0-G. 예심 킵(보류)`.**
`0-B` ~ `0-F` 는 2026-08-17 실행 완료했습니다(예심 5건 표시·댓글 50개 수집·설정 토글
저장·할당량 합산 모두 실측 확인). 문서는 무엇을 왜 넣었는지 남겨 두려고 그대로 둡니다.

---

## 0-B. 🏷 개념 태그 (v1.4) — ✅ 실행 완료 (2026-08-17)

후보함 행에 손으로 붙이는 주제어입니다. 제목에서 기계적으로 뽑은 낱말보다 정확해서,
`🔎 관련` 탐색이 **태그가 있으면 태그를 먼저** 검색어로 씁니다.

```sql
-- 개념 태그: 후보함에서 손으로 붙이는 주제어 (없으면 null)
alter table public.yt_videos add column if not exists concept_tags text[];

-- 태그로 거슬러 찾을 때를 위한 인덱스 (배열 포함 검색)
create index if not exists yt_videos_concept_tags_gin
  on public.yt_videos using gin (concept_tags);
```

### 실행하면 이렇게 동작합니다

| 항목 | 동작 |
|---|---|
| 태그 입력 | 후보함(⭐ 이상) 행의 제목 아래 입력칸. **쉼표로 여러 개**를 한 번에 |
| 저장 시점 | `Enter` 또는 입력칸 밖을 누를 때 (`POST /api/pick` 의 `concept_tags`) |
| 정리 규칙 | 앞뒤 공백·`#` 제거, 대소문자 무시 중복 제거, **태그당 24자·영상당 8개**까지 |
| 태그 칩 누르기 | 그 태그로 `🔎 관련` 탐색 |
| `×` | 그 태그만 빼기 |
| `🔎 관련` | 태그가 있으면 태그 순서대로 먼저 시도, 없으면 기존 낱말 추출 |
| `[아이디어로]` 복사 | `[D] 제목 \| URL \| #고독 #쇼펜하우어` |

- 상수는 `server.js` 의 `CONCEPT_MAX`(8) · `CONCEPT_LEN`(24) 에서 고칩니다.
- 실행 전에는 **입력칸이 아예 안 보입니다**(`GET /api/picks` 가 `concept_ready: false`).
  그 상태로 저장을 시도하면 503 으로 안내합니다. 다른 기능은 정상입니다.
- `upsert_videos` 는 갱신할 컬럼을 명시하는 함수라 **수집이 돌아도 태그는 보존**됩니다.

### 되돌리려면

```sql
drop index if exists public.yt_videos_concept_tags_gin;
alter table public.yt_videos drop column if exists concept_tags;
```

---

## 0-A. 🗂 후보 관리함 (v1.3) — ✅ 실행 완료

**상태: ✅ 실행·동작 확인 (2026-08-17).** 기존 즐겨찾기 7건이 ⭐ 후보로 이관됐고,
`GET /api/picks` 가 `ready: true` 로 응답합니다. 실측한 동작:

| 확인 항목 | 결과 |
|---|---|
| ⭐ 담기 (`level=1`) | `pick_level=1` + 출처 채널 그룹으로 용도 `D` 자동 추정 ✓ |
| 용도 태그 수동 지정 | `D` → `C` 로 교체 ✓ |
| ❤️ 확정 (`level=2`) | `pick_level=2`, 요약 `confirmed` 에 반영 ✓ |
| 잘못된 용도값 (`Z`) | 400 으로 거부 ✓ (`yt_videos_target_group_check`) |
| 후보에서 빼기 (`level=0`) | `pick_level=0` · `starred_at=null` 로 원복 ✓ |
| 발굴 목록에서 제외 | 44건 중 담긴 것 0건 ✓ |
| ⭐ 포함 보기 (`?picked=1`) | 45건, 그중 담긴 것 7건 ✓ |

```sql
-- 픽 레벨: 0 없음 / 1 ⭐ 후보 / 2 ❤️ 확정
alter table public.yt_videos add column if not exists pick_level int not null default 0;

-- 용도 태그: A~E 또는 null(미지정)
alter table public.yt_videos add column if not exists target_group text;

alter table public.yt_videos drop constraint if exists yt_videos_target_group_check;
alter table public.yt_videos add constraint yt_videos_target_group_check
  check (target_group is null or target_group in ('A','B','C','D','E'));

-- 기존 즐겨찾기(starred=true)를 ⭐ 후보로 이관
update public.yt_videos
   set pick_level = 1
 where starred = true and coalesce(pick_level, 0) = 0;

-- 후보함 정렬(❤️ 먼저, 그다음 담은 날짜 역순)과 목록에서 담긴 것 제외용
create index if not exists yt_videos_pick_idx
  on public.yt_videos (pick_level, starred_at desc);
```

### 실행하면 이렇게 동작합니다

| 항목 | 동작 |
|---|---|
| 발굴·신작에서 ★ | `pick_level = 1` 로 담고 **그 자리에서 목록에서 사라집니다** (낙관적 업데이트) |
| ⭐ 포함 보기 | 각 탭 상단 토글. 켜면 담아 둔 것도 함께 보입니다 (기본 off) |
| 후보함 | `pick_level >= 1` 전부. ❤️ 확정이 먼저, 그다음 담은 날짜 역순 |
| ⭐ / ❤️ | ❤️ 를 다시 누르면 ⭐ 로 내려가고, ⭐ 를 다시 누르면 후보에서 빠집니다 |
| 용도 태그 | 행마다 A~E 칩. 켜진 것을 다시 누르면 미지정 |
| 용도 자동 추정 | 처음 담을 때 출처 채널의 그룹 이름으로 채웁니다 — `시사/뉴스`→**A**, `쉬는시간/잡학`→**B**, `지식에세이/에세이`→**D**, 그 외 null |
| `[아이디어로]` 복사 | 용도가 있으면 `[D] 제목 \| URL` 형식 |

- 담은 시각은 기존 `starred_at` 을 그대로 씁니다(컬럼을 늘리지 않으려고). `starred` 도
  `pick_level >= 1` 과 항상 같이 갱신되므로, 이관 후에도 옛 화면이 깨지지 않습니다.
- `upsert_videos` 는 갱신할 컬럼을 명시하는 함수라 **수집이 돌아도 두 컬럼은 보존**됩니다.

### 되돌리려면

```sql
alter table public.yt_videos drop column if exists pick_level;
alter table public.yt_videos drop column if exists target_group;
```

---

## 0-C. 💬 댓글 수집 (v1.5) — ✅ 실행 완료 (2026-08-17 · 50개 수집 확인)

후보로 담은 영상(`pick_level >= 1`)의 **상위 댓글만** 모읍니다. 목록 전체의 댓글을 받으면
할당량이 남아나지 않습니다. `commentThreads.list` 는 호출당 1유닛이라 **영상 1건 = 1유닛**입니다.

```sql
create table if not exists public.yt_comments (
  video_id text not null references public.yt_videos(video_id) on delete cascade,
  comment_id text primary key,
  text text,
  like_count int not null default 0,
  reply_count int not null default 0,
  published_at timestamptz,
  collected_at timestamptz not null default now()
);

-- 패널이 늘 '이 영상의 좋아요순' 으로 읽는다
create index if not exists yt_comments_video_likes_idx
  on public.yt_comments (video_id, like_count desc);

-- 서버(서비스 키)만 접근한다. 정책을 만들지 않으므로 anon 키로는 한 줄도 보이지 않는다.
alter table public.yt_comments enable row level security;
```

> 다른 표(`yt_videos` 등)는 `disable row level security` 로 두었는데 이 표만 `enable` 입니다.
> 서비스 키는 RLS 를 우회하므로 서버 동작은 같고, 혹시 anon 키가 새어도 댓글은 안 열립니다.

### 실행하면 이렇게 동작합니다

| 항목 | 동작 |
|---|---|
| 수집 대상 | `pick_level >= 1` 인 영상만 |
| 무엇을 | `commentThreads.list` · `order=relevance` · `maxResults=50` 의 **상위 댓글** (답글은 개수만) |
| 언제 (자동) | ⭐ 담는 순간 1회 + **주 1회 갱신**(월요일 04:00, 한 번에 최대 100유닛) |
| 언제 (수동) | 댓글 패널의 `↻ 갱신 (1유닛)` |
| 다시 받으면 | `comment_id` 충돌 → **좋아요·답글 수와 갱신 시각만** 새로 쓰고, 새 댓글만 줄이 늘어납니다 |
| 최근 수집분 | 마지막 수집이 7일 이내면 건너뜁니다 (⭐ 를 껐다 켜도 유닛을 또 쓰지 않게) |
| 댓글이 꺼진 영상 | 403 이 와도 수집 전체를 세우지 않고 `logs/collect-*.log` 에만 남깁니다 |

상수는 `server.js` 의 `COMMENT_MAX`(50) · `COMMENT_REFRESH_D`(7) · `COMMENT_WEEKLY_CAP`(100).

### 되돌리려면

```sql
drop table if exists public.yt_comments;
```

---

## 0-D. ⚡ 할당량 합산 장부 (v1.6) — ✅ 실행 완료 (2026-08-17)

같은 API 키를 **Railway·집·학교**에서 같이 씁니다. 인스턴스마다 자기 파일
(`logs/units-*.json`)만 보면 "오늘 얼마 썼나" 가 늘 실제보다 적게 나옵니다.
쓴 만큼 DB 에 한 줄씩 남기고, 상태바는 **태평양 날짜 기준으로 전부 합산**해 보여 줍니다.

```sql
create table if not exists public.yt_quota_log (
  id bigserial primary key,
  units int not null,
  source text,
  used_at timestamptz not null default now()
);

-- 상태바가 늘 '태평양 오늘' 구간만 훑는다
create index if not exists yt_quota_log_used_idx
  on public.yt_quota_log (used_at desc);

-- 서버(서비스 키)만 접근. 정책 없음.
alter table public.yt_quota_log enable row level security;
```

### 실행하면 이렇게 동작합니다

| 항목 | 동작 |
|---|---|
| 기록 시점 | 유닛을 쓸 때마다 한 줄 (`collect` · `channels` · `comments` · `yt-search` · `channel-search` · `channel-lookup`) |
| 상태바 | `⚡ 오늘` 이 **모든 인스턴스 합산값**으로 바뀝니다 |
| 테이블이 없으면 | 지금처럼 이 서버의 파일값만 쓰고, 옆에 `(이 서버만)` 이 붙습니다 |
| 툴팁 | 어디에 얼마를 썼는지 + 합산 범위 + 리셋 안내 |
| 할당량 초과(403) | 응답이 **429** 로 바뀌고 문구에 "구글 프로젝트 전체 기준 · 태평양 자정(한국 오후 4~5시경) 리셋" 이 붙습니다 |

- 파일 기록(`logs/units-*.json`)도 그대로 남습니다. DB 가 안 될 때의 참고치입니다.
- 태평양 하루 경계는 서머타임 전환일까지 정확히 맞춥니다(`pacificDayStart`).
- 줄이 계속 쌓이므로 가끔 비우려면:
  `delete from public.yt_quota_log where used_at < now() - interval '90 days';`

### 되돌리려면

```sql
drop table if exists public.yt_quota_log;
```

---

## 0-E. ⚙️ 설정 행 허용 (v1.7) — ✅ 실행 완료 (2026-08-17 · 급상승 토글 저장 확인)

화면의 켜기/끄기 설정(급상승 수집, 새 광맥 자동 탐사)과 '백카탈로그 완료' 표시는
`yt_watches` 에 `type='setting'` 행으로 저장합니다. 그런데 **초기 스키마의 체크 제약에
`setting` 이 빠져 있어** 저장이 거부됩니다. 지금까지 급상승 토글이 켜지지 않던 이유입니다.

```sql
alter table public.yt_watches drop constraint if exists yt_watches_type_check;
alter table public.yt_watches add constraint yt_watches_type_check
  check (type in ('keyword', 'channel', 'include_kw', 'exclude_kw', 'category', 'setting'));
```

실행 전에는 이렇게 동작합니다.

| 기능 | 실행 전 | 실행 후 |
|---|---|---|
| 🔥 급상승 수집 토글 | 저장 실패 안내(항상 off) | 정상 |
| ⛏ 새 광맥 자동 탐사 토글 | 저장 실패 안내(항상 off · `🔎 지금 탐사` 버튼은 동작) | 정상 |
| 백카탈로그 완료 채널 제외 | 표시가 안 남아 다음 회차에 또 훑음 (영상 500개 상한에 걸린 채널은 그대로 제외) | 끝까지 훑은 채널도 순회에서 빠짐 |

---

## 0-F. 🤖 자동 예심 (v1.8) — ✅ 실행 완료 (2026-08-17 · 5건 표시)

사람이 발굴 목록을 훑으며 하던 1차 스캔을 기계가 먼저 합니다.
통과분은 후보함의 **🤖 예심 통과(검토 대기)** 칸에 쌓이고, 사람은 승격/제외만 누릅니다.

```sql
alter table public.yt_videos add column if not exists auto_picked boolean not null default false;
alter table public.yt_videos add column if not exists auto_picked_at timestamptz;
-- 제외한 것은 다시 예심에 올라오지 않는다
alter table public.yt_videos add column if not exists excluded boolean not null default false;

create index if not exists yt_videos_audition_idx
  on public.yt_videos (auto_picked, excluded, pick_level);
```

### 예심 기준 (`server.js` 의 `AUDITION`)

| 조건 | 값 |
|---|---|
| 대상 | 롱폼 · 게시 6개월~3년 (발굴 탭과 같은 범위) |
| 배율 | **5배 이상** (`MIN_MULTIPLE`) |
| 침투력 | 같은 체급 안에서 **Great** (`REACH_GRADE`) |
| 참여율 | 자기 체급 **상위 50%** (`ENGAGE_TOP_PCT`) |
| 포화도 | 다른 채널이 다룬 수 **2 이하** (`MAX_SATURATION`) |
| 채널 상한 | 한 채널 **3건**까지 (`PER_CHANNEL`) — 한 채널이 대기 칸을 독점하지 않게 |

- **매 수집이 끝날 때 자동 실행**됩니다. DB 만 보므로 **할당량 0**입니다.
- `POST /api/audition` 으로 수동 실행, `?dry=1` 이면 세어만 보고 DB 는 안 건드립니다.
- 이미 담았거나(`pick_level >= 1`) 제외한 것은 다시 올리지 않습니다.
- **소급 적용(2026-08-17 실측):** 후보 119건 → 조건 통과 7건 → 포화도까지 통과 **5건**
  (책과삶 3 · 당신이 몰랐던 이야기 2). 채널 상한이 없으면 7건 전부 책과삶 쏠림이었습니다.

### 되돌리려면

```sql
alter table public.yt_videos drop column if exists auto_picked;
alter table public.yt_videos drop column if exists auto_picked_at;
alter table public.yt_videos drop column if exists excluded;
```

---

## 0-G. 🤔 예심 킵(보류) (v1.9) — ⚠️ **실행 대기**

예심 통과분을 그 자리에서 승격/제외만 고르기는 어렵습니다. **나중에 다시 볼 것**을
따로 모아 두는 칸입니다. 제외(`excluded`)와 달리 킵은 되돌릴 수 있습니다.

```sql
alter table public.yt_videos add column if not exists kept boolean not null default false;

create index if not exists yt_videos_kept_idx
  on public.yt_videos (kept, pick_level);
```

| 버튼 | 하는 일 |
|---|---|
| `⭐ 승격` | `pick_level = 1` — 내 후보로 |
| `🤔 킵` | `kept = true` — 검토 대기에서 빠지고 **🤔 킵 칸**으로. `auto_picked` 는 그대로 |
| `↩ 대기로` | 킵 칸에서 되돌리기 (`kept = false`) |
| `✕ 제외` | `excluded = true` · `auto_picked/kept = false` — 다시 올라오지 않음 |

- 실행 전에는 킵 버튼이 **503** 으로 안내하고 나머지(승격·제외)는 그대로 동작합니다.
- 발굴 탭 배지와 `검토 대기 N건` 은 **킵을 뺀 수**입니다.

---

## 0-H. 💀 휴면 광산 (v2.0) — ⚠️ **실행 대기**

**방치된 채널의 검증된 주제를 캐는 기능입니다.** 마지막 업로드가 오래됐는데 히트작이
있는 채널은, 주제는 통했지만 사람이 떠난 광산입니다. 그 과거 영상을 백카탈로그로 캐 옵니다.

```sql
-- ① 마지막 업로드 시각 캐시 (판정을 매번 API 로 다시 묻지 않으려고)
alter table public.yt_channels add column if not exists last_upload_at timestamptz;
alter table public.yt_channels add column if not exists last_upload_checked_at timestamptz;

-- ② 백카탈로그 전용 감시 — 신작 수집에서 빠지고 과거만 캔다
alter table public.yt_watches add column if not exists backlog_only boolean not null default false;

create index if not exists yt_channels_last_upload_idx
  on public.yt_channels (last_upload_at);
```

### 판정 기준 (`server.js` 의 `DORMANT`)

| 상수 | 기본값 | 뜻 |
|---|---|---|
| `MIN_DAYS` | 90 | 마지막 업로드가 이만큼 지나면 휴면 후보 |
| `DEAD_DAYS` | 365 | 1년을 넘기면 💀 완전 휴면, 그 사이는 😴 휴면 |
| `HIT_REACH` | 3 | 히트작 기준 — 최고 조회수가 구독자의 3배 이상 |
| `HIT_VIEWS` | 500,000 | 구독자를 모를 때 대신 보는 최고 조회수 |
| `CHECK_BUDGET` | 20 | 1회 탐사에서 최신 업로드를 확인할 채널 수 (채널당 약 1유닛) |
| `RECHECK_H` | 168 | 한 번 확인한 채널은 이 시간(주 1회) 동안 다시 묻지 않는다 |

### 실행하면 이렇게 동작합니다

- 🔥 HOT 탭에 **💀 휴면 광산** 칸이 생깁니다. `⛏ 백카탈로그 채굴` 버튼으로 감시에 넣되
  `backlog_only = true` 라 **신작 수집에서는 빠집니다**(어차피 신작이 없습니다).
- `🔥 지금 탐사` 가 끝날 때 휴면 판정을 함께 갱신합니다(`CHECK_BUDGET` 만큼).
- 채굴한 채널의 과거 영상은 **💎 발굴 탭에 그대로 합류**합니다(배율·지표 계산 동일).
- 감시 관리·발굴 채널 필터의 휴면 채널에 💀/😴 가 붙습니다.

### 실행 안 하면

- `backlog_only` 가 없으면 채굴 버튼이 **일반 감시 추가로 넘어갑니다**(신작도 같이 봅니다).
  기능은 돌지만 신작 수집 유닛이 채널당 2유닛씩 헛돕니다.
- `last_upload_at` 이 없으면 판정을 **DB 에 쌓인 영상의 최신 게시일로만** 합니다.
  감시 중인 채널은 그 값이 정확하지만, HOT 으로 발견한 채널은 조회수순 검색 결과라
  실제보다 오래돼 보일 수 있어 **추정** 표시가 붙고 목록에 올리지 않습니다.

### 되돌리려면

```sql
alter table public.yt_channels drop column if exists last_upload_at;
alter table public.yt_channels drop column if exists last_upload_checked_at;
alter table public.yt_watches drop column if exists backlog_only;
drop index if exists public.yt_channels_last_upload_idx;
```

---

## 0-I. 🚫 관심없음 (v2.1) — ⚠️ **실행 대기**

📺 추천 채널·💀 휴면 광산에서 **밀어낸 채널**입니다. 지우는 게 아니라 "언제까지 안 보겠다"
(`until`)를 적어 두는 쿨다운이라, 기한이 지나면 알아서 다시 올라옵니다.

```sql
create table if not exists public.yt_channel_dismissals (
  channel_id   text primary key,
  dismissed_at timestamptz not null default now(),
  until        timestamptz not null
);

create index if not exists yt_channel_dismissals_until_idx
  on public.yt_channel_dismissals (until);

-- 서비스 키로만 접근한다. 정책을 만들지 않아 anon 키로는 아무것도 못 읽는다.
alter table public.yt_channel_dismissals enable row level security;
```

### 실행하면 이렇게 동작합니다

- 추천 채널 카드에 `🚫 관심없음` 이 생깁니다. 누르면 **6개월**(`DISMISS_MONTHS`) 뒤까지
  추천에서 빠지고, 화면에서는 즉시 사라지며 `되돌리기` 토스트가 3초 뜹니다.
- 목록을 자르기(`slice`) **전에** 걸러내므로, 빠진 만큼 **차순위가 그대로 올라와**
  목록 개수가 유지됩니다. 추가 API 호출은 없습니다(이미 받아 둔 탐사 결과 풀에서 채웁니다).
- 같은 채널을 또 누르면 기간을 다시 6개월로 셉니다(`upsert`).
- 만료된 행은 **조회에서 그냥 무시**하고, 실제 삭제는 수집 사이클에서 합니다.
  읽기만 하는 요청이 쓰기를 하지 않게 하려는 것입니다.
- ⚙️ 감시 관리에 `🚫 관심없음 목록 (N)` 접이식 칸이 생깁니다 — 채널명·해제 예정일·`지금 해제`.

### 실행 안 하면

`🚫 관심없음` 을 누르면 **503 으로 안내**하고 나머지 기능은 그대로 돕니다.
감시 관리의 관심없음 칸은 아예 나타나지 않습니다.

### 되돌리려면

```sql
drop table if exists public.yt_channel_dismissals;
```

---

## 0-J. 📺 VQN 갱도 (v2.2) — ⚠️ **실행 대기**

💎 광산에 `📺 VQN` 칩이 생깁니다. 감시 채널과 따로, 분야별 검색어를 매일 돌려
**터진 소재**와 **CC BY 화면 후보**를 모읍니다. 기존 표는 건드리지 않습니다.

```sql
create table if not exists public.yt_vqn_terms (
  id          bigserial primary key,
  lane        text not null check (lane in ('topic', 'cc')),
  sector      text not null,
  keyword     text,
  term        text not null,
  region      text,
  lang        text,
  active      boolean not null default true,
  last_run_at timestamptz,
  last_found  int,
  unique (lane, term)
);

create table if not exists public.yt_vqn_videos (
  video_id      text primary key,
  title         text not null,
  channel_id    text,
  channel_title text,
  published_at  timestamptz,
  duration_sec  int,
  definition    text,
  license       text,
  description   text,
  views         bigint default 0,
  subscribers   bigint,
  reach         numeric,
  cc_flags      text[] not null default '{}',
  cc_score      int not null default 0,
  in_topic      boolean not null default false,
  sector        text,
  keyword       text,
  term          text,
  status        text not null default 'new' check (status in ('new', 'pick', 'skip')),
  sent_at       timestamptz,
  first_seen_at timestamptz not null default now(),
  checked_at    timestamptz
);

create index if not exists yt_vqn_videos_topic_idx
  on public.yt_vqn_videos (status, reach desc nulls last) where in_topic;
create index if not exists yt_vqn_videos_cc_idx
  on public.yt_vqn_videos (status, cc_score desc) where license = 'creativeCommon';

-- 서비스 키로만 접근한다. 정책을 만들지 않아 anon 키로는 아무것도 못 읽는다.
alter table public.yt_vqn_terms enable row level security;
alter table public.yt_vqn_videos enable row level security;
```

### 실행하면

- 검색어는 `yt_vqn_terms` 에 있는 것만 돕니다. 갱도 아래 검색어 칸에서 켜고 끄고 더합니다.
  이 저장소는 공개라 처음 검색어 목록은 여기 두지 않습니다(따로 받은 SQL 로 넣습니다).
- 매일 07:30(한국 시간)에 소재 20개 + CC BY 10개, **하루 약 3,060유닛**을 씁니다.
  오늘 사용량이 8,000 에 닿으면 멈춥니다. 갱도 아래 검색어 칸에서 끌 수 있습니다.
- 서버를 다시 띄울 필요는 없습니다.

### 실행 안 하면

`📺 VQN` 갱도가 안내 문구만 보여 주고 나머지는 그대로 돕니다. 할당량도 쓰지 않습니다.

### 되돌리려면

```sql
drop table if exists public.yt_vqn_videos;
drop table if exists public.yt_vqn_terms;
```

---

## 0-K. 📰 뉴스 갱도 (v2.3) — ✅ 실행 완료 (2026-12-25)

💎 광산에 `📰 뉴스` 칩이 생깁니다. 뉴스 채널에서 **많이 본 영상**을 모으고,
세워 둔 기준으로 **참고할 만한 채널**을 찾아 목록을 늘립니다. 기존 표는 건드리지 않습니다.

```sql
create table if not exists public.yt_news_channels (
  channel_id  text primary key,
  title       text not null,
  handle      text,
  kind        text not null,
  status      text not null default 'on' check (status in ('on', 'off', 'cand', 'weak', 'skip')),
  subscribers bigint,
  usual_views bigint,
  score       int,
  why         jsonb,
  source      text,
  added_at    timestamptz not null default now(),
  checked_at  timestamptz,
  popular_at  timestamptz
);

create table if not exists public.yt_news_videos (
  video_id      text primary key,
  channel_id    text not null references public.yt_news_channels(channel_id) on delete cascade,
  title         text not null,
  published_at  timestamptz not null,
  duration_sec  int not null default 0,
  views         bigint not null default 0,
  likes         bigint not null default 0,
  comments      bigint not null default 0,
  status        text not null default 'new' check (status in ('new', 'pick', 'skip')),
  first_seen_at timestamptz not null default now(),
  checked_at    timestamptz not null default now()
);

create index if not exists yt_news_videos_channel_idx on public.yt_news_videos (channel_id);

alter table public.yt_news_channels enable row level security;
alter table public.yt_news_videos enable row level security;

NOTIFY pgrst, 'reload schema';
```

- 채널 `status`: `on` 모으는 중 · `off` 뺌 · `cand` 권하는 중 · `weak` 확인했지만 기준 미달 · `skip` 관심없음
- 서비스 키로만 접근합니다. 정책을 만들지 않아 anon 키로는 아무것도 못 읽습니다.

### 실행하면

- 서버를 다시 띄울 필요는 없습니다. `💎 광산 › 📰 뉴스` 에서 `▶ 넣고 모으기` 를 누르면 시작합니다.
- 누르기 전에는 아무것도 모으지 않고 할당량도 쓰지 않습니다.

### 실행 안 하면

`📰 뉴스` 칩이 안내 문구만 보여 주고 나머지는 그대로 돕니다.

### 되돌리려면

```sql
drop table if exists public.yt_news_videos;
drop table if exists public.yt_news_channels;
```

---

## 0. ✅ 에버그린·포화도 함수 — 실행 완료

**상태: ✅ 실행·동작 확인 (2026-08-17).** 서버를 다시 띄워 확인한 결과 `[metric] ... 실패`
경고가 사라졌습니다. 수집도 `errors: []` 로 완주했습니다(영상 600건, 배율 7,416건 갱신).

**에버그린 (`video_velocity`) — 값이 나옵니다.**

| 탭 | 측정됨 | `측정 중` |
|---|---|---|
| 💎 발굴 | 7 / 44 | 37 |
| 🆕 신작 | 58 / 80 | 22 |

남은 `측정 중` 은 함수 문제가 아니라 **스냅샷이 1개뿐인 백카탈로그 영상**입니다(아래 각주 참고).
신작이 58/80 으로 이미 대부분 찬 것이 함수가 제대로 도는 증거입니다.

**포화도 (`topic_saturation`) — 함수는 정상, 다만 실제 화면 값은 전부 0 입니다.**

함수 자체는 잘 셉니다. 낱말을 직접 넣어 부른 결과:

```
keyword="이유" -> 18개 채널   keyword="사람" -> 16개 채널
keyword="역사" ->  3개 채널   keyword="지식" ->  1개 채널
```

그런데 `saturationMap()` 이 넘기는 핵심어는 `extractKeywords(title)[0]`, 즉
**2어절 명사구**(`"당신이 몰랐던"`, `"무섭도록 잘"`)입니다. 이 정도로 긴 구를 제목에
그대로 쓰는 다른 채널은 거의 없어서, 감시 중인 24채널 기준으로 124건 전부 0 이 나옵니다.
(`"당신이 몰랐던"` 은 1개 채널이 걸리는데 그게 출처 채널 자신이라 자기 제외 후 0.)

→ **DB 는 더 손댈 게 없습니다.** 포화도 칩을 실제로 띄우려면 `server.js` 의
`saturationMap()` 에서 구 대신 낱말을 고르도록 바꾸는 코드 수정이 필요합니다(별건).

> **2026-08-17 해결.** `extractKeywords()` 가 2어절 구 대신 개별 명사를 뽑고,
> `saturationMap()` 이 변별력 상위 2개 낱말을 각각 세어 최댓값을 쓰도록 고쳤습니다.
> 발굴 탭 44건 중 **28건이 0 이 아닌 포화도**로 나옵니다(0 → 16건, 1 이상 → 28건).

```sql
-- (1) 최근 증가량 — 스냅샷을 PostgREST 로 긁으면 1000행 상한에 잘려 값이 틀린다
create or replace function public.video_velocity(ids text[], window_days int default 7)
returns table (
  video_id text, snaps int,
  latest_views bigint, latest_at timestamptz,
  prev_views bigint, prev_at timestamptz
)
language sql
stable
as $$
  with s as (
    select sn.video_id, sn.views, sn.captured_at
      from public.yt_snapshots sn
     where sn.video_id = any(ids)
  ),
  latest as (
    select distinct on (s.video_id) s.video_id, s.views, s.captured_at
      from s
     order by s.video_id, s.captured_at desc
  ),
  cnt as (
    select s.video_id, count(*)::int as n
      from s
     group by s.video_id
  ),
  prev as (
    select distinct on (s.video_id) s.video_id, s.views, s.captured_at
      from s
      join latest l on l.video_id = s.video_id
     where s.captured_at < l.captured_at
     order by s.video_id,
              abs(extract(epoch from
                (s.captured_at - (l.captured_at - make_interval(days => window_days)))))
  )
  select l.video_id, c.n, l.views, l.captured_at, p.views, p.captured_at
    from latest l
    join cnt c on c.video_id = l.video_id
    left join prev p on p.video_id = l.video_id;
$$;

-- (2) 주제 포화도 — 영상마다 ilike 를 던지면 80건에 80왕복이라 묶어서 한 번에
create extension if not exists pg_trgm;
create index if not exists yt_videos_title_trgm
  on public.yt_videos using gin (title gin_trgm_ops);

create or replace function public.topic_saturation(payload jsonb, window_days int default 90)
returns table (video_id text, channels int)
language sql
stable
as $$
  select x.video_id,
         (select count(distinct v.channel_id)::int
            from public.yt_videos v
           where v.channel_id is not null
             and v.channel_id is distinct from x.channel_id
             and v.published_at >= now() - make_interval(days => window_days)
             and v.score >= 0
             and v.title ilike '%' ||
                 replace(replace(replace(x.keyword, '\', '\\'), '%', '\%'), '_', '\_')
                 || '%')
    from jsonb_to_recordset(payload)
      as x(video_id text, channel_id text, keyword text)
   where length(coalesce(x.keyword, '')) >= 2;
$$;
```

> 예고한 대로 **발굴 탭은 실행 후에도 37/44 가 `측정 중`** 입니다. 백카탈로그로 들어온
> 과거 영상은 스냅샷이 1개뿐이라 증가량을 낼 수 없어서입니다(README 1-j 하단 참고).
> 신작·모아보기 탭은 두 번째 스냅샷이 쌓이는 대로 값이 찹니다(신작은 이미 58/80).

---

## 1. 구독자 수 일별 이력 (v1.2 · 주간 구독 증가)

**상태: ✅ 실행 완료 확인** — 2026-08-17 강제 갱신으로 23개 채널 1일차 기록 완료.
7일치가 차면 `주간 구독 +N` 이 뜹니다(현재는 `측정 중`).

`yt_channels` 에는 구독자 **최신값만** 남고 갱신할 때마다 덮어써집니다.
추이를 보려면 따로 쌓아야 합니다.

```sql
create table if not exists public.yt_channel_snapshots (
  id bigserial primary key,
  channel_id text not null,
  subscriber_count bigint default 0,
  captured_at timestamptz default now()
);

create index if not exists yt_channel_snapshots_idx
  on public.yt_channel_snapshots (channel_id, captured_at desc);

-- 서버(서비스 키)만 접근하므로 다른 테이블과 같은 규칙을 따른다
alter table public.yt_channel_snapshots disable row level security;
```

### 실행하면 이렇게 동작합니다

| 항목 | 동작 |
|---|---|
| 기록 시점 | `refreshChannels()` 안에서 구독자 수를 갱신할 때 함께 (하루 1회, `CHANNEL_TTL_H`) |
| 중복 방지 | 같은 날(UTC 자정 기준) 기록이 있으면 건너뜁니다. 강제 갱신을 여러 번 눌러도 하루 1건 |
| 표시 | `⚙️ 감시 관리` 채널 줄에 `주간 구독 +1.2천` 칩. 증가는 초록, 감소는 주황 |
| 7일 전까지 | 이력이 6일치 미만이면 `주간 구독 측정 중` 으로 표시 |
| 계산 | 최근 8일치 중 (가장 최근 − 가장 오래된) 값. 상수는 `server.js` 의 `GROWTH_WINDOW_D` |
| 할당량 | **추가 소모 없음.** 이미 부르던 `channels.list` 응답을 그대로 저장합니다 |

### 실행 안 하면

- 서버 로그에 `[channel] 구독자 이력 생략(테이블 없음?)` 이 한 줄 남습니다
- 감시 관리 화면에서 구독 증가 칩만 안 보입니다. 다른 기능은 전부 정상입니다

### 되돌리려면

```sql
drop table if exists public.yt_channel_snapshots;
```

---

## 참고 — 현재 DB 상태 (2026-08-17 SQL 실행 후 재기동 실측)

| 함수·테이블 | 상태 | 없으면 |
|---|---|---|
| `public.upsert_videos(payload)` | ✅ 정상 | 수집 자체가 실패 (필수) |
| `public.recompute_multiples()` | ✅ 정상 (배율 7,416건 갱신) | 배율이 없어 발굴 탭이 빈 화면 |
| `public.yt_channel_snapshots` | ✅ 생성됨 (23채널 1일차 기록) | 주간 구독 증가만 안 보임 |
| `public.video_velocity(...)` | ✅ 정상 (발굴 7/44 · 신작 58/80 측정) | 에버그린 `최근7일 +N` 이 항상 `측정 중` |
| `public.topic_saturation(...)` | ✅ 정상 (발굴 44건 중 28건 0 아님) | 주제 포화도 칩이 안 나옴 |
| `yt_videos.pick_level` · `target_group` | ✅ 생성됨 (즐겨찾기 7건 ⭐ 이관) | 후보함 잠김, `POST /api/pick` 503 |

**DB 쪽 미실행 항목은 남아 있지 않습니다.** 화면에 아직 안 채워진 값은 두 가지 이유뿐입니다.

1. 에버그린 `측정 중` — 스냅샷이 2개 쌓일 때까지 기다리면 됩니다 (시간 문제)
2. ~~포화도 칩 미표시 — `saturationMap()` 의 핵심어 선택 문제~~ → 2026-08-17 코드 수정 완료
