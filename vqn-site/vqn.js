// ---------------------------------------------------------------- VQN 영상 찾기
//
// 분야별 검색어를 매일 나눠 돌려 두 가지를 모은다.
//   소재(topic) — 최근 3년 안에 크게 터진 영상 → 무엇이 통했나
//   화면(cc)    — 크리에이티브 커먼즈(CC BY) 표시가 있는 영상 → 실제로 쓸 수 있을지 검토할 후보
//
// 표(yt_vqn_*)는 레이더에 붙어 있던 때 것을 그대로 쓴다. 만드는 SQL 은 저장소 TODO-SQL.md 0-J.
const { timingSafeEqual } = require('crypto')
const { TAG_VERSION, TAG_NAMES, tagsOf, tagValues, termCountries } = require('./vqn-tags')
const { isBurst, burstScore, isUsable, footageScore, spreadChannels, hooksOf, steadyTopics } = require('./vqn-rank')

const VQN = {
  // 하루 두 번 자동으로 찾는다(한국 시간). until 은 그때까지 채울 하루 검색 횟수.
  // 아침에 80번을 쓰고 20번은 낮에 손으로 찾을 몫으로 두었다가, 한도가 다시 채워지기(16~17시) 전에 남은 것을 마저 쓴다.
  AUTO: [
    { cron: '30 7 * * *', until: 80 },
    { cron: '30,45 15 * * *', until: 100 } // 45분은 30분에 다른 찾기가 돌고 있었을 때를 위한 것
  ],
  SEARCH_LIMIT: 100,        // search.list 는 구글 프로젝트마다 하루 100번
  UNIT_LIMIT: 10000,        // 검색이 아닌 조회(영상·채널 정보)의 하루 한도
  REST_DAYS: 3,             // 돌린 지 이만큼 안 된 검색어는 뒤로 미룬다
  MANUAL: 5,                // '지금 찾기' 한 번에 돌릴 검색어 수
  TOPIC_DAYS: 3 * 365,      // 소재 검색 기간. 해마다 되풀이되는 주제를 알아보려면 여러 해가 필요하다
  CC_AFTER: '2025-01-01',   // CC BY 검색 시작 날짜
  REFRESH_DAYS: 25,         // 유튜브 규칙: 받아 온 정보는 30일 안에 새로 고치거나 지운다
  REFRESH_MAX: 5000,        // 하루에 새로 고칠 영상 수 (50개당 2유닛)
  PAGE: 60,
  FRESH_MS: 5 * 60e3,       // 읽어 둔 것이 이보다 오래되면 뒤에서 다시 읽는다
  PAGES: 60                 // 6만 건까지만 읽는다
}

// 연예·먹방과 국내 정당 정치는 VQN 이 다루지 않는다. 제목에 있으면 소재로 담지 않는다.
const EXCLUDE_RE = /직캠|뮤직비디오|\bM\/?V\b|예고편|티저|ASMR|먹방|mukbang|민주당|국민의힘|조국혁신당|개혁신당|여당|야당|탄핵/i

// CC BY 표시는 업로더가 고르는 것이라 남의 영상일 수도 있다. 제목·설명으로 단서만 뽑는다.
const CC_FLAGS = [
  ['self', 30, /(직접 촬영|촬영\s*:|shot (on|by|with)|filmed (on|by|with)|gopro|\bdji\b|osmo|walk(ing)? tour|walk ?through|4k walk|\bpov\b|산책|걷기)/i],
  ['orig', 25, /(download|다운로드|raw footage|stock footage|b-?roll|royalty.?free|pexels|pixabay|vimeo\.com|drive\.google|dropbox)/i],
  ['news', -40, /(\b(KBS|MBC|SBS|YTN|JTBC|MBN|CNN|BBC|NHK|CNBC|Reuters|AFP|Bloomberg|news)\b|채널A|연합뉴스|뉴스|방송|다큐)/i],
  ['reup', -50, /(재업|re-?upload|source\s*:|출처\s*:|credits? to|not my (video|footage)|do not own|copyright disclaimer|fair use|compilation|모음)/i]
]

function ccSignals(v) {
  const text = `${v.title} ${v.channel_title ?? ''} ${v.description ?? ''}`
  const hit = CC_FLAGS.filter(([, , re]) => re.test(text))
  let score = hit.reduce((a, [, n]) => a + n, 0)
  if (v.duration_sec >= 180) score += 10
  if (v.duration_sec != null && v.duration_sec < 60) score -= 15
  return { flags: hit.map(([k]) => k), score }
}

// 길이 묶음 [최소, 최대) 초
const LENGTHS = { a: [0, 60], b: [60, 240], c: [240, 600], d: [600, 1200], e: [1200, null] }
const lengthOf = (sec) => (sec == null ? null
  : Object.keys(LENGTHS).find((k) => sec >= LENGTHS[k][0] && (LENGTHS[k][1] == null || sec < LENGTHS[k][1])))
