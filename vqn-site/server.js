// VQN 영상 모으기 — 유튜브 레이더에서 떼어 낸 별도 앱.
// 레이더는 감시 채널을, 이 앱은 분야별 검색을 맡는다. 구글 API 프로젝트도 따로 쓴다.
const path = require('path')
const { createHmac } = require('crypto')
const express = require('express')
const compression = require('compression')
const cron = require('node-cron')
const { createClient } = require('@supabase/supabase-js')
const { createVqn, VQN } = require('./vqn')

const { YT_API_KEY, SUPABASE_URL, SUPABASE_SERVICE_KEY, ACCESS_CODE, PORT = 3000 } = process.env

for (const [k, v] of Object.entries({ SUPABASE_URL, SUPABASE_SERVICE_KEY, ACCESS_CODE })) {
  if (!v) {
    console.error(`[fatal] 환경변수 ${k} 가 없습니다. .env.example 을 참고하세요.`)
    process.exit(1)
  }
}

// 서비스 키는 RLS 를 우회한다. 절대 클라이언트로 내보내지 않는다.
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, { auth: { persistSession: false } })

// ---------------------------------------------------------------- 오늘 쓴 양
//
// 유튜브 검색은 하루 100번, 나머지는 하루 10,000유닛으로 한도가 따로다.
// 장부는 레이더와 같은 표를 쓰되 source 로 갈라 센다. 서로 다른 구글 프로젝트라 합치면 안 된다.
const SOURCE = { search: 'vqn-site:search', unit: 'vqn-site:unit' }

const pacificDate = (d) => d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })

// 태평양 '오늘' 0시. UTC-7(서머타임) 또는 UTC-8 이라 둘 중 맞는 쪽을 고른다.
function pacificDayStart(now = new Date()) {
  const date = pacificDate(now)
  const early = new Date(`${date}T07:00:00Z`)
  return pacificDate(early) === date ? early : new Date(`${date}T08:00:00Z`)
}

// 이 장부에 적는 것은 이 서버뿐이라 하루에 한 번만 읽고 그 뒤로는 들고 있는 값에 더한다.
let usedToday = null

// 다음 태평양 0시 = 한도가 다시 채워지는 때. 오늘 0시의 36시간 뒤는 언제나 다음 날 낮이다.
const nextReset = () => pacificDayStart(new Date(pacificDayStart().getTime() + 36 * 3600e3)).toISOString()

async function readUsage(day) {
  const { data, error } = await supabase.from('yt_quota_log').select('units, source')
    .in('source', Object.values(SOURCE)).gte('used_at', pacificDayStart().toISOString()).limit(1000)
  if (error) throw error
  const sum = (s) => data.filter((r) => r.source === s).reduce((a, r) => a + Number(r.units), 0)
  return { day, searches: sum(SOURCE.search), units: sum(SOURCE.unit), resets_at: nextReset() }
}

async function usageToday() {
  const day = pacificDate(new Date())
  if (usedToday?.day !== day) {
    const read = readUsage(day)
    usedToday = { day, read }
    read.catch(() => { if (usedToday?.read === read) usedToday = null }) // 못 읽었으면 다음에 다시
  }
  return usedToday.read
}

async function addUsage({ searches = 0, units = 0 }) {
  const rows = [[SOURCE.search, searches], [SOURCE.unit, units]]
    .filter(([, n]) => n).map(([source, n]) => ({ source, units: n }))
  if (!rows.length) return
  const used = await usageToday()
  used.searches += searches
  used.units += units
  const { error } = await supabase.from('yt_quota_log').insert(rows)
  if (error) console.warn('[quota] 기록 실패:', error.message)
}

// ---------------------------------------------------------------- YouTube API

class YtError extends Error {
  constructor(message, status, reason) {
    super(message)
    Object.assign(this, { name: 'YtError', status, reason })
  }
}

const QUOTA_REASONS = new Set(['quotaExceeded', 'dailyLimitExceeded', 'rateLimitExceeded', 'userRateLimitExceeded'])
const isQuotaError = (err) => QUOTA_REASONS.has(err?.reason) || err?.status === 429
  || (err?.status === 403 && /quota/i.test(err.message ?? ''))
// 키가 틀렸거나 API 를 안 켠 상태. 다음 검색어도 똑같이 실패하므로 바로 멈춘다.
const isKeyError = (err) => !isQuotaError(err) && (err?.status === 401 || err?.status === 403
  || (err?.status === 400 && /api.?key/i.test(err.message ?? '')))

const RETRY = { tries: 3, baseMs: 800 }

