# 📡 유튜브 레이더 v1.1

감시 채널의 과거 영상까지 파고들어 **채널 평소 성적 대비 몇 배로 터진 영상**을 찾아내고,
조회수 추이로 **단기(이슈) / 중기(유행) / 장기(스테디)** 를 가려주는 단일 서버 앱입니다.

- Node.js (Express) 단일 프로세스 — 수집 스케줄러와 웹 대시보드가 한 서버에 있음
- 저장소는 Supabase (Postgres)
- 하루 2회 자동 수집(06:00·21:00 KST) + 필요할 때 `지금 수집`
- 화면 계산은 전부 DB 기반 — 탭을 열거나 필터를 바꿔도 **할당량을 쓰지 않습니다**

주요 화면: **📥 브리핑 · 💎 광산 · ⭐ 후보함 · ⚙️ 관리** — 탭 네 개
(탭 이름에 마우스를 올리면 각 탭이 무엇을 보여 주는지 한 줄 설명이 뜹니다)

공통 개발 표준: [github.com/jungbobujang/dev-standards](https://github.com/jungbobujang/dev-standards)

---

## 1. DB 준비

Supabase 대시보드 > SQL Editor 에 붙여넣고 Run 하세요.

```sql
-- 감시 대상 (키워드 / 채널)
create table if not exists public.yt_watches (
  id uuid primary key default gen_random_uuid(),
  type text not null check (type in ('keyword', 'channel')),
  value text not null,
  label text,
  active boolean not null default true,
  created_at timestamptz default now()
);

-- 발견된 영상
create table if not exists public.yt_videos (
  video_id text primary key,
  title text not null,
  channel_id text,
  channel_title text,
  published_at timestamptz,
  source text,
  first_seen_at timestamptz default now()
);

-- 조회수 스냅샷 (수집할 때마다 한 줄씩 쌓임)
create table if not exists public.yt_snapshots (
  id bigserial primary key,
  video_id text not null references public.yt_videos(video_id) on delete cascade,
  views bigint default 0,
  likes bigint default 0,
  comments bigint default 0,
  captured_at timestamptz default now()
);

create index if not exists yt_snapshots_video_idx on public.yt_snapshots (video_id, captured_at desc);
create index if not exists yt_videos_seen_idx on public.yt_videos (first_seen_at desc);

-- 서버(서비스 키)만 접근하므로 RLS 는 켜지 않는다
alter table public.yt_watches disable row level security;
alter table public.yt_videos disable row level security;
alter table public.yt_snapshots disable row level security;
```

### 1-b. 관심사 필터링 (v0.2 추가분)

이미 위 테이블을 만든 상태라면 아래만 추가로 실행하세요.

```sql
-- 영상에 카테고리와 점수를 기록
alter table public.yt_videos add column if not exists category_id text;
alter table public.yt_videos add column if not exists score int default 0;

-- 감시 타입에 채점용 3종 추가
alter table public.yt_watches drop constraint if exists yt_watches_type_check;
alter table public.yt_watches add constraint yt_watches_type_check
  check (type in ('keyword','channel','include_kw','exclude_kw','category'));
```

기본 관심사 시드 (원하는 것만 골라 실행):

```sql
insert into public.yt_watches (type, value, label, active) values
  ('include_kw', '자기계발', '자기계발', true),
  ('include_kw', '운동',     '운동',     true),
  ('include_kw', '습관',     '습관',     true),
  ('include_kw', '외모',     '외모',     true),
  ('include_kw', '공부법',   '공부법',   true),
  ('include_kw', '뇌과학',   '뇌과학',   true),
  ('include_kw', '심리',     '심리',     true),
  ('include_kw', 'AI',       'AI',       true),
  ('exclude_kw', 'MV',       'MV',       true),
  ('exclude_kw', '예고편',   '예고편',   true),
  ('exclude_kw', '먹방',     '먹방',     true),
  ('exclude_kw', '직캠',     '직캠',     true);
```

### 1-c. 백카탈로그 발굴 모드 (v0.3 추가분)

```sql
-- 영상 최신 통계 (스냅샷 전수 조회 없이 정렬·중앙값 계산을 하기 위함)
alter table public.yt_videos add column if not exists views bigint default 0;
alter table public.yt_videos add column if not exists like_count bigint default 0;
alter table public.yt_videos add column if not exists comment_count bigint default 0;

-- 채널 중앙값 대비 배율
alter table public.yt_videos add column if not exists multiple numeric;

-- 발굴 정렬·필터용 인덱스
create index if not exists yt_videos_multiple_idx on public.yt_videos (multiple desc);
create index if not exists yt_videos_channel_idx on public.yt_videos (channel_id);
create index if not exists yt_videos_published_idx on public.yt_videos (published_at desc);
```

배율 계산은 DB 함수로 합니다. 행마다 값이 달라 PostgREST 로는 한 번에 쓸 수 없고,
upsert 로 우회하면 `NOT NULL` 제약(title 등)에 걸립니다.

```sql
create or replace function public.recompute_multiples()
returns integer
language plpgsql
as $$
declare
  affected integer := 0;
begin
  with med as (
    select channel_id,
           percentile_cont(0.5) within group (order by views) as m
    from public.yt_videos
    where channel_id is not null and views is not null
    group by channel_id
    having count(*) >= 5
  )
  update public.yt_videos v
     set multiple = round((v.views::numeric / med.m)::numeric, 2)
    from med
   where v.channel_id = med.channel_id
     and med.m > 0;
  get diagnostics affected = row_count;
  return affected;
end;
$$;
```

급상승 수집 on/off 는 `yt_watches` 에 `type='setting', value='trending_on'` 행이 있으면 켜짐,
없으면 꺼짐입니다. 별도 테이블 없이 `⚙️ 관리` 화면의 체크박스로 조작합니다.

**수집 흐름**

1. 급상승 (설정이 켜져 있을 때만, 1유닛)
2. 신작 — 채널마다 업로드 재생목록 최근 25개 (채널당 2유닛)
3. 백카탈로그 — 저장량이 적은 채널부터 유닛 예산(`BACKFILL_UNIT_BUDGET`) 안에서
   과거를 파고든다. 채널당 최대 `BACKFILL_MAX_PER_CHANNEL`(500)개.
   이미 저장된 영상은 상세를 다시 부르지 않고, 스냅샷은 신작 수집에서 계속 쌓인다
4. 채널별 조회수 중앙값을 구해 각 영상의 `multiple`(배율) 갱신 (표본 5개 미만이면 건너뜀)

### 채점 규칙

| 항목 | 점수 |
|---|---|
| 제목에 관심 키워드(`include_kw`) 포함 | 개수 × **+30** |
| 감시 채널(`channel`)에서 발견 | **+40** |
| 감시 키워드(`keyword`) 검색 결과 | **+30** |
| 제외 키워드(`exclude_kw`)가 제목에 포함 | **−999** |
| 카테고리 필터가 있는데 급상승 영상이 그 밖이면 | **−999** |

- `🎯 내 레이더` 탭은 **30점 이상**만 점수순으로 보여줍니다.
- 점수가 **음수인 영상도 DB 에는 그대로 저장**됩니다. 추이 데이터를 잃지 않기 위해서이고,
  화면에서만 감춥니다. 나중에 관심사를 바꾸면 과거 데이터가 그대로 살아납니다.
- 관심/제외 키워드와 카테고리 필터는 **API 를 추가로 부르지 않습니다.** 할당량과 무관합니다.

> 서비스 키는 RLS 를 우회합니다. 접근 통제는 `ACCESS_CODE` 게이트가 담당하므로
> **서비스 키를 브라우저로 내보내면 안 됩니다.** 이 앱은 서버에서만 사용합니다.

---

## 2. 로컬 실행

```bash
npm install
cp .env.example .env    # 값 채우기
npm run dev             # node --env-file=.env server.js
```

http://localhost:3000 → 접속 코드 입력

`npm start` 는 `.env` 를 읽지 않습니다(배포용). 로컬에서는 `npm run dev` 를 쓰세요.
**Node 22 이상이 필요합니다.** `--env-file` 과 전역 `fetch` 는 20.6 부터 쓸 수 있지만,
`@supabase/supabase-js` 가 전역 `WebSocket` 을 찾기 때문에 22 미만에서는
`native WebSocket not found` 로 실행이 실패합니다. `package.json` 의 `engines` 로 못박아 뒀습니다.

### 환경변수

| 이름 | 설명 |
|---|---|
| `YT_API_KEY` | YouTube Data API v3 키 (Google Cloud Console) |
| `SUPABASE_URL` | `https://<project-id>.supabase.co` |
| `SUPABASE_SERVICE_KEY` | service_role 키 (서버 전용, 절대 공개 금지) |
| `ACCESS_CODE` | 대시보드 접속 코드 |
| `PORT` | 기본 3000 (Railway 는 자동 주입) |

---

## 3. Railway 배포

1. GitHub 저장소를 Railway 에 연결 (New Project → Deploy from GitHub repo)
2. Variables 탭에서 환경변수 **4개** 등록:
   - `YT_API_KEY`
   - `SUPABASE_URL`
   - `SUPABASE_SERVICE_KEY`
   - `ACCESS_CODE`
   - (`PORT` 는 Railway 가 자동으로 넣어주므로 등록하지 않아도 됩니다)
3. Deploy → Settings 에서 도메인 생성

빌드 설정은 따로 필요 없습니다. Railway 가 `npm install` 후 `npm start` 를 실행합니다.

---

## 4. ⚠ API 할당량 — 실측 기준

YouTube Data API v3 의 기본 할당량은 **하루 10,000 유닛**입니다.
초기 문서에는 "감시 대상 1건당 100유닛"으로 적혀 있었지만, 채널 수집이
**업로드 재생목록 방식**으로 바뀐 뒤로는 실제 소모가 전혀 다릅니다.

### 호출별 단가

| 호출 | 유닛 | 이 앱에서 쓰는 곳 |
|---|---|---|
| `playlistItems.list` | 1 | 채널 신작·백카탈로그 (한 페이지 50개) |
| `videos.list` | 1 | 영상 상세 (한 번에 50개까지, `contentDetails` 붙여도 1) |
| `channels.list` | 1 | 채널 구독자 갱신(50개당 1), 업로드 재생목록 ID 최초 1회, **채널 추가(핸들)** |
| `search.list` | **100** | 키워드 감시, `유튜브 전체에서 찾기` 버튼, 채널 추가 폴백 |

### 채널 추가 — 받아들이는 입력 형태

`POST /api/watches` 의 채널 입력은 `parseChannelInput()` 이 먼저 해석한다.
**퍼센트 인코딩을 가장 먼저 푸는 것이 핵심이다** — 한글 핸들을 주소창에서 복사하면
`@%EC%B1%85%EA%B3%BC%EC%82%B6` 처럼 붙는데, 이걸 안 풀면 핸들로 인식되지 않는다.

| 입력 | 판정 | 유닛 |
|---|---|---|
| `UCgUaqrLRGLL-dHislR1e2TA` · `youtube.com/channel/UC...` | 채널ID 그대로 | **0** |
| `@책과삶` · `youtube.com/@책과삶/videos` · `@%EC%B1%85%EA%B3%BC%EC%82%B6` | `channels?forHandle` | **1** |
| `youtube.com/c/이름/videos` · `youtube.com/user/이름` · 채널 이름만 | `search` 폴백 | **100** |
| `youtube.com` (알맹이 없음) | 조회 안 함 | 0 |

- 핸들 정규식은 `[\p{L}\p{N}._-]+` (유니코드) 다. 한글·일본어 핸들과 `@수치남-l3z`
  같은 혼합 핸들이 모두 걸리고, `/` 가 문자 클래스에 없으므로 뒤에 붙는
  **`/videos` · `/shorts` · `/featured` · `/streams` 꼬리와 `?si=...` 쿼리는 저절로 잘린다.**
- 이중 인코딩(`%25EC...`)은 변화가 멈출 때까지 최대 3번 푼다. 깨진 시퀀스(`%ZZ`)는
  `decodeURIComponent` 가 던지므로 그때는 원문을 그대로 쓴다.
- 핸들 조회가 비면 `@` 를 떼고 이름 검색까지 한 번 더 간다(개명·옛 채널 대응).

> **고치기 전에는** 핸들 정규식이 ASCII 전용(`[A-Za-z0-9._-]`)이라 **한글 핸들이 전부**
> 100유닛 검색으로 샜다. 특히 스킴 없이 붙여넣은 인코딩 URL 은 검색어가 `youtube.com`
> 으로 잡혀 **엉뚱한 채널이 등록**됐다.

### 1회 수집 실측

| 단계 | 유닛 | 비고 |
|---|---|---|
| 급상승 | 1 | 꺼져 있으면 0 (기본 off) |
| 채널 신작 | 채널당 **2** | 재생목록 1 + 상세 1 (최초 1회만 채널조회 +1) |
| 키워드 감시 | 건당 **101** | search 100 + 상세 1 |
| 백카탈로그 | 최대 **260** | `BACKFILL_UNIT_BUDGET` 상한 · 다 캔 채널은 제외 |
| 통계 갱신 | 최대 **20** | `REFRESH.UNIT_BUDGET` 상한 (50개당 1) |
| 재생시간 백필 | 최대 **20** | `DURATION_UNIT_BUDGET` 상한 |
| 채널 정보 갱신 | 채널 50개당 **1** | 하루 1회 (`CHANNEL_TTL_H`) |
| 댓글 수집 | 영상당 **1** | 주 1회 · 회당 최대 100 (`COMMENT_WEEKLY_CAP`) |

**실측(채널 24개 · 절약 모드): 하루 약 700유닛** — 상태바 `📐 예상` 이 현재 설정 기준으로
같은 값을 계산해 보여 줍니다. 백카탈로그가 다 차면 그 단계가 0 이 되어 **하루 200유닛대**로
떨어집니다.

- 키워드 감시 **1개** = 하루 202유닛(2회 기준). 자동 탐사를 켰을 때만 듭니다.
- 위험한 쪽은 채널 수가 아니라 **키워드 개수**입니다. 3개를 넘기지 마세요.
- 같은 안내가 대시보드 `⚙️ 관리` 상단에도 현재 개수와 함께 표시됩니다.

### 절약 모드 (v1.7)

하루 8회 돌던 수집을 **하루 2회(한국시간 06:00 · 21:00)** 로 줄이고, 매번 전부 다시 읽던
통계를 **영상 성격별로 차등** 갱신합니다. `지금 수집` 수동 버튼은 그대로입니다.

| 대상 | 통계 갱신 주기 |
|---|---|
| 게시 30일 이내 영상 | 매 수집마다 |
| ⭐ 후보로 담은 영상 | 하루 1회 |
| 그 밖의 백카탈로그 | 주 1회 (매번 조금씩 돌아가며) |

- 주기 상수는 `server.js` 상단 `COLLECT_CRON` · `REFRESH`(`FRESH_DAYS` / `PICK_HOURS` /
  `BACKLOG_DAYS` / `UNIT_BUDGET` / `CANDIDATES`) 에서 고칩니다.
- **백카탈로그를 다 캔 채널은 순회에서 빠집니다** — 영상 500개 상한에 닿았거나
  업로드 목록을 끝까지 훑은 채널입니다(완료 표시에는 `TODO-SQL.md` 0-E 가 필요).
- **새 광맥 자동 탐사(키워드 검색)는 기본 off** 입니다. 1건당 100유닛이라 가장 비쌉니다.
  `⚙️ 관리` 의 토글로 켜거나, `🔎 지금 탐사` 버튼으로 그때만 돌립니다.
- 재시작할 때마다 수집하지 않습니다. 최근 6시간(`BOOT_COLLECT_GAP_H`) 안에 다른
  인스턴스가 이미 돌았으면 시작 수집을 건너뜁니다(할당량 장부로 판단).
- 상태바에 **`📐 예상 N유닛/일`** 이 뜹니다. 지금 설정 그대로 하루를 돌렸을 때의 추정치이며,
  툴팁에 항목별 내역이 나옵니다.

### 바닥났을 때

`quotaExceeded` / `dailyLimitExceeded` / `rateLimitExceeded` / HTTP 429 를 받으면
**그 사이클을 즉시 접습니다.** 뒤 단계도 같은 오류를 받을 뿐이라 재시도는 시간 낭비입니다.
서버는 죽지 않고 다음 cron 에 정상 복귀하며, 화면의 최근 수집 줄에
`할당량 초과로 중단 · 태평양 자정(한국 오후 4~5시경) 리셋 후 재시도` 가 표시됩니다.

**할당량은 이 앱이 아니라 같은 API 키를 쓰는 구글 클라우드 프로젝트 전체 기준**입니다.
Railway·집·학교에서 같은 키를 쓰면 서로의 사용량을 함께 깎아 먹습니다(그래서 `yt_quota_log`
합산이 필요합니다). 수동 요청은 **429** 와 함께 같은 안내를 돌려줍니다.

- 5xx·네트워크 오류만 **3회까지 재시도**(0.8초, 1.6초)합니다. 4xx 는 즉시 포기합니다.
- 수동 수집과 cron 이 겹치면 뒤 호출을 **409 로 거절**합니다 (중복 실행 = 할당량 이중 소모).
- 실패는 DB 가 아니라 `logs/collect-YYYY-MM-DD.log` 에 한 줄 JSON 으로 쌓입니다.

---

## 5. 성장 유형 판별 기준

스냅샷이 **2개 미만이면 `수집 중`** 으로 표시됩니다 (추이를 계산할 수 없음).
최소 2회 수집이 지나야 유형이 잡힙니다(절약 모드에서는 반나절~하루).

| 유형 | 조건 |
|---|---|
| 단기 (이슈) | 게시 3일 이내 + 최근 24시간 증가율이 일평균의 **2배 초과** |
| 장기 (스테디) | 게시 7일 이후 + 최근 24시간 증가율이 일평균의 **80% 이상** 유지 |
| 중기 (유행) | 위 둘에 해당하지 않는 나머지 |

배수(2배, 80%)는 `server.js` 의 `classify()` 에서 조정할 수 있습니다.

---

## 6. 구조

```
server.js           수집(cron) + API + 정적 서빙
news.js             📰 뉴스 갱도 · vqn*.js 📺 VQN 갱도
public/index.html   대시보드 (단일 파일, 빌드 없음)
logs/               수집 실패 로그·할당량 장부 (자동 생성 · git 추적 안 함)
```

### 화면 구성 — 탭 4개 (v1.8)

예전에는 탭이 7개였고 폰에서 탭 줄이 가로로 스크롤됐습니다. 하는 일을 기준으로 넷으로 접었습니다.

| 탭 | 하는 일 | 흡수한 옛 탭 |
|---|---|---|
| **📥 브리핑** (기본) | 오늘 볼 것만. ① 예심 통과 검토 대기 ② 후보함 이번 주 주목 상위 3 ③ HOT 최근 탐사 3줄 ④ 상태 한 줄 | (신설) |
| **💎 광산** | 캐는 곳. 상단 **갱도 칩**으로 전환 — `💎 묵은 검증`(기본) / `📡 신작` / `🔥 HOT` / `📰 뉴스` / `📺 VQN` (+급상승 설정 시 `🔥 급상승`) | 💎 발굴 · 📡 신작 · 🔥 HOT · 🔥 급상승 |
| **⭐ 후보함** | 담은 것 고르기 (변경 없음) | 🗂 후보함 |
| **⚙️ 관리** | 감시 대상·수집 설정 + 접이식 섹션 두 개 | ⚙️ 감시 관리 · 📊 주간 · 📈 추적 중 |

- 각 갱도는 **기존 필터를 그대로** 씁니다 (정렬·기간·형식·그룹·채널·구독자).
- 브리핑의 각 칸에는 `전체 보기 →` 가 있어 해당 탭(HOT은 광산 › HOT 갱도)으로 넘어갑니다.
  볼 게 하나도 없으면 `오늘은 새로 볼 것이 없어요 ✅` 한 줄만 뜹니다.
  불러오기에 실패하면 그 사실과 `다시 불러오기` 를 따로 보여 줍니다.
- 관리 탭의 **📊 주간 리포트 / 📈 추적 중**은 접혀 있다가 **펼 때 처음 부릅니다**.
  주간 리포트의 "열 때만 계산한다"는 성질이 그대로 유지됩니다.
- 급상승처럼 설정에 따라 생기는 화면은 탭을 늘리지 않고 **갱도 칩**으로 붙습니다
  (탭 줄이 다시 스크롤되기 시작하면 원점이라).

### 목록 미리 만들어 두기 (v1.10)

DB 가 멀어 한 번 다녀오는 데만 0.3~1초가 걸립니다. 자주 여는 `/api/settings` `/api/picks` `/api/hot`
`/api/dig` `/api/fresh` 는 만들어 둔 응답을 메모리에서 바로 줍니다(`server.js` 의 `screen()`).

- 담기·빼기·설정처럼 바꾸는 요청이 끝나거나 수집이 끝나면 전부 버리고 다시 만듭니다.
- **Supabase 에서 직접 고친 값**은 1분(`SCREEN_FRESH_MS`) 뒤에 한 번 열고, 그다음에 열 때부터 보입니다.

### 정리판 (v1.9)

기능은 그대로 두고 늘 보이던 것 중 가끔 쓰는 것을 접었습니다. 아래 옛 설명과 다르면 이쪽이 맞습니다.

- **영상 행** — `평소의 18배` 한마디와 `⭐ 담기` `⋯` 만 보입니다 (볼 것 목록은 `✕ 빼기` 까지).
  배율 등급·참여·포화도·침투와 아이디어로·보류·관련·댓글은 `⋯` 안에 있습니다.
- **후보함** — `내 후보 / 볼 것 / 민감한 주제 / 보류` 단추로 나눕니다. 용도 A~E 는 이름이 붙은 선택 칸입니다.
- **광산** — 정렬·채널만 밖에 두고 나머지 필터는 `필터 ▾` 안에 있습니다. HOT 네 칸은 접이식입니다.
- **관리** — 채널 / 자동으로 모으기 / 걸러내기 / 기록. 끄기·삭제는 `✏️ 고치기` 를 눌러야 나옵니다.
- **상태바** — 한 줄로 줄였고 유닛 사용량은 `자세히` 에 있습니다. 오류·한도 초과는 접혀 있어도 보입니다.

### 뱃지 위계 — 1열과 [⋯] 상세

영상 행의 지표를 두 층으로 갈랐습니다. 훑을 때 필요한 것만 남기고 나머지는 접습니다.

| 층 | 내용 |
|---|---|
| **1열** (항상) | `🅐 민감` · **배율**(등급색) · **참여**(등급색) · **포화도** `✅`/`⚠️` 만 |
| **[⋯] 상세 줄** | 침투 · 일평균/최근7일(에버그린) · 💬 진한반응 · 🗣️ 토론형 · 활력 상세(`⚠️ 쇠락 0.31x`) + 🔎 관련 · 💬 댓글 |

- **등급을 뱃지 바탕색으로** 옮겼습니다. `x3.2` 라는 숫자만으로는 좋은지 모르지만
  초록(Great)/연빨강(Low)이면 훑는 것만으로 걸러집니다. Normal 은 색을 주지 않습니다.
- **포화도는 낱말을 떼고 아이콘만** 남겼습니다 (뜻은 `title`, 개수는 [⋯] 안에).
- **채널 활력(⚠️ 쇠락 / 📈 상승)은 영상 행에서 뺐습니다.** 채널의 성질이지 그 영상의
  성질이 아니라서, 지표 줄에 섞여 있으면 "이 영상이 쇠락했다"로 읽힙니다.
  지금은 **채널명 뒤에 작은 ⚠️/📈** 로만 붙습니다 (마우스를 올리면 숫자가 나옵니다).
- `🅐 민감`은 교사 신분상 걸러야 하는 방화벽이라 1열에 남깁니다.
- **행 액션**도 같이 정리했습니다 — 기본 노출은 `⭐` `💡 아이디어로` `⋯` 셋뿐이고,
  `🔎 관련`·`💬 댓글`은 [⋯] 상세 줄로 내렸습니다. 💬 댓글은 원래대로 후보함 행에서만 켜집니다.

### 📡 신작 소음 차단

신작은 감시 채널이 올린 것을 전부 받아 오므로, 한 채널이 하루에 다섯 개를 올린 날
목록이 그 채널로 덮입니다. 상단 토글 **`[신호만(기본) / 전부]`** 로 가릅니다.

| 모드 | 동작 |
|---|---|
| **신호만** (기본) | 배율 등급 **Low 행 숨김** + **채널당 3건**까지만 펴고 나머지는 그 자리에 `이 채널 N건 더` 로 접음 |
| 전부 | 받은 그대로 |

숨기거나 접은 건수는 목록 위에 `🔇 Low 등급 28건 숨김 · 채널당 3건 초과 37건 접힘` 처럼
항상 적습니다. **조용히 줄이지 않습니다.** 💎 묵은 검증 갱도는 이미 발굴점수순이라 이 체를 걸지 않습니다.

### 폭별 레이아웃

대시보드는 폭에 따라 접힙니다. 실측 결과는 `MOBILE-CHECK.md` 참고.

| 폭 | 레이아웃 |
|---|---|
| ~640px | 글자·뱃지 축소, 필터 가로 스크롤, 관리 탭 카드형, 상세 줄 동작 버튼 전체 폭 |
| ~768px | **영상 행 3줄** (썸네일+제목 / **1열 뱃지** / 버튼), 터치 영역 44px |
| 769px~ | 데스크톱 **1줄** — 썸네일 96px \| 제목·채널·조회·날짜 \| 1열 뱃지 \| 버튼 |
| ~1179px | 버튼 라벨(`.lbl`)을 떼고 아이콘만 (라벨은 `title` 속성에 · 단 [⋯] 상세 줄은 라벨 유지) |
| 1024px~ | 지표 열 최소 220px — 뱃지가 한 개씩 세로로 흐르는 것을 막음 |

**폭 배분 사고 두 건** — 둘 다 미디어쿼리가 아니라 폭 배분 문제였습니다.

1. *데스크톱 1줄이 무너짐* (제목이 `남들에…` 로만 보이고 메타가 세로로 쌓임).
   `.wrap` 이 880px 인데 지표 열(296px 고정) + 버튼 5개가 700px 가까이 먹어
   `.meta` 가 36~117px 로 짜부라졌습니다. 컨테이너를 1240px 로 넓히고 `.tools` 를
   `flex: 0 1 auto`(줄어들 수 있게) + `min-width: auto`(제 내용보다 작아지지는 않게)로 둡니다.
   이 둘은 **반대 방향의 같은 사고**라 한쪽만 고치면 제목이 짜부라지거나 버튼이 삐져나갑니다.
2. *375px 에서 1열 뱃지가 사실상 사라짐* — 뱃지와 버튼이 같은 줄에 있는데 버튼이 전부
   44px 라, 예심 행(승격·킵·제외·💡·⋯)에서는 뱃지에 남는 폭이 **30px 남짓**이었습니다.
   "항상 보이는 열"이 안 보이면 위계를 나눈 뜻이 없으므로, ~768px 에서는
   `.metrics` 에 `flex: 1 1 100%; order: -1` 을 줘 **한 줄을 통째로** 주고 버튼을 다음 줄로 내립니다.
   (실측: 1열 최소 폭 351px / 375px 뷰포트, 가로 overflow 0)

> **`.hide` 함정** — `.hide { display: none }` 은 위쪽에 선언돼 있어, 아래에서
> `display: flex` 를 쓰는 컴포넌트를 만들면 **특정도가 같아 나중 선언이 이깁니다.**
> `.rowdet` 이 이 함정에 빠져 접어 둔 상세 줄이 전부 펴진 채로 나왔습니다.
> 새 컴포넌트에 `display` 를 줄 때는 `.컴포넌트.hide { display: none }` 을 짝으로 답니다.

| 엔드포인트 | 설명 |
|---|---|
| `GET  /api/session` | 쿠키 인증 상태 |
| `POST /api/login` | 접속 코드 확인, 30일 쿠키 발급 |
| `GET  /api/dig` | 💎 광산 › 묵은 검증 — 배율 높은 과거 영상 (기간·그룹·채널·구독자·형식·정렬) |
| `GET  /api/fresh` | 💎 광산 › 신작 — 감시 채널의 최근 30일 영상 (소음 차단은 화면에서) |
| `GET  /api/weekly` | ⚙️ 관리 › 주간 리포트 — 지난 7일 요약 JSON (섹션을 펼 때만 조회, cron 미등록) |
| `GET  /api/picks` | ⭐ 후보함 목록 + 용도별 요약 (`level`, `target` 필터) · 📥 브리핑도 이걸 씁니다 |
| `POST /api/pick` | 픽 레벨(0/1/2)·용도 태그·개념 태그 지정 |
| `GET  /api/starred` · `POST /api/star` | 옛 이름 (픽 레벨로 매핑해 그대로 동작) |
| `GET  /api/comments` | 💬 담아 둔 영상의 상위 댓글 + 요약 통계 |
| `POST /api/comments/collect` | 💬 그 영상 댓글 다시 받기 (1유닛 · 후보만) |
| `GET  /api/related` | 🔎 관련 주제 — DB 안에서만 (할당량 0 · 개념 태그 우선) |
| `POST /api/related/search` | 🔎 관련 주제 — 유튜브 전체 검색 (100유닛) |
| `GET  /api/radar` | 30점 이상 영상, 점수순 + 걸린 키워드 |
| `GET  /api/discover` | 최근 2일 내 발견 영상, 조회수순 |
| `GET  /api/tracking` | ⚙️ 관리 › 추적 중 — 영상 + 증가량 + 유형 뱃지 (섹션을 펼 때만 조회) |
| `GET  /api/hot` | 💎 광산 › HOT 네 칸 (뜨는 주제·추천 채널·해외 광맥·휴면 광산) · 📥 브리핑 요약도 이걸 씁니다 |
| `POST /api/hot/prospect` | 🔥 지금 탐사 (검색 1건당 100유닛) |
| `POST /api/audition` | 🤖 예심 다시 돌리기 (`?dry=1` 이면 세어만 봄) |
| `GET  /api/vqn` | 💎 광산 › VQN — 분야별 소재·CC BY 화면 (`lane`, `status`, `sort`, `min`, `topic`, `offset`, 분류 `sector`·`country`·`content`·`shot`·`length`·`year`) |
| `GET  /api/vqn/topics` | 💎 광산 › VQN — 여러 채널에서 터진 꾸준한 주제와 공통점 |
| `POST /api/vqn/run` | 📺 지금 찾기 (검색어 5개 · 약 510유닛, `sector`·`country` 로 좁히기) |
| `POST /api/vqn/status` · `/api/vqn/sent` | 담기·제외 · 허브로 보냄 표시 |
| `POST /api/vqn/terms` · `/api/vqn/terms/:id/toggle` | 검색어 추가 · 켜기/끄기 |
| `GET  /api/groups` · `POST` · `PATCH /:id` · `DELETE /:id` | 채널 그룹 CRUD |
| `POST /api/watch-groups` | 채널 ↔ 그룹 연결 토글 |
| `GET  /api/settings` | 그룹·채널 목록 + 급상승 on/off |
| `GET  /api/status` | 상태바 — 마지막 수집·총 영상 수·오늘 쓴 유닛 |
| `GET  /api/watches` | 감시 목록 + 최근 수집 결과 + 채널별 주간 구독 증가 |
| `POST /api/watches` | 감시 추가 (채널은 URL/핸들에서 ID 추출 · `group: {name, icon}` 이면 그 그룹에 배정, 없으면 생성) |
| `PATCH /api/watches/:id` | 채널 형식 오버라이드 |
| `POST /api/watches/:id/toggle` | 켜기/끄기 |
| `DELETE /api/watches/:id` | 삭제 |
| `POST /api/channels/refresh` | 구독자·중앙값 강제 갱신 |
| `POST /api/collect` | 수동 수집 (이미 돌고 있으면 409) |

### ⭐ 후보 관리함

훑기(발굴·신작)와 고르기(후보함)를 분리합니다. **담는 순간 목록에서 빠지므로**
같은 영상을 두 번 검토하지 않습니다.

| 픽 레벨 | 뜻 | 표시 |
|---|---|---|
| 0 | 담지 않음 | 발굴·신작 목록에 남아 있음 |
| 1 | 후보 | ⭐ · 후보함에 들어감 |
| 2 | 확정 | ❤️ · 후보함 맨 위 |

- 발굴·신작에서 **★ 을 누르면 그 자리에서 사라집니다**(낙관적 업데이트 — 실패하면 되돌아오고
  오류 메시지가 뜹니다). 상단 **`⭐ 포함 보기`** 토글을 켜면 담아 둔 것도 함께 보입니다(기본 off).
- 후보함에서 ❤️ 를 다시 누르면 ⭐ 로 내려가고, ⭐ 를 다시 누르면 후보에서 빠집니다.
- 정렬은 **❤️ 확정 먼저, 그다음 담은 날짜 역순**입니다.

#### 🤖 자동 예심 (0차 선별)

발굴 목록을 사람이 훑던 1차 스캔을 기계가 먼저 합니다. **수집이 끝날 때마다 자동 실행**되며
DB 만 보므로 할당량을 쓰지 않습니다. 통과분은 후보함 맨 위 **🤖 예심 통과(검토 대기)** 칸에
쌓이고, 각 행의 `⭐ 승격` / `✕ 제외` 만 누르면 됩니다(제외한 것은 다시 올라오지 않습니다).

| 조건 | 값 |
|---|---|
| 대상 | 롱폼 · 게시 6개월~3년 |
| 배율 | 5배 이상 |
| 침투력 | 같은 체급에서 **Great** |
| 참여율 | 자기 체급 상위 50% |
| 포화도 | 다른 채널 2곳 이하 |
| 채널 상한 | 한 채널 3건까지 |

기준은 `server.js` 의 `AUDITION` 상수에서 조절합니다. 📥 브리핑 맨 위에는
`🤖 예심 통과 N건이 검토를 기다리고 있어요` 배지가 뜨고, 누르면 후보함으로 넘어갑니다.
컬럼 추가 SQL 은 `TODO-SQL.md` **0-F** 에 있습니다.

**후보함은 네 칸으로 나뉩니다.**

| 칸 | 무엇 | 행 버튼 |
|---|---|---|
| 🤖 예심 통과 (검토 대기) | 기계가 걸러 놓은 일반 주제 | `⭐ 승격` `🤔 킵` `✕ 제외` |
| 🅐 전용 후보 | 예심은 통과했지만 **민감 주제** — A(부계정)용 | `⭐ 승격` `🤔 킵` `✕ 제외` |
| 🤔 킵 (다시 볼 것) | 지금 결정하기 애매해 미뤄 둔 것 | `⭐ 승격` `↩ 대기로` `✕ 제외` |
| ⭐ 내 후보 | 담은 것 (⭐ 후보 / ❤️ 확정) | `★` `🤍/❤️` |

`✕ 제외` 는 되돌릴 수 없고(다시 예심에 올라오지 않음), `🤔 킵` 은 언제든 되돌립니다.
킵 컬럼 SQL 은 `TODO-SQL.md` **0-G** 입니다.

#### ⚠️🅐 민감 주제 분류

교사 신분이라 **D 채널(본명·얼굴)에 올리기 어려운 주제**를 미리 갈라 둡니다.
걸러 내는 것이 아니라 **어느 채널용인지 표시**하는 장치입니다.

- 판정은 `server.js` 상단 **`SENSITIVE_KEYWORDS`** 배열의 낱말이 제목에 들어 있는지로 합니다
  (정치·선거·시위·전쟁·혐오·젠더·종교·국가감정 등). **이 배열만 고치면 기준이 바뀝니다.**
- 국가 감정은 **이름이 아니라 깎아내리는 말**을 봅니다(`저주받은` `미개한` `열등` `극혐`
  `국뽕` …). 국가 이름을 그대로 넣으면 "중국 경제 분석" 같은 정상 콘텐츠까지 걸립니다.
  대신 **`COUNTRY_RE` + `NEGATIVE_RE` 조합 규칙**이 있어, 제목에 국가명과 부정어가
  **함께** 있으면 `중국+저주` 처럼 표시하며 걸립니다(둘 중 하나만 있으면 안 걸립니다).
- 예심을 통과해도 일반 검토 대기가 아니라 **🅐 전용 후보** 칸으로 갑니다.
- 그 행에는 `⚠️🅐` 뱃지와 **걸린 낱말**이 함께 표시됩니다.
- 담을 때 용도 태그를 **A** 로 잡습니다(채널 그룹 추정보다 우선).
- 발굴·신작·HOT 목록에서도 해당 영상에 작은 **🅐** 가 붙습니다.

> 낱말 일치라 "AI 반도체 **전쟁**" 같은 비유도 걸립니다. 그래도 목록에서 사라지지는 않고
> A 로 분류될 뿐이라, 애매하면 넣어 두는 편이 안전합니다.

#### 용도 태그 A~E

행마다 A~E 칩이 붙습니다. 켜진 칩을 다시 누르면 미지정으로 돌아갑니다.
처음 담을 때 **출처 채널의 그룹 이름으로 자동 추정**해 채웁니다.

| 그룹 이름에 들어간 말 | 용도 |
|---|---|
| 시사 · 뉴스 | **A** |
| 쉬는시간 · 잡학 | **B** |
| 지식에세이 · 에세이 | **D** |
| 그 외 | 미지정(null) |

매핑은 `server.js` 의 `TARGET_BY_GROUP` 에서 고칩니다. 후보함 상단에 용도별 개수가
요약으로 뜨고, 그 칩으로 필터도 겁니다. `[아이디어로]` 복사는 용도가 있으면
`[D] 제목 | URL` 형식으로 나갑니다.

> 컬럼 추가 SQL 은 `TODO-SQL.md` **0-A** 에 있습니다. 실행 전에는 후보함이 옛 즐겨찾기를
> 그대로 보여주고, 픽 변경은 503 으로 안내합니다. 나머지 기능은 정상입니다.

#### 개념 태그

후보함 행의 **제목 아래**에 붙는 입력칸입니다. 제목에서 기계적으로 뽑은 낱말보다
사람이 붙인 주제어가 정확해서, `🔎 관련` 탐색이 **태그를 먼저** 검색어로 씁니다.

| 항목 | 동작 |
|---|---|
| 입력 | **쉼표로 여러 개**를 한 번에. `Enter` 또는 입력칸 밖을 누르면 저장 |
| 정리 | 앞뒤 공백·`#` 제거, 대소문자 무시 중복 제거, 태그당 24자 · 영상당 8개까지 |
| 태그 칩 | 누르면 그 태그로 관련 탐색, `×` 는 그 태그만 빼기 |
| `[아이디어로]` 복사 | `[D] 제목 \| URL \| #고독 #쇼펜하우어` |

한도는 `server.js` 의 `CONCEPT_MAX` · `CONCEPT_LEN` 에서 고칩니다.
태그가 없으면 관련 탐색은 지금까지처럼 제목에서 낱말을 뽑아 씁니다.

```sql
alter table public.yt_videos add column if not exists concept_tags text[];
create index if not exists yt_videos_concept_tags_gin
  on public.yt_videos using gin (concept_tags);
```

> SQL 실행 전에는 입력칸이 아예 보이지 않습니다(`/api/picks` 가 `concept_ready: false`).
> 전문은 `TODO-SQL.md` **0-B** 에 있습니다.

#### 💬 댓글 수집

후보로 담은 영상만 댓글을 모읍니다. 목록 전체를 받으면 할당량이 남아나지 않습니다.
`commentThreads.list` 는 **호출당 1유닛**이라 영상 1건 = 1유닛입니다.

| 언제 | 무엇을 |
|---|---|
| ⭐ 담는 순간 | 상위 댓글 50개(관련성순) 1회 수집 — 픽 응답을 붙잡지 않고 뒤에서 |
| 주 1회 (월 04:00) | 담아 둔 영상 중 마지막 수집이 7일 지난 것만, 한 번에 최대 100유닛 |
| 수동 | 댓글 패널의 `↻ 갱신 (1유닛)` |

다시 받으면 같은 댓글은 **좋아요·답글 수만 갱신**되고 새 댓글만 늘어납니다.
후보함 행의 `💬 댓글` 을 누르면 패널이 열립니다.

- 상단 요약: **총 수집 수 · 🙋 요청 신호 · 🤝 공감 신호 · 👑 좋아요 1위**
- 요청 신호 = `해주세요` `알려주세요` `궁금`, 공감 신호 = `저도` `공감` `내 얘기`
  (낱말은 `server.js` 의 `REQUEST_SIGNALS` · `EMPATHY_SIGNALS` 배열에서 고칩니다)
- `📋 댓글 복사` 는 **상위 30개**를 제목·URL·요약과 함께 텍스트로 복사합니다 (Claude 에게 넘겨 분석용)
- 오늘 댓글에 쓴 유닛은 상태바 `⚡ 오늘` 옆에 `(💬 N)` 으로 따로 표시됩니다

```sql
create table if not exists public.yt_comments (
  video_id text not null references public.yt_videos(video_id) on delete cascade,
  comment_id text primary key,
  text text, like_count int not null default 0, reply_count int not null default 0,
  published_at timestamptz, collected_at timestamptz not null default now()
);
create index if not exists yt_comments_video_likes_idx
  on public.yt_comments (video_id, like_count desc);
alter table public.yt_comments enable row level security; -- 정책 없음 = 서버 전용
```

> 실행 전에는 패널이 안내만 띄우고, 수집 시도는 503 으로 막힙니다.
> 전문은 `TODO-SQL.md` **0-C** 에 있습니다.

### 🔥 HOT — 감시망 밖

감시 채널 안쪽만 보면 이미 아는 광맥만 계속 파게 됩니다. 🔥 HOT 갱도는 바깥을 봅니다.
세 칸으로 나뉘고, **첫 칸은 할당량을 쓰지 않습니다**(이미 모은 DB 로 만듭니다).

| 칸 | 무엇 | 비용 |
|---|---|---|
| 🔥 지금 뜨는 주제 | 최근 90일 게시 영상 중 배율·침투 상위 | 0 |
| 📺 추천 채널 | 탐사로 걸린 **감시망 밖 채널**을 채널 단위로 묶음 — `광맥 N개 발견`·구독자·침투력·대표작 2편·`+ 감시 추가` | 탐사 때만 |
| 🌍 해외 광맥 | 영어 검색어로 찾은 아웃라이어 **영상 목록**. **국내에서 몇 곳이 다뤘는지**를 같이 표시 | 탐사 때만 |

**해외는 영상 단위, 채널 추적은 반복 검증 뒤에.** 해외 검색은 한 번에 처음 보는 채널이
수십 개씩 딸려 옵니다. 그중 한 편이 터진 것은 *그 주제*가 터진 것이지 *그 채널*이 좋은 것이
아닙니다. 그래서 두 칸의 문턱을 다르게 둡니다.

| | 📺 추천 채널로 올라오는 조건 | 그 칸에서 할 수 있는 것 |
|---|---|---|
| 국내 채널 | 광맥 **1개** | `+ 감시 추가` |
| 🌍 해외 채널 | 탐사 누적으로 광맥 **`HOT.GLOBAL_PROMOTE`(기본 2)개 이상** | `+ 감시 추가` |
| 🌍 해외 광맥(영상) | — | ⭐ 담기 · 💡 아이디어로 **둘뿐** (감시 추가 버튼 없음) |

- **광맥** = 조회수가 구독자 수를 넘겼거나(`HOT.OUTLIER_REACH`) 조회수 5만 이상
  (`HOT.OUTLIER_VIEWS`)인 영상. 채널 승격과 해외 영상 목록이 **같은 잣대**를 씁니다.
- 추천 채널은 **광맥 수 내림차순**(같으면 침투력순)으로 정렬합니다. 대표작도 광맥부터 보여 줍니다.
- 🌍 해외 채널을 `+ 감시 추가` 하면 국내 채널과 **똑같이** 신작·백카탈로그 수집 대상이 되고,
  **🌍 해외 그룹에 자동 배정**됩니다(그룹이 없으면 그때 만듭니다 — 시드).
  `POST /api/watches` 에 `group: { name, icon }` 을 함께 보내면 되고, 그룹 배정이 실패해도
  감시 추가 자체는 되돌리지 않습니다(응답의 `group_error` 로 알려 줍니다).

- **탐사**는 `🔥 지금 탐사` 버튼(비용을 버튼에 표시)과 **일요일 저녁 20:00 주 1회**(기본 on,
  `⚙️ 관리` 에서 끔)로 돕니다. 검색 1건당 **100유닛**이라 자동은 주 1회뿐입니다.
- 국내 검색어는 **후보함·발굴 상위 제목에서 자동 추출**합니다(이미 감시 중인 채널
  이름은 제외). 해외 검색어는 `HOT_KEYWORD_PAIRS` 상수의 국문↔영문 쌍입니다:
  자기계발→`self improvement` · 뇌과학→`neuroscience` · 습관→`habits` ·
  심리학→`psychology` · 동기부여→`motivation` · 미루기→`procrastination`.
  이 배열만 고치면 탐사 대상이 바뀝니다(앞에서 `HOT.EN_TERMS` 개만 씁니다).
- `국내 N개 채널이 다룸` 은 그 검색어의 **국문 짝**으로 포화도 로직을 그대로 돌린 값입니다.
  국내에서 덜 다뤄진 것이 위로 옵니다.
- 결과는 **롱폼만** 남깁니다(`HOT.FORMATS`). 조회수순 검색은 그대로 두면 해시태그
  쇼츠가 화면을 덮습니다 — 실측에서 상위 30건이 전부 쇼츠였습니다.
- 해외 영상도 ⭐ 로 후보함에 담을 수 있고, 제목 앞에 **🌍** 가 붙습니다.
  `[아이디어로]` 복사는 `[해외] 원제 | URL` 형식으로 나갑니다.
- 발견한 채널의 구독자 수는 `yt_channels` 에 캐시합니다(50개당 1유닛).
  감시 채널이 아니므로 배율(`recent_median_views`)은 계산하지 않습니다.

**1회 탐사 비용** = (국내 `HOT.KR_TERMS` + 해외 `HOT.EN_TERMS`) × 101유닛 + 채널 조회 몇 유닛
+ 휴면 판정(아래) 몇십 유닛. 기본값(3+3)이면 약 **608유닛**입니다.

### 📺 VQN — 분야별 소재와 CC BY 화면

코드는 `vqn.js`, 검색어는 `yt_vqn_terms` 표, 만드는 SQL 은 `TODO-SQL.md` 0-J 입니다.
`yt_videos` 와 섞지 않으므로 배율·예심·브리핑에는 영향을 주지 않습니다.

| 칸 | 무엇 | 조건 |
|---|---|---|
| 🔥 소재 | 최근 3년 · 4~20분 영상 | 조회 10만 이상이면서 구독자 수 이상. 100만 이상이면 구독자의 0.3배부터 |
| 📚 꾸준한 주제 | 소재에서 뽑은 주제 | 서로 다른 채널 3곳 이상, 영상 4개 이상 |
| 🎬 CC BY 화면 | 2025년 이후 · HD | `videos.list` 의 `status.license` 가 `creativeCommon`. 조회수는 보지 않음 |

- 매일 07:30(한국 시간)에 소재 20개 + CC BY 10개를 오래 안 돌린 검색어부터 돌립니다.
  검색어 1개 = 약 102유닛. 숫자는 `vqn.js` 의 `VQN` 상수에서 고칩니다.
- 무엇을 보이고 어떤 순서로 놓을지는 `vqn-rank.js` 가 정합니다. 기준에 안 맞는 예전 영상은 지우지 않고 숨기며,
  `전부 보기` 로 볼 수 있습니다. 담거나 제외한 영상은 거르지 않습니다. `vqn-site/vqn-rank.js` 와 똑같이 두세요.
- 꾸준한 주제는 제목에 주제 이름이 들어간 영상만 세어 **언제나 / 때 되면(두 달에 절반 이상, 두 해 이상) / 요즘(90일에 60%)** 으로 나눕니다.
  공통점(함께 나오는 말·제목 특징·길이)은 제목 글자로 센 것이라 참고용입니다.
- 환경변수 `VQN_SEED_TERMS`(`[["분야","주제","검색어"], …]`)에 적은 검색어는 서버가 뜰 때 없는 것만 넣습니다.
- 찾은 영상에는 나라·내용·촬영 꼬리표가 저절로 붙습니다(`vqn-tags.js`). 제목·채널 이름·검색어·설명의
  글자만 보므로 유닛을 쓰지 않고, 틀릴 수 있습니다. 규칙을 고치면 `TAG_VERSION` 을 올리세요 —
  서버가 뜬 뒤 VQN 칸을 처음 열 때 예전 영상까지 다시 붙입니다. `cc_flags` 에 함께 두므로 SQL 은 필요 없습니다.
- 분야·나라를 고르고 `지금 찾기` 를 누르면 거기에 맞는 검색어만 돌립니다.
- `+ 채널 감시` 를 누른 채널은 기존 감시 목록의 `📺 VQN` 그룹으로 들어갑니다.
- `🔗 허브에서 보기` 를 누르면 취재 허브의 `▶ 유튜브 목록` 이 이 서버를 바로 읽습니다(기기마다 한 번 연결).
  허브는 `VQN_HUB_URL` 주소에서만, 전용 열쇠(`x-vqn-key`)로 목록 보기와 담기·제외만 할 수 있습니다.
  `ACCESS_CODE` 를 바꾸면 열쇠도 바뀌므로 다시 연결해야 합니다.
- `📤 취재 허브로 보내기` 는 환경변수 `VQN_HUB_URL` 이 있을 때만 보입니다.
- 환경변수 `VQN_SITE_URL`(VQN 전용 사이트 주소)이 있으면 매일 찾기와 허브 연결은 전용 사이트가 맡습니다. 이 칸은 그대로 보고 담고 손으로 찾을 수 있습니다.
  담은 영상 정보를 주소의 `#` 뒤에 실어 새 창을 열 뿐, 토큰은 쓰지 않습니다.

### 📰 뉴스 — 많이 본 뉴스와 참고 채널

코드는 `news.js`, 표는 `yt_news_channels` · `yt_news_videos`, 만드는 SQL 은 `TODO-SQL.md` 0-K 입니다.
방송사는 하루에 영상을 100개 넘게 올려서 감시망(`yt_watches`)에 넣으면 신작·배율·예심이 뉴스로 덮입니다. 그래서 따로 모읍니다.

| 칸 | 무엇 | 조건 |
|---|---|---|
| 🔥 많이 본 영상 | 모으는 채널의 영상 | 조회 10만 이상이면서 그 채널 평소의 3배 · 구독자보다 많이 봄 · 100만 이상 중 하나 |
| 📡 모으는 채널 | 처음 25곳 + 넣은 채널 | 주소나 @핸들로 더하고, 갈래를 바꾸고, 뺄 수 있음 |
| 🔎 채널 늘리기 | 기준에 맞는 채널 | 최근 50개 중 3개 이상이 VQN 소재 기준을 넘김. 정치·사건 40%, 음악·게임·스포츠 50% 를 넘거나 90일 넘게 쉬면 뺌 |

- **매일 08:10(한국 시간)** 최근 4일 영상을 다시 읽습니다. 뉴스는 사나흘이면 조회수가 거의 다 찹니다.
  처음 넣은 채널은 최근 30일과 역대 많이 본 100개를 읽습니다. 쇼츠(1분 미만)와 생중계는 뺍니다.
- `🔎 영상 더 찾기` 는 누를 때마다 고른 기간·갈래·채널 안에서 **아직 안 읽은 옛 영상**으로 거슬러 갑니다. 한 번에 약 400유닛이고,
  오늘 사용량이 8,500에 닿으면 멈춥니다. 최근 영상을 읽은 지 6시간이 지났으면 그것부터 읽습니다. `역대` 는 많이 본 순 목록도 더 깊이 읽습니다.
  채널마다 어디까지 읽었는지는 `yt_news_channels.why` 의 `dig` 에 적어 두어 다음에 그 뒤부터 잇습니다.
- 늘리기는 **후보함에 담은 영상 · VQN 에 걸린 소재(유닛 0)** 와 **관심 키워드 · 담은 영상 제목의 말로 검색 3번** 에서 출발합니다.
  감시 중이거나 관심없음을 누른 채널은 권하지 않습니다. 토요일 08:40 에 저절로 한 번, 버튼으로 언제든 돕니다.
- `정치·사건·연예` 제목은 기본으로 가리고 몇 건인지 적습니다. `news.js` 의 `HARD_RE` 와 `SENSITIVE_KEYWORDS` · 제외 키워드를 같이 봅니다.
- `여러 채널에서 함께 터진 말` 은 서로 다른 채널 3곳 이상의 제목에 나온 말입니다.
- `⭐ 담기` 는 다른 목록과 똑같이 후보함으로 가고 댓글도 모읍니다.
- 긴 영상 목록(`UULF…`)과 많이 본 목록(`UULP…`)은 유튜브 문서에 없는 재생목록 이름입니다. 막히면 전체 업로드 목록과 검색으로 대신합니다.
- 처음 한 번 약 600유닛, 그다음부터 하루 200~300유닛입니다. 숫자와 기준은 `news.js` 의 `NEWS` · `FIT` 에서 고칩니다.

### 🚫 관심없음 — 추천에서 6개월 밀어내기

추천 채널 카드의 `🚫 관심없음` 을 누르면 그 채널이 **6개월**(`DISMISS_MONTHS`) 동안
📺 추천 채널과 💀 휴면 광산에서 빠집니다. 지우는 게 아니라 `until` 을 적어 두는 쿨다운이라
기한이 지나면 알아서 다시 올라옵니다.

- 누르면 **즉시 화면에서 사라지고**(낙관적) `되돌리기` 토스트가 3초 뜹니다.
  서버가 거절하면 지운 행을 도로 붙입니다.
- **빠진 만큼 차순위가 올라와 목록 길이가 유지됩니다.** 자르기(`slice`) *전에* 걸러내기
  때문입니다 — 따로 채워 넣는 코드도, 추가 API 호출도 없습니다.
  (뒤에서 거르면 20개 목록이 17개로 줄어듭니다. 실측 테스트로 두 순서를 비교해 뒀습니다)
- 같은 채널을 또 누르면 기간을 다시 6개월로 셉니다.
- 만료된 행은 **조회에서 무시**만 하고 실제 삭제는 수집 사이클에서 합니다 —
  읽기만 하는 요청이 쓰기를 하지 않게 하려는 것입니다.
- ⚙️ 관리의 `🚫 관심없음 목록 (N)` 접이식 칸에서 해제 예정일을 보고 `지금 해제` 할 수 있습니다.

**SQL 은 `TODO-SQL.md` 0-I 를 실행해야 합니다.** 실행 전에는 버튼이 503 으로 안내하고
나머지는 그대로 돕니다.

### 💀 휴면 광산 — 멈춘 채널의 검증된 과거

마지막 업로드가 오래됐는데 **히트작이 있는** 채널입니다. 주제는 이미 통했는데 사람이
떠난 광산이라, 그 과거 영상이 통째로 검증된 소재입니다. 신작이 없으니 한 번 캐면 끝이고,
그래서 수집 비용도 1회성입니다. 판정 기준은 `server.js` 의 `DORMANT` 상수입니다.

| 등급 | 조건 |
|---|---|
| 😴 휴면 | 마지막 업로드 **`MIN_DAYS`(90)일 ~ `DEAD_DAYS`(365)일** |
| 💀 완전 휴면 | 마지막 업로드 **1년 이상** |
| 히트작 | 최고 조회수가 **구독자의 `HIT_REACH`(3)배 이상** 또는 **`HIT_VIEWS`(50만) 이상** |

- **판정은 두 단계**입니다. ① DB 에 쌓인 영상의 최신 게시일로 후보를 추리고(할당량 0)
  ② `🔥 지금 탐사` 때 그 후보의 **실제 마지막 업로드**를 확인해 `yt_channels` 에 캐시합니다.
  확인 비용은 **채널당 약 1유닛**(업로드 재생목록 조회 50채널당 1 + `playlistItems` 1건당 1)
  이고, 한 번에 `CHECK_BUDGET`(20)개까지만, 한 채널은 `RECHECK_H`(주 1회)마다 한 번만 묻습니다.
- ①만 거친 값에는 **추정** 표시가 붙습니다. 감시 중인 채널은 업로드 목록을 통째로 훑으므로
  추정도 정확하지만, HOT 으로 발견한 채널은 **조회수순** 검색 결과뿐이라 실제보다 오래돼
  보일 수 있습니다. 그래서 **확인되지 않은 비감시 채널은 목록에 올리지 않습니다**
  (잘못 캐면 유닛만 버립니다).
- `⛏ 백카탈로그 채굴` 을 누르면 감시에 넣되 **`backlog_only = true`** 라 신작 수집에서
  빠집니다. 캔 영상은 💎 묵은 검증 갱도에 그대로 합류하고(배율·지표 계산 동일),
  **💀 휴면 광산** 그룹에 자동 배정됩니다.
- 같은 판정을 **기존 감시망에도** 적용합니다 — ⚙️ 관리와 갱도 채널 필터의 휴면 채널에
  💀/😴 가 붙습니다.

> `yt_watches` 에는 `(type, value)` 유니크 제약이 없습니다. 채널 추가·채굴 모두
> **넣기 전에 직접 중복을 확인**합니다. DB 오류에 기대면 같은 채널이 두 번 들어가
> 수집이 두 배로 돕니다(실측으로 확인).

**SQL 은 `TODO-SQL.md` 0-H 를 실행해야 합니다.** 실행 전에는 판정이 추정으로만 돌고
채굴이 일반 감시 추가로 넘어갑니다(화면이 그 사실을 알려 줍니다).

### 상태바

상단에 항상 붙어 있는 한 줄입니다. `/api/status` 를 60초마다(수집 중에는 5초마다) 읽습니다.

| 칸 | 내용 |
|---|---|
| ⏱ 마지막 수집 | 시각. 수집이 도는 중이면 점멸하는 `수집 중...` 으로 바뀝니다 |
| 🎞 영상 | `yt_videos` 총 행 수 |
| ⚡ 오늘 | 오늘 쓴 유닛 / 10,000 + 사용률 막대 (70% 주황, 90% 빨강) |

오늘 쓴 유닛은 **`yt_quota_log` 테이블에 한 줄씩** 남고, 상태바는 그것을
**태평양 날짜 기준으로 합산**해 보여 줍니다. 같은 API 키를 Railway·집·학교에서 함께 쓰므로
어디서 썼든 한 숫자로 모입니다. 테이블이 없으면 예전처럼 이 서버의
`logs/units-YYYY-MM-DD.json` 만 세고 옆에 `(이 서버만)` 이 붙습니다.

수집·채널 갱신·`유튜브 전체에서 찾기`·채널 추가(검색 폴백)·댓글 수집이 모두 합산되며,
툴팁에 항목별 내역이 나옵니다. **YouTube 가 세는 값이 아니라 이 앱이 센 값**이므로 참고치입니다.

> **할당량이 바닥나면** — 응답이 429 로 바뀌고 이렇게 안내합니다:
> *할당량은 이 앱이 아니라 같은 API 키를 쓰는 **구글 클라우드 프로젝트 전체 기준**이며,
> **태평양 자정(한국 시간 오후 4~5시경)** 에 리셋됩니다.*
> 수집 중이었다면 그 사이클만 접고 다음 주기에 다시 시도합니다.

```sql
create table if not exists public.yt_quota_log (
  id bigserial primary key,
  units int not null,
  source text,
  used_at timestamptz not null default now()
);
create index if not exists yt_quota_log_used_idx on public.yt_quota_log (used_at desc);
alter table public.yt_quota_log enable row level security; -- 정책 없음 = 서버 전용
```

💎 묵은 검증 갱도의 `⬇️ CSV` 는 서버를 다시 부르지 않고 **화면에 그려진 목록 그대로**
내보냅니다(제목·채널·조회수·배율·침투·참여·게시일·URL). 엑셀 한글 깨짐 방지로
BOM 을 붙이고, `=`·`+`·`-`·`@` 로 시작하는 제목은 수식으로 실행되지 않게 막습니다.

---

## 7. 지표 정의

모든 지표는 **수집된 DB 만으로** 계산합니다. 화면을 열 때 API 를 부르지 않습니다.

| 지표 | 식 | 읽는 법 |
|---|---|---|
| **배율** | 조회수 ÷ (같은 채널·같은 형식의 최근 조회수 중앙값) | 3배 = 그 채널 평소의 3배로 터짐 |
| **침투력** | 조회수 ÷ 구독자수 | 1.0 초과 = 구독자 밖으로 퍼진 영상<br>**등급은 같은 체급 내 상대평가** |
| **참여율** | (좋아요 + 댓글 × `COMMENT_WEIGHT`) ÷ 조회수 × 100 (%) | 조회수 대비 반응의 양 |
| **발굴점수** | `log(1+배율) × 침투력_체급백분위 × (1 + 참여율 / ENGAGE_DIVISOR)` | 묵은 검증 갱도 기본 정렬 |
| **채널활력** | **최근 90일 조회수 중앙값 ÷ 그 이전 90일 조회수 중앙값** | 0.5 미만 ⚠️ 쇠락 · 1.5 이상 📈 상승 |
| **에버그린** | 일평균 = 조회수 ÷ 게시 후 경과일<br>최근 증가량 = 최신 스냅샷 − 7일 전 근처 스냅샷 | 아직도 도는 영상인지 |
| **토론성** | 댓글 ÷ 좋아요 ≥ `DEBATE_RATIO` | 🗣️ 반응이 말로 나오는 주제 |
| **주제 포화도** | 그 핵심어를 최근 90일에 다룬 **다른 채널 수** | ✅ 공백 / ⚠️ 경쟁 |

### 체급 보정 — 구독자 구간

침투력은 **구독자 수에 직접 매인 지표**입니다. 100만 채널의 침투력 0.5 와
1만 채널의 0.5 는 전혀 다른 사건인데 한 줄로 세우면 큰 채널이 늘 아래에 깔립니다.
그래서 침투력은 **같은 체급 안에서만** 비교합니다.
(활력은 자기 과거와의 비교라 채널 크기와 무관합니다 — 아래 별도 절 참고.)

| 체급 | 구독자 |
|---|---|
| `t1` | ~5만 |
| `t2` | 5~30만 |
| `t3` | 30~100만 |
| `t4` | 100만+ |

체급이 바꾸는 것은 둘입니다. **숫자 자체는 보정하지 않고 그대로 표시합니다.**

| 대상 | 보정 방식 |
|---|---|
| 침투력 등급 | 전체가 아니라 **같은 체급 안에서** 상위 25% / 중간 / 하위 25% |
| 발굴점수 | `log(1+침투력)` 대신 **체급 내 백분위(0~1)** 를 곱한다. 최하위도 `REACH_PCT_FLOOR`(0.25) 만큼은 인정해 점수가 통째로 0 이 되지 않게 한다 |

- 체급 표본이 `GRADE_MIN_SAMPLE`(8)건 미만이면 그 체급은 등급을 비우고 숫자만 보여줍니다.
- 구독자 수를 아직 모르는 채널은 체급이 없어 등급에서 빠지고, 발굴점수에는 중립값(0.5)이 들어갑니다.
- 좌측 `구독자` 필터(전체 / ~5만 / 5~30만 / 30만+)는 **사용자가 고르는 범위**라 체급과 별개입니다.
  필터를 걸면 그 안에서 다시 체급이 나뉩니다.

### 채널 활력 — 자기 과거 대비

**활력 = 최근 90일 조회수 중앙값 ÷ 그 이전 90일 조회수 중앙값.**
구독자 수를 쓰지 않으므로 채널 크기와 무관합니다.

| 값 | 표시 |
|---|---|
| `< TREND_DECLINE`(0.5) | **⚠️ 쇠락** — 최근 성적이 반년 전의 절반도 안 된다 |
| `≥ TREND_RISE`(1.5) | **📈 상승** — 최근 성적이 반년 전의 1.5배 이상 |
| 그 사이 | 표시 없음 |
| 어느 한쪽 구간 영상이 `TREND_MIN_SAMPLE`(5)편 미만 | **판정 보류** — 표시 없음 |

이전 구간 중앙값이 0 이면 비율을 낼 수 없어 역시 판정 보류입니다.

> **왜 바꿨나** — 예전 정의는 `최근 90일 중앙값 ÷ 구독자수` 였습니다. 그 식은
> 방송사 아카이브 채널을 상시로 ⚠️ 로 만듭니다. `EBSDocumentary` 는 구독자 543만이라
> 무엇을 올려도 비율이 0.0033 이었지, 채널이 죽은 게 아니었습니다. 체급별 상대평가로
> 바꿔 봐도 EBS 는 자기 체급 중앙값의 1/33 이라 여전히 걸렸습니다.
> 자기 과거와 견주면 "요즘 성적이 떨어지고 있나" 라는 원래 물음에 그대로 답하면서
> 채널 크기에서 자유로워집니다.

계산은 180일치 영상을 한 번 훑어 채널별로 두 구간의 중앙값을 냅니다.
결과는 메모리에 두고 서버가 켜질 때와 수집이 끝날 때 새로 계산합니다. `TREND_TTL_MIN`(12시간)이
지났으면 화면에는 이전 값을 바로 주고 뒤에서 새로 계산합니다. 휴면 판정도 같은 훑기에서 함께 나옵니다.
DB 컬럼을 쓰지 않으므로 **추가 SQL 이 필요 없습니다.**

### 등급 — Great / Normal / Low

배율·침투·참여 숫자 옆에는 **지금 보고 있는 목록의 분포 기준** 등급이 함께 붙습니다.

| 등급 | 기준 | 색 |
|---|---|---|
| **Great** | 그 지표 상위 25% (≥ p75) | 초록 |
| **Normal** | 중간 50% | 회색 |
| **Low** | 하위 25% (≤ p25) | 연빨강 |

> **침투력 등급만은 전체 분포가 아니라 같은 체급(구독자 구간) 안에서의 상대평가입니다.**
> `침투` 뱃지는 [⋯] 상세 줄에 있고, 마우스를 올리면 체급과 그 안에서의 순위가 나옵니다.
> 배율·참여율은 구독자 수와 무관한 지표라 전체 분포 그대로 봅니다.

- 절대 기준(예: "배율 3배 이상은 좋음")은 채널 성격에 따라 금방 무의미해집니다.
  그래서 고정 문턱값 대신 **분포**로 줄 세웁니다.
- 세 지표는 축이 다르므로 **각자의 분포로 따로** 판정합니다.
- 등급은 화면에 나가는 80건이 아니라 **필터를 통과한 후보 전체**로 계산합니다.
  (80건만 보면 분포가 좁아져 등급이 뭉갭니다)
- 표본이 **8건 미만**이면 사분위가 의미 없어 등급을 비우고 숫자만 보여줍니다.
- 적용 범위는 💎 광산의 세 갱도(묵은 검증·신작·HOT)와 📥 브리핑의 예심 행입니다.
  ⭐ 후보함과 📊 주간 리포트는 목록 성격상 분포가 의미 없어 숫자만 나옵니다.
- 등급은 **뱃지 바탕색**으로도 나타납니다 (Great 초록 / Low 연빨강 / Normal 무색).
  📡 신작의 `신호만` 모드가 감추는 것이 바로 이 **배율 Low** 행입니다.

> **⭐ 은 모든 목록에서 같게 동작합니다.** 어디서 눌러도 그 자리에서 사라지고
> 후보함으로 갑니다(낙관적 업데이트 — 실패하면 되돌아옵니다). 목록 상단의
> `⭐ 포함 보기` 를 켜면 담아 둔 것도 함께 보입니다. **후보함이 유일한 별 모음입니다.**

> **배율에 로그를 씌운 이유** — 배율과 침투력은 같은 방향으로 커집니다
> (구독자 대비 조회수가 폭발하는 채널). 곱을 그대로 쓰면 점수가 제곱으로 튀어
> 한 채널이 목록을 독점합니다. 로그로 완충하고, 그 위에 `PER_CHANNEL_CAP` 으로
> 한 채널의 노출 개수까지 제한합니다.

**배율은 형식별로 따로 계산합니다.** 쇼츠 조회수가 롱폼 중앙값을 왜곡하기 때문입니다.
표본이 5개 미만인 채널·형식은 배율을 내지 않습니다(빈 값).

상수는 전부 `server.js` 상단 `METRIC` 한 곳에 있습니다.

| 상수 | 기본값 | 뜻 |
|---|---|---|
| `ENGAGE_DIVISOR` | 5 | 참여율이 발굴점수에 기여하는 정도 (클수록 영향 작아짐) |
| `PER_CHANNEL_CAP` | 3 | 발굴 목록에서 한 채널이 차지할 수 있는 최대 개수 |
| `COMMENT_WEIGHT` | 3 | 댓글 1개를 좋아요 몇 개로 볼지 |
| `TREND_WINDOW_D` | 90 | 활력 한 구간 길이(일). 최근 N일 vs 그 이전 N일 |
| `TREND_MIN_SAMPLE` | 5 | 각 구간에 영상이 이만큼은 있어야 판정 |
| `TREND_DECLINE` | 0.5 | 이 아래면 ⚠️ 쇠락 |
| `TREND_RISE` | 1.5 | 이 위면 📈 상승 |
| `TREND_TTL_MIN` | 720 | 활력·휴면 계산 유지(분) |
| `REACH_PCT_FLOOR` | 0.25 | 발굴점수의 침투력 항 하한 |
| `HOT_ENGAGE_PCTL` | 0.75 | 참여율 상위 25% 에 💬 진한반응 |
| `CHANNEL_TTL_H` | 24 | 구독자 수 갱신 주기(시간) |
| `MEDIAN_WINDOW_D` | 90 | 채널활력용 최근 N일 |
| `DEBATE_RATIO` | 0.15 | 🗣️ 토론형 기준 |
| `VELOCITY_WINDOW_D` | 7 | 에버그린 증가량 창(일) |
| `SATURATION_WINDOW_D` | 90 | 포화도를 볼 최근 N일 |
| `SATURATION_WARN` | 2 | 다른 채널 이만큼부터 ⚠️ |
| `WEEKLY_TOP` / `WEEKLY_DIG_MIN` / `WEEKLY_DIG_MAX` | 10 / 5 / 20 | 주간 리포트 상위 개수·최소 배율·발굴 최대 개수 |

### 📊 주간 리포트

`/api/weekly` 는 지난 7일을 세 덩어리로 묶어 돌려줍니다. **cron 에 걸지 않습니다** —
⚙️ 관리 탭의 접이식 섹션을 **펼 때만** 계산하고, DB 만 읽으므로 할당량을 쓰지 않습니다.

| 항목 | 기준 |
|---|---|
| 신작 성과 상위 10 | 감시 채널의 최근 7일 **게시분**, 배율순(동률이면 조회수) |
| 새로 발굴된 배율 5배+ | 최근 7일 **`first_seen_at`** 기준 — 발굴 대상은 과거 영상이라 "이번 주에 눈에 띈" 것을 본다 |
| 즐겨찾기 | 전체 수 + 이번 주 추가분(`starred_at`) |

---

## 8. 그룹 체계

채널을 주제별로 묶어 💎 묵은 검증·📡 신작 갱도에서 한 번에 걸러 보기 위한 장치입니다.

- `yt_groups` (그룹) ↔ `yt_watch_groups` (연결) ↔ `yt_watches` (채널) — **다대다**입니다.
  한 채널이 여러 그룹에 동시에 속할 수 있고, 그때는 각 그룹 섹션에 모두 나옵니다.
- 그룹을 지워도 **채널은 남습니다.** 연결만 끊깁니다 (`on delete cascade`).
- 어느 그룹에도 안 든 채널은 `⚙️ 관리` 의 **📂 미분류** 섹션에 모입니다.
- 그룹은 분류 전용입니다. **API 를 추가로 부르지 않아 할당량과 무관합니다.**

필터는 그룹 → 채널 → 구독자대 → 형식 순으로 좁혀집니다. 넷은 서로 독립이라
겹쳐 쓸 수 있습니다(예: `📁 자기계발` 그룹 + `~5만` 구독자 + `롱폼`).

| 필터 | 값 |
|---|---|
| 그룹 | 전체 / 사용자가 만든 그룹 |
| 채널 | 전체 / 개별 채널 (선택 시 `PER_CHANNEL_CAP` 해제) |
| 구독자 | 전체 / ~5만 / 5~30만 / 30만+ |
| 형식 | 롱폼(기본) / 미드(1~3분) / 쇼츠 / 전체 |

`format_override` 가 걸린 채널은 재생시간과 무관하게 그 형식으로 봅니다
(1분짜리를 정규 콘텐츠로 올리는 채널용).

### 주간 구독 증가

`⚙️ 관리` 의 채널 줄에 `주간 구독 +1.2천` 칩이 붙습니다.

- `yt_channels` 에는 구독자 **최신값만** 남아 덮어써지므로, 추이는
  `yt_channel_snapshots` 에 **하루 1건씩** 따로 쌓습니다.
- 기록 시점은 구독자 갱신과 같습니다(`CHANNEL_TTL_H` = 24시간).
  같은 날 기록이 있으면 건너뛰므로 강제 갱신을 눌러도 하루 1건입니다.
- 최근 8일치 중 (가장 최근 − 가장 오래된) 값이며, 6일치가 안 차면 `측정 중` 입니다.
- 이미 부르던 `channels.list` 응답을 저장할 뿐이라 **할당량을 더 쓰지 않습니다.**
- ⚠️ **테이블 생성 SQL 은 `TODO-SQL.md` 에 있습니다.** 실행 전에는 칩만 안 보이고
  나머지 기능은 정상 동작합니다.

### 1-d. 발굴 지표 (v0.4 추가분)

```sql
create table if not exists public.yt_channels (
  channel_id text primary key,
  title text,
  subscriber_count bigint default 0,
  recent_median_views bigint default 0,
  updated_at timestamptz default now()
);
```

> 이 절은 v0.4 당시 기록입니다. **현재 식은 7장 「지표 정의」를 보세요.**
> 침투력 등급은 체급 상대평가로, 채널활력은 `최근 90일 ÷ 이전 90일` 로 바뀌었고,
> 발굴점수의 침투력 항은 체급 내 백분위로 바뀌었습니다.

| 지표 | 식 (v0.4 당시) |
|---|---|
| 침투력 | 조회수 / 구독자수 (1.0 초과 = 구독자 밖으로 확산) |
| 참여율 | (좋아요 + 댓글×3) / 조회수 × 100 (%) |
| 채널활력 | 최근 90일 조회수 중앙값 / 구독자수 |
| 발굴점수 | 배율 × 침투력 × (1 + 참여율/5) |

상수는 `server.js` 상단 `METRIC` 에서 조정합니다.
구독자 수는 `channels.list` 로 하루 1회 갱신합니다 (50개당 1유닛).
`yt_channels.recent_median_views` 는 지금도 갱신되지만 활력 계산에는 쓰이지 않습니다
(활력은 `yt_videos` 를 직접 훑어 두 구간 중앙값을 냅니다).

### 1-e. 즐겨찾기·관련 탐색 (v0.5 추가분)

```sql
alter table public.yt_videos add column if not exists starred boolean default false;
alter table public.yt_videos add column if not exists starred_at timestamptz;
create index if not exists yt_videos_starred_idx on public.yt_videos (starred, starred_at desc);
```

관련 주제 탐색은 기본적으로 **DB 안에서만** 찾습니다(할당량 0).
`유튜브 전체에서 찾기` 를 누를 때만 `search.list` 1회(100유닛)를 씁니다.

### 1-f. 채널 그룹 (v0.6 추가분)

```sql
create table if not exists public.yt_groups (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  icon text default '📁',
  position int default 0
);

create table if not exists public.yt_watch_groups (
  watch_id uuid not null references public.yt_watches(id) on delete cascade,
  group_id uuid not null references public.yt_groups(id) on delete cascade,
  primary key (watch_id, group_id)
);

alter table public.yt_groups enable row level security;
alter table public.yt_watch_groups enable row level security;
```

채널은 여러 그룹에 동시에 속할 수 있습니다. 그룹을 지워도 채널은 남고 연결만 끊깁니다.

### 1-g. 영상 저장 함수 (v0.7)

PostgREST 의 upsert 는 페이로드에 없는 컬럼을 기본값으로 되돌립니다.
그대로 두면 수집이 돌 때마다 `starred` / `starred_at` / `multiple` 이 사라집니다.
갱신할 컬럼을 명시한 함수로 저장합니다.

```sql
create or replace function public.upsert_videos(payload jsonb)
returns integer
language plpgsql
as $$
declare n integer;
begin
  insert into public.yt_videos as v (
    video_id, title, channel_id, channel_title, published_at,
    category_id, views, like_count, comment_count, score, source
  )
  select
    x.video_id, x.title, x.channel_id, x.channel_title, x.published_at,
    x.category_id, x.views, x.like_count, x.comment_count, x.score, x.source
  from jsonb_to_recordset(payload) as x(
    video_id text, title text, channel_id text, channel_title text,
    published_at timestamptz, category_id text, views bigint,
    like_count bigint, comment_count bigint, score int, source text
  )
  on conflict (video_id) do update set
    title         = excluded.title,
    channel_title = excluded.channel_title,
    published_at  = excluded.published_at,
    category_id   = excluded.category_id,
    views         = excluded.views,
    like_count    = excluded.like_count,
    comment_count = excluded.comment_count,
    score         = excluded.score,
    source        = excluded.source;
  get diagnostics n = row_count;
  return n;
end;
$$;
```

`starred`, `starred_at`, `multiple`, `first_seen_at` 은 갱신 대상에서 빠져 보존됩니다.

### 1-h. 쇼츠/롱폼 구분 (v0.8)

```sql
alter table public.yt_videos add column if not exists duration_sec int;
create index if not exists yt_videos_duration_idx on public.yt_videos (duration_sec);
```

`upsert_videos` 를 duration_sec 까지 저장하도록 갱신합니다.

```sql
create or replace function public.upsert_videos(payload jsonb)
returns integer
language plpgsql
as $$
declare n integer;
begin
  insert into public.yt_videos as v (
    video_id, title, channel_id, channel_title, published_at,
    category_id, views, like_count, comment_count, duration_sec, score, source
  )
  select
    x.video_id, x.title, x.channel_id, x.channel_title, x.published_at,
    x.category_id, x.views, x.like_count, x.comment_count, x.duration_sec, x.score, x.source
  from jsonb_to_recordset(payload) as x(
    video_id text, title text, channel_id text, channel_title text,
    published_at timestamptz, category_id text, views bigint,
    like_count bigint, comment_count bigint, duration_sec int, score int, source text
  )
  on conflict (video_id) do update set
    title         = excluded.title,
    channel_title = excluded.channel_title,
    published_at  = excluded.published_at,
    category_id   = excluded.category_id,
    views         = excluded.views,
    like_count    = excluded.like_count,
    comment_count = excluded.comment_count,
    duration_sec  = coalesce(excluded.duration_sec, v.duration_sec),
    score         = excluded.score,
    source        = excluded.source;
  get diagnostics n = row_count;
  return n;
end;
$$;
```

배율 중앙값을 형식별로 나눠 계산합니다. 쇼츠 조회수가 롱폼 중앙값을 왜곡하지 않게 하기 위함입니다.

```sql
create or replace function public.recompute_multiples()
returns integer
language plpgsql
as $$
declare affected integer := 0;
begin
  with fmt as (
    select video_id, channel_id, views,
           case when duration_sec is null      then 'unknown'
                when duration_sec <= 60        then 'shorts'
                when duration_sec <= 180       then 'mid'
                else 'long' end as f
      from public.yt_videos
     where channel_id is not null and views is not null
  ),
  med as (
    select channel_id, f, percentile_cont(0.5) within group (order by views) as m
      from fmt
     group by channel_id, f
    having count(*) >= 5
  )
  update public.yt_videos v
     set multiple = round((v.views::numeric / med.m)::numeric, 2)
    from fmt, med
   where v.video_id   = fmt.video_id
     and med.channel_id = fmt.channel_id
     and med.f        = fmt.f
     and med.m > 0;
  get diagnostics affected = row_count;
  return affected;
end;
$$;
```

| 형식 | 기준 |
|---|---|
| shorts | 60초 이하 |
| mid | 61~180초 |
| long | 181초 이상 |

💎 묵은 검증·📡 신작 갱도의 기본값은 **롱폼**입니다. 재생시간이 아직 없는(`null`) 영상은
`형식 전체` 에서만 보입니다. 매 수집마다 예산(`DURATION_UNIT_BUDGET`) 안에서
50개씩 채워 넣습니다.

### 1-i. 채널 단위 형식 오버라이드 (v0.9)

```sql
alter table public.yt_watches add column if not exists format_override text
  check (format_override in ('long','shorts'));
```

`null` 이면 재생시간으로 자동 판별하고, 값이 있으면 길이와 무관하게 그 형식으로 봅니다.
1분짜리를 정규 콘텐츠로 올리는 채널처럼 길이로 갈리지 않는 경우를 위한 장치입니다.
`recompute_multiples` 도 이 오버라이드를 반영해 형식별 중앙값을 나눕니다.

### 1-j. 에버그린 · 토론성 · 주제 포화도 (v1.0)

지표 3종이 추가됩니다. **토론성은 SQL 없이 바로 동작**하고(이미 있는 컬럼만 씁니다),
**에버그린과 포화도는 아래 함수 2개가 필요**합니다. 함수가 없으면 서버는 죽지 않고
경고만 남긴 뒤 해당 지표를 비워 둡니다.

| 지표 | 식 | 표시 |
|---|---|---|
| 에버그린 | 일평균 = 조회수 / 게시 후 경과일<br>최근 증가량 = 최신 스냅샷 − 7일 전 근처 스냅샷 | `일평균 1.2천 · 최근7일 +3.4천` |
| 토론성 | 댓글 / 좋아요 ≥ `DEBATE_RATIO`(0.15) | 🗣️ 토론형 |
| 주제 포화도 | 핵심어를 최근 90일에 다룬 **다른 채널 수** | ✅ 최근 재탕 없음 / ⚠️ 최근 N개 채널이 다룸 |

스냅샷이 2개 미만이면 증가량을 낼 수 없어 `측정 중` 으로 표시됩니다(일평균은 나옵니다).
포화도는 1건일 때 아무것도 그리지 않습니다 — 우연일 수 있어 0건(공백)과 2건 이상(경쟁)만 신호로 봅니다.

**(1) 최근 증가량** — 스냅샷을 PostgREST 로 긁어오면 후보 수백 건 × 영상당 수십 행이
기본 1000행 상한에 조용히 잘려 증가량이 틀립니다. DB 안에서 계산합니다.

```sql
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
    -- 최신 스냅샷을 뺀 나머지 중 'N일 전' 에 시간상 가장 가까운 한 건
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
```

**(2) 주제 포화도** — 영상마다 `ilike` 를 따로 던지면 80건에 80왕복입니다.
핵심어를 묶어 한 번에 넘깁니다.

```sql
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
             -- 핵심어에 %, _ 가 섞여 들어오면(예: "199% 올리는") 와일드카드로 새니 막는다
             and v.title ilike '%' ||
                 replace(replace(replace(x.keyword, '\', '\\'), '%', '\%'), '_', '\_')
                 || '%')
    from jsonb_to_recordset(payload)
      as x(video_id text, channel_id text, keyword text)
   where length(coalesce(x.keyword, '')) >= 2;
$$;
```

`pg_trgm` 인덱스가 없어도 동작하지만, 영상이 쌓이면 `ilike` 전수 스캔이 느려집니다.

> **참고 — 묵은 검증 갱도의 '측정 중'**
> 백카탈로그로 들어온 과거 영상은 수집 때 스냅샷이 **1개만** 남습니다.
> 신작 수집(최근 25개)에 다시 걸리지 않는 한 두 번째 스냅샷이 쌓이지 않아
> 묵은 검증 갱도에서는 대부분 `측정 중` 으로 보입니다. 신작 갱도는 정상 동작합니다.
> 발굴 대상까지 추이를 보려면 수집 때 과거 영상 통계를 다시 읽는 단계가 따로 필요합니다
> (`videos.list` 50개당 1유닛).

상수는 `server.js` 상단 `METRIC` 에서 조정합니다
(`DEBATE_RATIO`, `VELOCITY_WINDOW_D`, `SATURATION_WINDOW_D`, `SATURATION_WARN`).