const yearOf = (iso) => (iso ? String(new Date(Date.parse(iso) + 9 * 3600e3).getUTCFullYear()) : null) // 한국 시간

// 고른 분류만 읽는다. 모르는 값은 버린다.
function readFilters(query) {
  const f = {}
  if (query.sector) f.sector = String(query.sector)
  for (const [key, [, names]] of Object.entries(TAG_NAMES)) if (names.includes(query[key])) f[key] = query[key]
  if (LENGTHS[query.length]) f.length = query.length
  if (/^20\d\d$/.test(query.year ?? '')) f.year = query.year
  return f
}

// 선택지 옆 건수. 다른 칸에서 고른 것은 반영하고 자기 칸은 빼야, 바꿔 골랐을 때 나올 수와 같다.
const FACETS = ['sector', ...Object.keys(TAG_NAMES), 'length', 'year']
const fits = (it, f) => FACETS.every((k) => !f[k] || it[k].includes(f[k]))
function countFacets(items, f) {
  const out = Object.fromEntries(FACETS.map((k) => [k, {}]))
  for (const it of items) {
    const miss = FACETS.filter((k) => f[k] && !it[k].includes(f[k]))
    for (const k of miss.length === 0 ? FACETS : miss.length === 1 ? miss : []) {
      for (const v of it[k]) out[k][v] = (out[k][v] ?? 0) + 1
    }
  }
  return out
}