async function ytGet(endpoint, params) {
  const url = new URL(`https://www.googleapis.com/youtube/v3/${endpoint}`)
  for (const [k, v] of Object.entries(params)) if (v != null) url.searchParams.set(k, v)
  url.searchParams.set('key', YT_API_KEY)

  for (let attempt = 1; ; attempt++) {
    let failure
    try {
      const res = await fetch(url)
      if (res.ok) return await res.json()
      const body = await res.text()
      let reason = null
      try { reason = JSON.parse(body)?.error?.errors?.[0]?.reason ?? null } catch { /* 본문이 JSON 이 아닐 수 있다 */ }
      failure = new YtError(`${endpoint} ${res.status}${reason ? ` (${reason})` : ''}: ${body.slice(0, 300)}`, res.status, reason)
    } catch (err) {
      failure = err // 네트워크 오류
    }
    // 4xx 는 다시 걸어도 같다
    if ((failure instanceof YtError && failure.status < 500) || attempt >= RETRY.tries) throw failure
    await new Promise((r) => setTimeout(r, RETRY.baseMs * attempt))
  }
}

// ---------------------------------------------------------------- 매일 찾기 켜고 끄기
//
// 레이더에 있던 설정 행을 그대로 이어 쓴다. 기본이 켜짐이라 '껐다'는 사실만 행으로 남는다.
const DAILY_OFF = { type: 'setting', value: 'vqn_daily_off' }

async function isDailyOn() {
  const { data, error } = await supabase.from('yt_watches').select('id').match(DAILY_OFF).eq('active', true).limit(1)
  if (error) throw error
  return data.length === 0
}

async function setDaily(on) {
  const { error } = await supabase.from('yt_watches').delete().match(DAILY_OFF)
  if (error) throw error
  if (on) return
  const { error: addErr } = await supabase.from('yt_watches').insert({ ...DAILY_OFF, label: 'VQN 매일 찾기 끔', active: true })
  if (addErr) throw addErr
}

// ---------------------------------------------------------------- 서버

const app = express()
app.set('trust proxy', 1)
app.use(compression())
app.use(express.json())

const COOKIE = 'vqn_access'
const authed = (req) => (req.headers.cookie ?? '').split(';')
  .some((part) => part.trim() === `${COOKIE}=${encodeURIComponent(ACCESS_CODE)}`)
const requireAuth = (req, res, next) => (authed(req) ? next() : res.status(401).json({ error: '접속 코드를 넣어 주세요' }))

app.get('/api/session', (req, res) => res.json({ ok: authed(req) }))

app.post('/api/login', (req, res) => {
  if (req.body?.code !== ACCESS_CODE) return res.status(401).json({ error: '접속 코드가 맞지 않아요' })
  res.cookie(COOKIE, ACCESS_CODE, { maxAge: 30 * 864e5, httpOnly: true, sameSite: 'lax', secure: req.secure })
  res.json({ ok: true })
})

const vqn = createVqn({
  app, supabase, requireAuth, ytGet, isQuotaError, isKeyError, usageToday, addUsage, isDailyOn, setDaily,
  hasKey: !!YT_API_KEY,
  // 레이더와 같은 방법으로 만든다. 허브에 이미 저장된 열쇠가 그대로 통한다.
  hubKey: createHmac('sha256', SUPABASE_SERVICE_KEY).update(`vqn-hub:${ACCESS_CODE}`).digest('base64url')
})

// 화면을 여는 동안 목록도 새로 읽어 둔다
app.get('/', (req, res, next) => { vqn.warm(); next() })
app.use(express.static(path.join(__dirname, 'public')))

// 키가 맞는지 켜질 때 한 번 확인해 남긴다 (1유닛). 아침 자동 찾기까지 기다리지 않아도 안다.
async function checkKey() {
  try {
    await ytGet('i18nLanguages', { part: 'snippet' })
    await addUsage({ units: 1 })
    console.log('[yt] 키 확인: 정상')
  } catch (err) {
    console.error('[yt] 키 확인 실패:', err.message)
  }
}

app.listen(PORT, () => {
  console.log(`[server] http://localhost:${PORT}${YT_API_KEY ? '' : ' (YT_API_KEY 없음 — 찾기는 쉽니다)'}`)
  // 넣은 검색어까지 읽히도록 넣고 나서 읽는다
  vqn.seedTerms().catch((err) => console.error('[vqn] 검색어 넣기 실패:', err.message)).then(() => vqn.warm())
  if (YT_API_KEY) checkKey()
  for (const auto of VQN.AUTO) {
    cron.schedule(auto.cron, () => {
      vqn.daily(auto).catch((err) => console.error('[vqn] 자동 찾기 실패:', err.message))
    }, { timezone: 'Asia/Seoul' })
  }
})