// ISO 8601 (PT1H2M3S) -> 초
function parseDuration(iso) {
  const m = /^P(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(iso ?? '')
  return m ? Math.round((m[1] || 0) * 86400 + (m[2] || 0) * 3600 + (m[3] || 0) * 60 + Number(m[4] || 0)) : null
}

function shapeVideo(item, subs) {
  const s = item.snippet ?? {}
  const v = {
    video_id: item.id,
    title: s.title ?? '(제목 없음)',
    channel_id: s.channelId ?? null,
    channel_title: s.channelTitle ?? null,
    published_at: s.publishedAt ?? null,
    duration_sec: parseDuration(item.contentDetails?.duration),
    definition: item.contentDetails?.definition ?? null,
    license: item.status?.license ?? null,
    // 이모지 한가운데서 잘리면 반쪽 글자가 남아 DB 가 묶음 전체를 거절한다
    description: String(s.description ?? '').slice(0, 1500).replace(/[\uD800-\uDBFF]$/, ''),
    views: Number(item.statistics?.viewCount ?? 0),
    subscribers: subs.get(s.channelId) ?? null,
    checked_at: new Date().toISOString()
  }
  v.reach = v.subscribers ? Math.round((v.views / v.subscribers) * 100) / 100 : null
  const c = ccSignals(v)
  v.cc_flags = c.flags
  v.cc_score = c.score
  return v
}

// DB 에서 읽은 것을 들고 있다가 바로 준다. 오래되면 이전 것을 주면서 뒤에서 다시 읽는다.
// 읽는 사이에 무언가 바뀌었으면 읽은 것이 낡았을 수 있어 한 번 더 읽는다.
function keep(name, load, freshMs) {
  let value
  let at = 0
  let changes = 0
  let job = null
  async function read() {
    for (let i = 0; ; i++) {
      const seen = changes
      const started = Date.now()
      const next = await load()
      if (seen !== changes && i < 4) continue
      value = next
      at = started
      return value
    }
  }
  const refresh = () => (job ??= read().finally(() => { job = null }))
  const refreshBehind = () => { refresh().catch((err) => console.error(`[vqn] ${name} 읽기 실패:`, err.message)) }
  return {
    refresh,
    // 오래됐으면 뒤에서 다시 읽는다. 기다리지 않는다
    freshen() { if (Date.now() - at > freshMs) refreshBehind() },
    async get() {
      if (value === undefined) return refresh()
      this.freshen()
      return value
    },
    // DB 를 고친 뒤 부른다. 들고 있는 것에도 똑같이 반영한다
    change(apply) { changes++; if (value !== undefined && apply) apply(value) },
    drop() { changes++; value = undefined; at = 0 }
  }
}

// 화면에 쓰는 칸. description 은 크고 화면에 안 나오므로 읽지 않는다.
const VIDEO_COLUMNS = 'video_id,title,channel_id,channel_title,published_at,duration_sec,definition,license,views,'
  + 'subscribers,reach,cc_flags,cc_score,in_topic,sector,keyword,term,status,sent_at,first_seen_at,checked_at'

function createVqn({
  app, supabase, requireAuth, ytGet, isQuotaError, isKeyError, usageToday, addUsage, isDailyOn, setDaily, hasKey, hubKey
}) {
  let ready = false
  let running = false
  let lastReport = null
  let tagging = null

  // 없다는 답은 기억하지 않는다. SQL 을 실행하면 재시작 없이 바로 켜져야 한다.
  async function tablesReady() {
    if (ready) return true
    const [a, b] = await Promise.all([
      supabase.from('yt_vqn_terms').select('id').limit(1),
      supabase.from('yt_vqn_videos').select('video_id').limit(1)
    ])
    if (a.error || b.error) return false
    ready = true
    return true
  }

  // 꼬리표가 없거나 예전 판인 영상에 다시 붙인다. 유튜브 할당량은 쓰지 않는다.
  // 담기·제외 같은 다른 칸은 보내지 않으므로 바뀌지 않는다.
  async function retag() {
    let total = 0
    for (;;) {
      const { data, error } = await supabase.from('yt_vqn_videos')
        .select('video_id,title,channel_title,description,term,cc_flags')
        .not('cc_flags', 'cs', `{${TAG_VERSION}}`).order('video_id').limit(500)
      if (error) throw error
      if (data.length === 0) break
      const { error: upErr } = await supabase.from('yt_vqn_videos').upsert(data.map((v) => ({
        video_id: v.video_id, title: v.title,
        cc_flags: [...(v.cc_flags ?? []).filter((f) => !f.includes(':')), ...tagsOf(v)]
      })), { onConflict: 'video_id' })
      if (upErr) throw upErr
      total += data.length
    }
    if (total) console.log(`[vqn] 분류 ${total}건 붙임`)
  }
  // 서버가 뜬 뒤 영상을 처음 읽기 전에 한 번. 실패하면 다음에 다시 해 본다.
  function ensureTagged() {
    tagging ??= retag().catch((err) => { tagging = null; console.error('[vqn] 분류 실패:', err.message) })
    return tagging
  }

  // DB 가 멀어 한 번 다녀오는 데만 0.3초 넘게 걸린다. 화면에 필요한 것을 모두 들고 있어 열 때는 DB 를 기다리지 않는다.
  const videos = keep('영상', async () => {
    await ensureTagged()
    const pageOf = async (page) => {
      const { data, error } = await supabase.from('yt_vqn_videos')
        .select(VIDEO_COLUMNS).order('video_id').range(page * 1000, page * 1000 + 999)
      if (error) throw error
      return data
    }
    const rows = []
    for (let page = 0; page < VQN.PAGES; page += 5) {
      const parts = await Promise.all([0, 1, 2, 3, 4].map((i) => pageOf(page + i)))
      rows.push(...parts.flat())
      if (parts[4].length < 1000) break
    }
    return { rows: rows.map((v) => ({ ...v, reach: v.reach == null ? null : Number(v.reach) })), made: new Map() }
  }, VQN.FRESH_MS)

  const terms = keep('검색어', async () => {
    const { data, error } = await supabase.from('yt_vqn_terms').select('*').order('id')
    if (error) throw error
    return data
  }, VQN.FRESH_MS)

  // 레이더의 VQN 칸에서도 켜고 끌 수 있다.
  const autoFind = keep('매일 찾기 설정', async () => ({ on: await isDailyOn() }), VQN.FRESH_MS)

  // 서버가 켜질 때, 첫 화면을 열 때 부른다. 목록을 부를 즈음에는 준비돼 있다.
  async function warm() {
    try {
      if (!(await tablesReady())) return
      for (const part of [videos, terms, autoFind]) part.freshen()
      await usageToday()
    } catch (err) {
      console.error('[vqn] 미리 읽기 실패:', err.message)
    }
  }

  // 영상이나 검색어가 바뀌기 전까지는 한 번 계산한 것을 다시 쓴다.
  const once = (made, key, make) => {
    if (!made.has(key)) made.set(key, make())
    return made.get(key)
  }
  const facetItems = ({ rows, made }, lane, status) => once(made, `${lane}|${status}`, () => rows
    .filter((v) => v.status === status && (lane === 'cc' ? v.license === 'creativeCommon' : v.in_topic))
    .map((v) => {
      const one = (x) => (x == null ? [] : [x])
      return {
        v, good: lane === 'cc' ? isUsable(v) : isBurst(v), score: lane === 'cc' ? footageScore(v) : burstScore(v),
        sector: one(v.sector), length: one(lengthOf(v.duration_sec)), year: one(yearOf(v.published_at)),
        ...Object.fromEntries(Object.entries(TAG_NAMES).map(([k, [prefix]]) => [k, tagValues(v.cc_flags, prefix)]))
      }
    }))

  // 꾸준한 주제. 제외한 영상은 빼고, 새로 찾은 것과 담은 것에서 크게 터진 것만 본다.
  const topics = (all, termList) => once(all.made, 'topics', () => {
    const names = new Map()
    for (const t of termList) {
      const name = t.keyword || t.term
      if (t.lane === 'topic' && !names.has(name)) names.set(name, { name, sector: t.sector })
    }
    return steadyTopics([...facetItems(all, 'topic', 'new'), ...facetItems(all, 'topic', 'pick')]
      .filter((it) => it.good).map((it) => it.v), [...names.values()])
  })

  // 영상 몇 개의 값을 고친 뒤, 들고 있는 것에도 반영한다.
  const patchVideos = (ids, patch) => videos.change((all) => {
    const set = new Set(ids)
    for (const v of all.rows) if (set.has(v.video_id)) Object.assign(v, patch)
    all.made.clear()
  })

  // 분야·나라를 고르고 찾으면 거기에 맞는 검색어만 돌린다.
  const termFits = (t, { sector, country }) => (!sector || t.sector === sector)
    && (!country || termCountries(t.term).includes(country))

  // CC BY 화면은 한국 검색어를 셋 돌릴 때 다른 나라 것을 하나 돌린다. 한쪽이 떨어지면 다른 쪽이 채운다.
  function koreaFirst(list) {
    const isKorean = (t) => t.region === 'KR' || termCountries(t.term).includes('한국')
    const korean = list.filter(isKorean)
    const others = list.filter((t) => !isKorean(t))
    const out = []
    while (korean.length || others.length) out.push(...korean.splice(0, 3), ...others.splice(0, 1))
    return out
  }

  async function nextTerms(lane, limit, only = {}) {
    const { data, error } = await supabase
      .from('yt_vqn_terms').select('*').eq('lane', lane).eq('active', true)
      .order('last_run_at', { ascending: true, nullsFirst: true })
      .order('id', { ascending: true })
      .limit(1000)
    if (error) throw error
    const list = data.filter((t) => termFits(t, only))
    return (lane === 'cc' ? koreaFirst(list) : list).slice(0, limit)
  }

  // 자동으로 돌릴 검색어 n개. 소재 → 꾸준한 주제 → CC BY 를 번갈아 하나씩, 오래 안 돌린 것부터 고른다.
  // 쉬고 온 검색어가 없는 칸은 건너뛰어 다른 칸이 그 몫을 쓴다. 모두 쉬는 중이면 가장 오래된 것부터 채운다.
  async function autoTerms(n) {
    const [all, list] = await Promise.all([videos.get(), terms.refresh()])
    const steady = new Set(topics(all, list).map((t) => t.name))
    const isSteady = (t) => t.lane === 'topic' && steady.has(t.keyword || t.term)
    const ran = (t) => (t.last_run_at ? Date.parse(t.last_run_at) : 0)
    const rested = Date.now() - VQN.REST_DAYS * 864e5
    const queue = list.filter((t) => t.active).sort((a, b) => ran(a) - ran(b) || a.id - b.id)
    const due = queue.filter((t) => ran(t) < rested)
    const lanes = [
      due.filter((t) => t.lane === 'topic' && !isSteady(t)),
      due.filter(isSteady).map((t) => ({ ...t, steady: true })),
      koreaFirst(due.filter((t) => t.lane === 'cc'))
    ]
    const picked = []
    while (lanes.some((l) => l.length)) for (const l of lanes) if (l.length) picked.push(l.shift())
    return [...picked, ...queue.filter((t) => ran(t) >= rested)].slice(0, n)
  }

  async function subscribersOf(ids, spend) {
    const out = new Map()
    for (let i = 0; i < ids.length; i += 50) {
      const data = await ytGet('channels', { part: 'statistics', id: ids.slice(i, i + 50).join(',') })
      spend({ units: 1 })
      for (const c of data.items ?? []) {
        if (!c.statistics?.hiddenSubscriberCount) out.set(c.id, Number(c.statistics?.subscriberCount ?? 0))
      }
    }
    return out
  }

  // 새 영상만 분야·검색어를 적는다. 이미 있던 영상은 숫자만 고쳐
  // 사람이 누른 담기·제외와 처음 찾은 분야를 지킨다.
  const tagged = (v, foundBy) => ({ ...v, cc_flags: [...v.cc_flags, ...tagsOf({ ...v, term: foundBy })] })

  async function save(found, term) {
    if (found.length === 0) return 0
    const mark = term.lane === 'topic' ? { in_topic: true } : {}
    const { data: old, error: readErr } = await supabase
      .from('yt_vqn_videos').select('video_id,term').in('video_id', found.map((v) => v.video_id))
    if (readErr) throw readErr
    const known = new Map((old ?? []).map((r) => [r.video_id, r.term]))

    const fresh = found.filter((v) => !known.has(v.video_id)).map((v) => ({
      ...tagged(v, term.term), ...mark, sector: term.sector, keyword: term.keyword || null, term: term.term
    }))
    const seen = found.filter((v) => known.has(v.video_id)).map((v) => ({ ...tagged(v, known.get(v.video_id)), ...mark }))
    if (fresh.length) {
      const { error } = await supabase.from('yt_vqn_videos')
        .upsert(fresh, { onConflict: 'video_id', ignoreDuplicates: true })
      if (error) throw error
    }
    if (seen.length) {
      const { error } = await supabase.from('yt_vqn_videos').upsert(seen, { onConflict: 'video_id' })
      if (error) throw error
    }
    videos.change()
    return fresh.length
  }

  // 영상 50개까지의 자세한 정보와 채널 구독자 수 (2유닛)
  async function details(ids, spend) {
    const { items = [] } = await ytGet('videos', { part: 'snippet,statistics,contentDetails,status', id: ids.join(',') })
    spend({ units: 1 })
    return { items, subs: await subscribersOf([...new Set(items.map((i) => i.snippet?.channelId).filter(Boolean))], spend) }
  }

  async function runTerm(term, spend) {
    const params = { part: 'id', type: 'video', maxResults: 50, q: term.term }
    if (term.region) params.regionCode = term.region
    if (term.lang) params.relevanceLanguage = term.lang
    // 같은 검색을 되풀이하면 같은 영상만 나온다. 두 번째부터는 날마다 순서나 기간을 바꿔 가며 찾는다.
    const turn = term.last_run_at ? (Math.floor(Date.now() / 864e5) + term.id) % 3 : 0
    const ago = (days) => new Date(Date.now() - days * 864e5).toISOString()
    if (term.lane === 'cc') {
      Object.assign(params, {
        videoLicense: 'creativeCommon', videoDefinition: 'high', order: 'relevance',
        // 세 번에 두 번은 최근 것만, 한 번은 예전 것까지 찾는다
        publishedAfter: [ago(365), ago(90), `${VQN.CC_AFTER}T00:00:00Z`][turn]
      })
    } else {
      // 조회수순은 쇼츠가 덮어 버린다. 4~20분으로 좁혀 검색 한 번을 롱폼에만 쓴다.
      Object.assign(params, {
        order: 'viewCount', videoDuration: 'medium',
        publishedAfter: ago([VQN.TOPIC_DAYS, 365, 90][turn])
      })
      // 꾸준한 주제는 한 해씩 끊어 찾는다. 해마다 다시 터지는지가 보여야 한다.
      if (term.steady) Object.assign(params, { publishedAfter: ago((turn + 1) * 365), publishedBefore: ago(turn * 365) })
    }

    spend({ searches: 1 }) // 실패한 검색도 한 번으로 센다
    const found = await ytGet('search', params)
    const ids = [...new Set((found.items ?? []).map((i) => i.id?.videoId).filter(Boolean))]
    if (ids.length === 0) return { found: 0, added: 0 }

    const { items, subs } = await details(ids, spend)
    const shaped = items.map((i) => shapeVideo(i, subs))
    const kept = term.lane === 'cc'
      ? shaped.filter((v) => v.license === 'creativeCommon') // 검색 결과를 믿지 않고 한 번 더 확인
      : shaped.filter((v) => isBurst(v) && !EXCLUDE_RE.test(v.title))
    return { found: kept.length, added: await save(kept, term) }
  }

  // 하나씩만 돈다. 쓴 양은 flush 할 때마다 장부에 적어, 도중에 서버가 꺼져도 남는다.
  async function exclusive(job) {
    if (running) return null
    running = true
    const used = { searches: 0, units: 0 }
    let saved = { ...used }
    const flush = async () => {
      const now = { ...used }
      await addUsage({ searches: now.searches - saved.searches, units: now.units - saved.units })
      saved = now
    }
    try {
      return await job((n) => { for (const k in n) used[k] += n[k] }, used, flush)
    } finally {
      await flush().catch((err) => console.error('[quota] 기록 실패:', err.message))
      // 찾은 것이 바로 보이도록 다시 읽고 끝낸다. 못 읽었으면 다음에 열 때 기다려서 읽는다.
      await Promise.all([videos, terms].map((part) => {
        part.change()
        return part.refresh().catch((err) => { part.drop(); console.error('[vqn] 다시 읽기 실패:', err.message) })
      }))
      running = false
    }
  }

  // pick(남은 횟수) 이 고른 검색어를 하루 검색이 stop 번이 될 때까지 돌린다.
  const run = (pick, stop) => exclusive(async (spend, used, flush) => {
    const report = { at: new Date().toISOString(), terms: 0, found: 0, added: 0, errors: [] }
    const base = (await usageToday()).searches
    const jobs = await pick(Math.max(0, stop - base))
    for (const term of jobs) {
      if (base + used.searches >= stop) { report.stopped = 'budget'; break }
      const mark = { last_run_at: new Date().toISOString() }
      try {
        const r = await runTerm(term, spend)
        report.terms += 1
        report.found += r.found
        report.added += r.added
        mark.last_found = r.found
      } catch (err) {
        console.error(`[vqn] ${term.term} 실패:`, err.message)
        report.errors.push(`${term.term}: ${err.message}`)
        if (isQuotaError(err)) { report.aborted = 'quota'; break }
        if (isKeyError(err)) { report.aborted = 'key'; break }
      }
      await flush()
      // 실패한 검색어도 뒤로 보낸다. 안 그러면 맨 앞에서 매일 같은 실패를 반복한다.
      const { error } = await supabase.from('yt_vqn_terms').update(mark).eq('id', term.id)
      if (error) throw error
    }
    Object.assign(report, used)
    lastReport = report
    console.log('[vqn] 완료', JSON.stringify(report))
    return report
  })

  // 오래된 정보를 새로 받는다. 유튜브에서 사라진 영상은 목록에서도 지운다.
  // 담기·제외 표시와 처음 찾은 분야·검색어는 보내지 않으므로 바뀌지 않는다.
  const refreshOld = () => exclusive(async (spend) => {
    const before = new Date(Date.now() - VQN.REFRESH_DAYS * 864e5).toISOString()
    let updated = 0
    let removed = 0
    while (updated + removed < VQN.REFRESH_MAX) {
      const { data, error } = await supabase.from('yt_vqn_videos').select('video_id,term')
        .or(`checked_at.lt.${before},checked_at.is.null`).order('checked_at', { nullsFirst: true }).limit(50)
      if (error) throw error
      if (data.length === 0) break
      const { items, subs } = await details(data.map((v) => v.video_id), spend)
      if (items.length === 0 && data.length > 5) throw new Error('유튜브가 빈 답을 줘서 지우지 않고 멈춥니다')
      const foundBy = new Map(data.map((v) => [v.video_id, v.term]))
      if (items.length) {
        const { error: upErr } = await supabase.from('yt_vqn_videos')
          .upsert(items.map((i) => tagged(shapeVideo(i, subs), foundBy.get(i.id))), { onConflict: 'video_id' })
        if (upErr) throw upErr
      }
      const alive = new Set(items.map((i) => i.id))
      const gone = data.map((v) => v.video_id).filter((id) => !alive.has(id))
      if (gone.length) {
        const { error: delErr } = await supabase.from('yt_vqn_videos').delete().in('video_id', gone)
        if (delErr) throw delErr
      }
      updated += items.length
      removed += gone.length
    }
    if (updated + removed) console.log(`[vqn] 새로 고침 ${updated}건 · 사라진 영상 ${removed}건 지움`)
  })

  async function daily({ until }) {
    if (!hasKey) return console.log('[vqn] YT_API_KEY 가 없어 건너뜁니다')
    if (!(await tablesReady())) return console.log('[vqn] 표가 없어 건너뜁니다 (TODO-SQL.md 0-J)')
    await refreshOld().catch((err) => console.error('[vqn] 새로 고침 실패:', err.message))
    if (!(await isDailyOn())) return console.log('[vqn] 매일 찾기가 꺼져 있습니다')
    if ((await usageToday()).searches >= until) return console.log(`[vqn] 오늘 ${until}번을 이미 다 썼습니다`)
    if (!(await run(autoTerms, until))) console.log('[vqn] 다른 찾기가 돌고 있어 이번 자동 찾기는 건너뜁니다')
  }

  // 검색어 묶음은 공개 저장소에 두지 않고 환경변수로 받는다. 이미 있는 것은 건드리지 않아 꺼 둔 것도 그대로다.
  // 한국 장면 CC BY 검색어: [[분야, 검색어], ...]
  async function seedTerms() {
    if (!process.env.VQN_SEED_CC || !(await tablesReady())) return
    const rows = JSON.parse(process.env.VQN_SEED_CC).map(([sector, term]) => ({
      lane: 'cc', sector, keyword: '', term, region: 'KR', lang: /[가-힣]/.test(term) ? 'ko' : ''
    }))
    const { data, error } = await supabase.from('yt_vqn_terms')
      .upsert(rows, { onConflict: 'lane,term', ignoreDuplicates: true }).select('id')
    if (error) throw error
    if (data.length) console.log(`[vqn] 검색어 ${data.length}개 넣음`)
  }

  // ---- 화면용 API

  const wrap = (fn) => async (req, res) => {
    try {
      if (!(await tablesReady())) return res.status(503).json({ error: 'TODO-SQL.md 0-J 의 SQL 을 먼저 실행해 주세요', setup: true })
      await fn(req, res)
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  }
  const laneOf = (v) => (v === 'cc' ? 'cc' : 'topic')

  // 취재 허브(다른 주소의 정적 사이트)에서도 같은 목록을 본다. 접속 코드 대신 전용 열쇠를 쓰고,
  // 이 열쇠로는 목록 보기와 담기·제외만 된다. 한도를 쓰는 찾기와 설정은 이 사이트 안에서만 한다.
  const hubUrl = process.env.VQN_HUB_URL || null
  const hubOrigin = hubUrl && URL.canParse(hubUrl) ? new URL(hubUrl).origin : null
  const byHub = (req) => {
    const given = Buffer.from(String(req.get('x-vqn-key') ?? ''))
    const want = Buffer.from(hubKey)
    return !!hubOrigin && given.length === want.length && timingSafeEqual(given, want)
  }
  const requireAuthOrHub = (req, res, next) => (byHub(req) ? next() : requireAuth(req, res, next))

  app.use('/api/vqn', (req, res, next) => {
    if (!hubOrigin || req.get('origin') !== hubOrigin) return next()
    res.set({ 'Access-Control-Allow-Origin': hubOrigin, Vary: 'Origin' })
    if (req.method !== 'OPTIONS') return next()
    res.set({
      'Access-Control-Allow-Methods': 'GET, POST',
      'Access-Control-Allow-Headers': 'content-type, x-vqn-key',
      'Access-Control-Max-Age': '86400'
    }).sendStatus(204)
  })

  const brief = (t) => (t ? { name: t.name, kind: t.kind, peak: t.peak, channels: t.channels } : null)

  app.get('/api/vqn/topics', requireAuthOrHub, wrap(async (req, res) => {
    const [all, termList] = await Promise.all([videos.get(), terms.get()])
    const list = topics(all, termList)
    const items = [...facetItems(all, 'topic', 'new'), ...facetItems(all, 'topic', 'pick')]
    const byId = new Map(items.map((it) => [it.v.video_id, it.v]))
    res.json({
      topics: list.map(({ ids, ...t }) => ({
        ...t,
        // 한 채널이 셋을 다 차지하면 '여러 채널에서 통했다'는 것이 안 보인다
        top: ids.map((id) => byId.get(id)).filter(Boolean)
          .filter((v, i, a) => a.findIndex((x) => x.channel_id === v.channel_id) === i).slice(0, 3)
          .map((v) => ({ video_id: v.video_id, title: v.title, views: v.views, reach: v.reach, published_at: v.published_at }))
      }))
    })
  }))

  app.get('/api/vqn', requireAuthOrHub, async (req, res) => {
    try {
      if (!(await tablesReady())) return res.json({ ready: false })
      const lane = laneOf(req.query.lane)
      const status = ['new', 'pick', 'skip'].includes(req.query.status) ? req.query.status : 'new'
      const offset = Math.max(0, Number.parseInt(req.query.offset, 10) || 0)

      const filters = readFilters(req.query)
      const [stock, termList, auto, used] = await Promise.all([videos.get(), terms.get(), autoFind.get(), usageToday()])

      // 새로 찾은 것은 기준에 맞는 것만 보인다. 담거나 제외한 것은 사람이 고른 것이라 거르지 않는다.
      const min = ['50', '100', 'all'].includes(req.query.min) ? req.query.min : ''
      const all = facetItems(stock, lane, status)
      const steady = lane === 'topic' ? topics(stock, termList) : []
      const topic = req.query.topic ? steady.find((t) => t.name === req.query.topic) : null
      const inTopic = topic && new Set(topic.ids)
      const items = all.filter(({ v, good }) => (status !== 'new' || min === 'all' || good)
        && (lane === 'cc' || !min || min === 'all' || v.views >= Number(min) * 1e4)
        && (!inTopic || inTopic.has(v.video_id)))
      const by = {
        new: (a, b) => (a.first_seen_at < b.first_seen_at ? 1 : a.first_seen_at > b.first_seen_at ? -1 : 0),
        views: (a, b) => b.views - a.views,
        reach: (a, b) => (b.reach ?? -1) - (a.reach ?? -1)
      }[req.query.sort] ?? null
      const fitting = items.filter((it) => fits(it, filters))
      const found = lane === 'cc' && !by ? spreadChannels(fitting) : fitting
        .sort((a, b) => (by ? by(a.v, b.v) : b.score - a.score) || (a.v.video_id < b.v.video_id ? -1 : 1))
      const topicOf = new Map()
      for (const t of steady) for (const id of t.ids) if (!topicOf.has(id)) topicOf.set(id, t)

      res.json({
        ready: true, running, lane, status, total: found.length, hidden: all.length - items.length, page: VQN.PAGE,
        topic: topic?.name ?? null,
        rows: found.slice(offset, offset + VQN.PAGE).map(({ v }) => ({
          ...v, countries: tagValues(v.cc_flags, 'n'), contents: tagValues(v.cc_flags, 'c'),
          ...(lane === 'topic' ? { hooks: hooksOf(v.title), steady: brief(topicOf.get(v.video_id)) } : {})
        })),
        facets: countFacets(items, filters),
        run_terms: termList.filter((t) => t.lane === lane && t.active && termFits(t, filters)).length,
        ...(byHub(req) ? {} : { terms: termList, hub_url: hubUrl, hub_key: hubOrigin ? hubKey : null }),
        has_key: hasKey, daily_on: auto.on, manual: VQN.MANUAL,
        searches: used.searches, search_limit: VQN.SEARCH_LIMIT, units: used.units, unit_limit: VQN.UNIT_LIMIT, resets_at: used.resets_at,
        auto_until: VQN.AUTO.map((a) => a.until), videos: stock.rows.length, last: lastReport
      })
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  app.post('/api/vqn/run', requireAuth, wrap(async (req, res) => {
    if (!hasKey) return res.status(400).json({ error: '아직 유튜브 키를 넣지 않아 찾을 수 없어요' })
    const { sector, country } = readFilters(req.body ?? {})
    const report = await run(() => nextTerms(laneOf(req.body?.lane), VQN.MANUAL, { sector, country }), VQN.SEARCH_LIMIT)
    if (!report) return res.status(409).json({ error: '이미 찾는 중이에요. 잠시 뒤 다시 열어 주세요' })
    if (report.aborted === 'key') return res.status(400).json({ error: '유튜브 키가 맞지 않거나, 구글에서 YouTube Data API v3 를 아직 켜지 않았어요' })
    if (!report.terms && (report.aborted === 'quota' || report.stopped)) return res.status(429).json({ error: '오늘 찾을 수 있는 횟수를 다 썼어요. 한국 시간 오후 4~5시쯤 다시 채워져요' })
    res.json(report)
  }))

  app.post('/api/vqn/status', requireAuthOrHub, wrap(async (req, res) => {
    const { video_id: id, status } = req.body ?? {}
    if (!id || !['new', 'pick', 'skip'].includes(status)) return res.status(400).json({ error: '입력을 확인해 주세요' })
    const { error } = await supabase.from('yt_vqn_videos').update({ status }).eq('video_id', id)
    if (error) throw error
    patchVideos([id], { status })
    res.json({ ok: true })
  }))

  app.post('/api/vqn/sent', requireAuth, wrap(async (req, res) => {
    const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).slice(0, VQN.PAGE)
    const sent = { sent_at: new Date().toISOString() }
    const { error } = await supabase.from('yt_vqn_videos').update(sent).in('video_id', ids)
    if (error) throw error
    patchVideos(ids, sent)
    res.json({ ok: true })
  }))

  app.post('/api/vqn/terms', requireAuth, wrap(async (req, res) => {
    const term = String(req.body?.term ?? '').trim().slice(0, 100)
    const sector = String(req.body?.sector ?? '').trim().slice(0, 40)
    if (!term || !sector) return res.status(400).json({ error: '분야와 검색어를 적어 주세요' })
    const lane = laneOf(req.body?.lane)
    const ko = /[가-힣]/.test(term)
    const { data, error } = await supabase.from('yt_vqn_terms')
      .insert({ lane, sector, term, keyword: '', region: ko ? 'KR' : '', lang: ko ? 'ko' : '' })
      .select().single()
    if (error?.code === '23505') return res.status(400).json({ error: '이미 있는 검색어예요' })
    if (error) throw error
    terms.change((list) => { if (!list.some((t) => t.id === data.id)) list.push(data) })
    videos.change((all) => all.made.delete('topics'))
    res.json(data)
  }))

  app.post('/api/vqn/terms/:id/toggle', requireAuth, wrap(async (req, res) => {
    const { error } = await supabase.from('yt_vqn_terms')
      .update({ active: !!req.body?.on }).eq('id', req.params.id)
    if (error) throw error
    terms.change((list) => { for (const t of list) if (String(t.id) === req.params.id) t.active = !!req.body?.on })
    res.json({ ok: true })
  }))

  app.post('/api/vqn/daily', requireAuth, wrap(async (req, res) => {
    const on = !!req.body?.on
    await setDaily(on)
    autoFind.change((auto) => { auto.on = on })
    res.json({ daily_on: on })
  }))

  return { daily, refreshOld, warm, seedTerms }
}

module.exports = { createVqn, VQN }
