// ---------------------------------------------------------------- 📰 뉴스 갱도
//
// 뉴스 채널을 한곳에 모아 두고, 거기서 많이 본 영상만 골라 쌓는다. 그리고 이미 세워 둔 기준
// (VQN 소재 기준·후보함에 담은 것·관심 키워드)으로 참고할 만한 채널을 찾아 목록을 늘린다.
//
// 감시 채널(yt_watches)에 넣지 않는 이유: 방송사는 하루에 영상을 100개 넘게 올린다. 감시망에 넣으면
// 신작·배율·예심이 뉴스로 덮이고 백카탈로그가 할당량을 다 쓴다. 그래서 표(yt_news_*)를 따로 둔다.
// 표가 없으면(TODO-SQL.md 0-K) 이 갱도만 안내 화면으로 바뀌고 나머지는 그대로 돈다.
const { BURST, isBurst } = require('./vqn-rank')
const { keep, EXCLUDE_RE } = require('./vqn')

const DAY = 864e5
const NEWS = {
  CRON: '10 8 * * *',        // 08:10 KST. 어젯밤 뉴스의 조회수가 올라온 뒤
  EXPAND_CRON: '40 8 * * 6', // 토요일 아침에 한 번, 닮은 채널을 찾는다
  FIRST_DAYS: 30,            // 처음 넣은 채널은 이만큼 거슬러 읽는다
  DAILY_DAYS: 4,             // 그다음부터는 매일 최근 며칠을 다시 읽는다. 뉴스는 사나흘이면 조회수가 거의 다 찬다
  FIRST_PAGES: 12,           // 한 쪽 = 영상 50개 = 2유닛
  DAILY_PAGES: 8,
  POPULAR_PAGES: 2,          // 채널마다 역대 많이 본 영상 100개
  POPULAR_DAYS: 30,          // 역대 목록은 한 달에 한 번만 다시 읽는다
  POPULAR_SEARCHES: 5,       // 역대 목록을 못 읽을 때 대신 쓰는 검색. 한 번 도는 동안 이만큼만
  MIN_SEC: 60,               // 쇼츠와 몇 시간짜리 생중계 다시보기는 뺀다
  MAX_SEC: 3 * 3600,
  HIT_MULTIPLE: 3,           // 그 채널 평소의 3배 (HOT 의 TRENDING_MIN_MULT 와 같다)
  MIN_SAMPLE: 5,             // 이만큼은 있어야 '평소 조회수'를 낸다
  FRESH_DAYS: 14,            // 올린 지 이만큼까지는 매일 숫자를 고친다
  OLD_DAYS: 25,              // 유튜브 규칙: 받아 온 정보는 30일 안에 새로 고치거나 지운다
  KEEP_DAYS: 60,             // 이보다 오래된 영상은
  KEEP_OLD: 1000,            // 채널마다 많이 본 순으로 이만큼만 남긴다 (방송사가 표를 채우지 않게)
  REFRESH_MAX: 2000,         // 하루에 숫자를 고칠 영상 수 (50개당 1유닛)
  SEARCHES: 3,               // 늘리기 한 번에 쓰는 검색 (1번 = 100유닛)
  SEARCH_DAYS: 365,
  CHECK: 30,                 // 늘리기 한 번에 확인해 볼 채널 수 (채널당 2유닛)
  RECHECK_DAYS: 30,
  AUTO_STOP: 8000,           // 자동은 오늘 사용량이 여기 닿으면 멈춘다 (한도 10,000)
  MANUAL_STOP: 9500,
  DIG_UNITS: 400,            // [더 찾기] 한 번에 쓰는 양
  DIG_STOP: 8500,            // 손으로 여러 번 눌러도 밤 수집 몫은 남긴다
  DIG_PAGES: 4,              // 채널 하나를 이만큼 읽고 다음 채널로 넘어간다
  DIG_RECENT_HOURS: 6,       // 최근 영상을 읽은 지 이만큼 지났으면 그것부터 읽는다
  AT_ONCE: 4,
  TOGETHER: 3,               // 채널 몇 곳의 제목에 함께 나와야 '여러 곳에서 터진 말'로 보나
  PAGE: 40,
  FRESH_MS: 5 * 60e3
}

// 찾은 채널을 권하는 기준. 한 편이 터진 것은 그 주제가 터진 것이지 그 채널이 좋은 것이 아니다.
const FIT = {
  MIN_PASS: 3,        // 최근 50개 중 VQN 소재 기준(조회 10만·구독자보다 많이)을 넘긴 영상
  ACTIVE_DAYS: 90,    // 휴면 채널은 휴면 광산이 맡는다
  MAX_HARD: 0.4,      // 정치·사건·연예 제목이 이보다 많으면 뺀다
  MAX_OFF: 0.5        // 음악·게임·스포츠 영상이 이보다 많으면 뺀다
}
const KNOW_CATEGORIES = new Set(['25', '27', '28'])      // 뉴스·교육·과학기술
const OFF_CATEGORIES = new Set(['1', '10', '17', '20'])  // 영화·음악·스포츠·게임

const KINDS = ['방송 뉴스', '풀어 주는 뉴스', '경제', '해외', '지식·해설']

// 처음 넣는 채널. [채널 ID 나 핸들, 이름에 있어야 할 말, 갈래]
// 핸들은 남이 가져갈 수 있다. 이름이 다르면 넣지 않고 화면에 알린다.
const SEED = [
  ['@newskbs', /KBS/i, '방송 뉴스'],
  ['@MBCNEWS11', /MBC/i, '방송 뉴스'],
  ['@sbsnews8', /SBS/i, '방송 뉴스'],
  ['@jtbc_news', /JTBC/i, '방송 뉴스'],
  ['UChlgI3UHCOnwUGzWzbJ3H5w', /YTN/i, '방송 뉴스'],
  ['UCTHCOPwqNfZ0uiKOvFyhGwg', /연합뉴스|yonhap/i, '방송 뉴스'],
  ['UCfq4V1DAuaojnr2ryvWNysw', /채널\s?A|channel\s?A/i, '방송 뉴스'],
  ['UCWlV3Lz_55UaX4JsMj-z__Q', /조선|chosun/i, '방송 뉴스'],
  ['@mbn', /MBN/i, '방송 뉴스'],
  ['@SUBUSUNEWS', /스브스|subusu/i, '풀어 주는 뉴스'],
  ['@videomug0', /비디오머그|videomug/i, '풀어 주는 뉴스'],
  ['UCoxT1kQSLq564FwpK473w-g', /크랩|klab/i, '풀어 주는 뉴스'],
  ['UCLKuglhGlMmDteQKoniENIQ', /14F|일사에프/i, '풀어 주는 뉴스'],
  ['UCYRrUD5v5j_Ei8sKOo7mhoQ', /엠빅/i, '풀어 주는 뉴스'],
  ['UCb-AbqZutk9nTlJLZRcBinw', /왱/, '풀어 주는 뉴스'],
  ['UCqRHncabshHQm_8t2SuMUrA', /씨리얼|c-?real/i, '풀어 주는 뉴스'],
  ['UCIDOGTbwTBHZ5YoR9Xjcp-w', /BBC/i, '풀어 주는 뉴스'],
  ['UCF8AeLlUbEpKju6v1H6p8Eg', /한국경제/, '경제'],
  ['@syukaworld', /슈카/, '경제'],
  ['UChlv4GSd7OQl3js-jkLOnFA', /삼프로|3pro/i, '경제'],
  ['UCIUni4ScRp4mqPXsxy62L5w', /언더스탠딩|understanding/i, '경제'],
  ['@Vox', /vox/i, '해외'],
  ['@wsj', /wall street/i, '해외'],
  ['UCvJJ_dzjViJCoLf5uKUTwoA', /cnbc/i, '해외'],
  ['@BusinessInsider', /business insider/i, '해외']
]

// 뉴스에서 조회수가 가장 높은 것은 거의 정치와 사건이다. 기본 화면에서는 가리고 몇 건을 가렸는지 적는다.
const HARD_RE = new RegExp([
  '국힘|국민의힘|민주당|혁신당|당대표|원내대표|총리|장관|대선|총선|경선|특검|청문회|국정감사|검찰|공수처|구속|기소|영장|재판|선고|판결|헌재|탄핵|피의자|용의자',
  '살인|살해|숨진|숨져|사망|시신|성폭|성범죄|성추행|흉기|피습|참사|마약|폭행|음주운전|실종|추락|극단적',
  '尹|李대통령|金여사|북한군|미사일|공습|폭격',
  '(?:^|[^가-힣])여야(?:[^가-힣]|$)'
].join('|'))

const BOILER = new Set(('뉴스 단독 속보 자막뉴스 뉴스데스크 뉴스룸 뉴스라이더 뉴스 이슈 현장영상 현장 앵커 리포트 풀영상 라이브 live 취재 기자 인터뷰 '
  + '크랩 엠빅뉴스 스브스뉴스 비디오머그 지금이뉴스 이슈픽 오늘 어제 내일 이번 올해 지난해 최초 공개 직접 전국 해외 세계 국내 결과 상황 모습 '
  + 'kbs mbc sbs jtbc ytn mbn bbc news 14f klab wsj cnbc vox 채널a tv조선 연합뉴스tv 시간 하루 만에 까지 부터 정부 사실 문제 이후 당시 1분 what how why').split(' '))

// '그대로인데'·'가봤더니'처럼 앞뒤를 잇는 말은 무슨 이야기인지 알려 주지 않는다
const LOOSE_RE = /(인데|는데|은데|더니|면서|지만|려고|려면|자마자|했는데|이라며|라며|다며)$/

const LENGTHS = { a: [0, 180], b: [180, 600], c: [600, null] }
const PERIODS = { 7: 7, 30: 30, 365: 365, all: null }

// [더 찾기]가 채널마다 어디까지 거슬러 읽었는지. why 칸(jsonb)에 함께 적어 두어 다음에 그 뒤부터 잇는다.
// recent: 올린 순(UULF)  { list, token, pages, at: 여기까지 읽음, end }
// popular: 많이 본 순(UULP) — '역대'에서만 읽는다
const digLeft = (c, days) => {
  const { recent = {}, popular = {} } = c.why?.dig ?? {}
  const deeper = !recent.end && (days == null || !recent.at || ageDays(recent.at) < days)
  return days == null && !popular.end ? 'popular' : deeper ? 'recent' : null
}

const median = (list) => (list.length ? [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] : null)
const ageDays = (iso) => (Date.now() - Date.parse(iso)) / DAY
const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d

// 평소 조회수. 올린 지 하루가 안 된 영상은 아직 조회수가 덜 찼으므로 빼고 센다.
function usualViews(videos) {
  const list = videos.filter((v) => ageDays(v.published_at) >= 1 && ageDays(v.published_at) <= 90).map((v) => v.views)
  return list.length >= NEWS.MIN_SAMPLE ? median(list) : null
}

const fitsLength = (v) => v.duration_sec >= NEWS.MIN_SEC && v.duration_sec <= NEWS.MAX_SEC

// '많이 본 것'. 10만 회는 넘기고, 그 채널 평소의 3배거나 구독자보다 많이 봤거나 100만 회를 넘긴 것.
const isHit = (v, usual, subscribers) => v.views >= BURST.VIEWS && (v.views >= BURST.BIG_VIEWS
  || (usual > 0 && v.views / usual >= NEWS.HIT_MULTIPLE)
  || (subscribers > 0 && isBurst({ views: v.views, reach: v.views / subscribers })))

// 채널 하나의 최근 영상을 보고, 내 기준에 얼마나 맞는지 0~100점과 그 까닭을 낸다.
// mine: { picks, vqn } — 후보함에 담은 영상 수, VQN 에서 이미 걸린 영상 수
function judge(videos, subscribers, mine, isHard) {
  const list = videos.filter(fitsLength)
  if (list.length === 0) return { ok: false, score: 0 }
  const reach = (v) => (subscribers ? v.views / subscribers : null)
  const passed = list.filter((v) => isBurst({ views: v.views, reach: reach(v) }) && !isHard(v.title))
  const share = (test) => list.filter(test).length / list.length
  const hard = share((v) => isHard(v.title))
  const off = share((v) => OFF_CATEGORIES.has(v.category))
  const know = share((v) => KNOW_CATEGORIES.has(v.category))
  const newest = Math.max(...list.map((v) => Date.parse(v.published_at)))
  const usualReach = median(list.map(reach).filter((n) => n != null)) ?? 0
  const score = Math.round(
    50 * Math.min(1, passed.length / list.length / 0.3) // 셋 중 하나가 터지면 만점
    + 20 * Math.min(1, usualReach)
    + 15 * know
    + 15 * Math.min(1, ((mine.picks ?? 0) * 2 + (mine.vqn ?? 0)) / 6))
  return {
    ok: passed.length >= FIT.MIN_PASS && Date.now() - newest <= FIT.ACTIVE_DAYS * DAY
      && hard <= FIT.MAX_HARD && off <= FIT.MAX_OFF,
    score,
    why: {
      seen: list.length, passed: passed.length, reach: round(usualReach), know: round(know),
      picks: mine.picks ?? 0, vqn: mine.vqn ?? 0, from: mine.from ?? [],
      top: passed.sort((a, b) => b.views - a.views).slice(0, 3)
        .map((v) => ({ id: v.video_id, t: v.title, v: v.views }))
    },
    kind: share((v) => v.category === '25') >= 0.5 ? '풀어 주는 뉴스' : '지식·해설'
  }
}

// 서로 다른 채널 여러 곳의 제목에 함께 나온 말. 지금 사람들이 어디에 몰리는지 보는 데 쓴다.
function togetherWords(items, wordsOf, limit = 14) {
  const said = new Map()
  for (const v of items) {
    for (const w of new Set(wordsOf(v.title).map((x) => x.toLowerCase()))) {
      if (BOILER.has(w) || LOOSE_RE.test(w)) continue
      if (!said.has(w)) said.set(w, { channels: new Set(), videos: new Set(), views: 0 })
      const s = said.get(w)
      s.channels.add(v.channel_id)
      s.videos.add(v.video_id)
      s.views += v.views
    }
  }
  const kept = []
  for (const [w, s] of [...said].filter(([, x]) => x.channels.size >= NEWS.TOGETHER)
    .sort((a, b) => b[1].channels.size - a[1].channels.size || b[1].views - a[1].views)) {
    // '전기요금'과 '고지서'처럼 거의 같은 영상들을 가리키면 앞선 말만 남긴다
    if (kept.some((k) => [...s.videos].filter((id) => k.s.videos.has(id)).length >= s.videos.size * 0.7)) continue
    kept.push({ w, s })
    if (kept.length >= limit) break
  }
  return kept.map(({ w, s }) => ({ w, channels: s.channels.size, videos: s.videos.size }))
}

function createNews({
  app, supabase, requireAuth, ytGet, parseDuration, isQuotaError, sendYtError, addUnitsToday, unitsToday,
  logFailure, readSettings, toggleSetting, resolveChannelId, interestKeywords, extractKeywords, sensitiveHits,
  watchedChannelIds, dismissedChannelIds, copyToRadar
}) {
  let ready = false
  // 도는 중인 일. 몇 분 걸릴 수 있어 화면은 기다리지 않고 진행 상황만 물어본다.
  const state = { running: null, done: 0, total: 0, found: 0, last: null }

  // 없다는 답은 기억하지 않는다. SQL 을 실행하면 재시작 없이 바로 켜져야 한다.
  async function tablesReady() {
    if (ready) return true
    const [a, b] = await Promise.all([
      supabase.from('yt_news_channels').select('channel_id').limit(1),
      supabase.from('yt_news_videos').select('video_id').limit(1)
    ])
    ready = !a.error && !b.error
    return ready
  }

  async function readAll(table, columns, order, narrow = (q) => q) {
    const rows = []
    for (let page = 0; page < 60; page++) {
      const { data, error } = await narrow(supabase.from(table).select(columns))
        .order(order).range(page * 1000, page * 1000 + 999)
      if (error) throw error
      rows.push(...data)
      if (data.length < 1000) break
    }
    return rows
  }

  // 관리 › 걸러내기에 적어 둔 관심·제외 키워드도 여기서 같이 쓴다.
  const words = keep('뉴스 키워드', async () => {
    const { data, error } = await supabase.from('yt_watches').select('type, value')
      .in('type', ['include_kw', 'exclude_kw']).eq('active', true)
    if (error) throw error
    const of = (type) => data.filter((w) => w.type === type).map((w) => w.value)
    return { include: of('include_kw'), exclude: of('exclude_kw') }
  }, NEWS.FRESH_MS)
  const channels = keep('뉴스 채널', () => readAll('yt_news_channels', '*', 'channel_id'), NEWS.FRESH_MS)
  const videos = keep('뉴스 영상', () => readAll('yt_news_videos', '*', 'video_id'), NEWS.FRESH_MS)

  const hardTest = (exclude) => (title) => HARD_RE.test(title) || EXCLUDE_RE.test(title)
    || sensitiveHits(title).length > 0 || exclude.some((w) => title.includes(w))

  // ---- 유튜브에서 읽기

  // 업로드 재생목록(UU…)의 앞 글자를 바꾸면 갈래별 목록이 된다: UULF 긴 영상만, UULP 많이 본 순.
  // 공식 문서에는 없는 이름이라, 없다고 하면(404) 다른 길로 간다.
  const listOf = (prefix, channelId) => prefix + channelId.slice(2)

  async function playlistIds(playlistId, pages, spend, until = null) {
    const ids = []
    let pageToken
    for (let i = 0; i < pages; i++) {
      const data = await ytGet('playlistItems', { part: 'contentDetails', playlistId, maxResults: 50, pageToken })
      spend(1)
      const items = (data.items ?? []).map((x) => x.contentDetails).filter((c) => c?.videoId)
      ids.push(...items.map((c) => c.videoId))
      pageToken = data.nextPageToken
      const oldest = items.at(-1)?.videoPublishedAt
      if (!pageToken || !oldest || (until && Date.parse(oldest) < until)) break
    }
    return ids
  }

  async function uploads(channelId, pages, spend, until) {
    try {
      return await playlistIds(listOf('UULF', channelId), pages, spend, until)
    } catch (err) {
      if (err.status !== 404) throw err
      return playlistIds(listOf('UU', channelId), pages, spend, until)
    }
  }

  // 역대 많이 본 영상. 목록을 못 읽으면 검색 한 번으로 대신한다.
  async function popular(channelId, spend, budget) {
    try {
      return await playlistIds(listOf('UULP', channelId), NEWS.POPULAR_PAGES, spend)
    } catch (err) {
      if (err.status !== 404) throw err
      if (budget.searches <= 0) return null // 다음 날 이어서 한다
      budget.searches -= 1
      const data = await ytGet('search', { part: 'id', type: 'video', channelId, order: 'viewCount', maxResults: 50 })
      spend(100)
      return (data.items ?? []).map((i) => i.id?.videoId).filter(Boolean)
    }
  }

  async function details(ids, spend) {
    const out = []
    for (let i = 0; i < ids.length; i += 50) {
      const data = await ytGet('videos', { part: 'snippet,statistics,contentDetails', id: ids.slice(i, i + 50).join(',') })
      spend(1)
      out.push(...(data.items ?? []))
    }
    return out.filter((v) => (v.snippet?.liveBroadcastContent ?? 'none') === 'none').map((v) => ({
      video_id: v.id,
      channel_id: v.snippet?.channelId,
      title: v.snippet?.title ?? '(제목 없음)',
      published_at: v.snippet?.publishedAt,
      duration_sec: parseDuration(v.contentDetails?.duration),
      views: Number(v.statistics?.viewCount ?? 0),
      likes: Number(v.statistics?.likeCount ?? 0),
      comments: Number(v.statistics?.commentCount ?? 0),
      category: v.snippet?.categoryId ?? null
    }))
  }

  async function channelInfo(ids, spend) {
    const out = new Map()
    for (let i = 0; i < ids.length; i += 50) {
      const data = await ytGet('channels', { part: 'snippet,statistics', id: ids.slice(i, i + 50).join(',') })
      spend(1)
      for (const c of data.items ?? []) out.set(c.id, infoOf(c))
    }
    return out
  }
  const infoOf = (c) => ({
    channel_id: c.id, title: c.snippet?.title ?? c.id, handle: c.snippet?.customUrl ?? null,
    subscribers: c.statistics?.hiddenSubscriberCount ? null : Number(c.statistics?.subscriberCount ?? 0)
  })

  // ---- 저장

  const forRow = ({ category, ...v }) => ({ ...v, checked_at: new Date().toISOString() })
  // 제외 표시(status)와 처음 본 날은 보내지 않으므로 다시 모아도 바뀌지 않는다.
  async function saveVideos(list) {
    for (let i = 0; i < list.length; i += 500) {
      const { error } = await supabase.from('yt_news_videos')
        .upsert(list.slice(i, i + 500).map(forRow), { onConflict: 'video_id' })
      if (error) throw error
    }
  }
  async function patchChannel(id, patch) {
    const { error } = await supabase.from('yt_news_channels').update(patch).eq('channel_id', id)
    if (error) throw error
  }

  // ---- 모으기

  async function seed(report, spend) {
    const byId = SEED.filter(([k]) => k.startsWith('UC'))
    const found = []
    const info = await channelInfo(byId.map(([k]) => k), spend)
    for (const s of byId) found.push([s, info.get(s[0])])
    for (const s of SEED.filter(([k]) => k.startsWith('@'))) {
      const data = await ytGet('channels', { part: 'snippet,statistics', forHandle: s[0] })
      spend(1)
      found.push([s, data.items?.[0] && infoOf(data.items[0])])
    }
    const rows = []
    for (const [[key, name, kind], c] of found) {
      if (c && name.test(c.title)) rows.push({ ...c, kind, status: 'on', source: '처음 넣은 채널' })
      else report.missed.push(c ? `${key} (이름이 달라요: ${c.title})` : key)
    }
    if (rows.length === 0) return
    const { error } = await supabase.from('yt_news_channels')
      .upsert(rows, { onConflict: 'channel_id', ignoreDuplicates: true })
    if (error) throw error
  }

  async function scanChannel(c, spend, budget) {
    const first = !c.checked_at
    const until = Date.now() - (first ? NEWS.FIRST_DAYS : NEWS.DAILY_DAYS) * DAY
    const recent = (await details(await uploads(c.channel_id, first ? NEWS.FIRST_PAGES : NEWS.DAILY_PAGES, spend, until), spend))
      .filter(fitsLength)
    const usual = usualViews(recent) ?? c.usual_views ?? null

    const patch = { usual_views: usual, checked_at: new Date().toISOString() }
    const found = new Map(recent.map((v) => [v.video_id, v]))
    if (!c.popular_at || ageDays(c.popular_at) >= NEWS.POPULAR_DAYS) {
      const ids = await popular(c.channel_id, spend, budget)
      if (ids) {
        for (const v of await details(ids.filter((id) => !found.has(id)), spend)) if (fitsLength(v)) found.set(v.video_id, v)
        patch.popular_at = patch.checked_at
      }
    }
    // 다른 채널과 함께 올린 영상은 채널이 다르게 적혀 온다. 어느 목록에서 찾았는지로 적는다.
    const hits = [...found.values()].filter((v) => isHit(v, usual, c.subscribers)).map((v) => ({ ...v, channel_id: c.channel_id }))
    await saveVideos(hits)
    await patchChannel(c.channel_id, patch)
    return { seen: found.size, hits: hits.length, videos: hits, patch }
  }

  // 이미 쌓인 영상의 조회수를 고친다. 유튜브에서 사라진 영상은 목록에서도 지운다.
  async function refreshVideos(spend, startedAt) {
    const due = (await videos.refresh())
      .filter((v) => v.checked_at < startedAt
        && ageDays(v.checked_at) >= (ageDays(v.published_at) <= NEWS.FRESH_DAYS ? 0.5 : NEWS.OLD_DAYS))
      .sort((a, b) => (a.checked_at < b.checked_at ? -1 : 1)).slice(0, NEWS.REFRESH_MAX)
    for (let i = 0; i < due.length; i += 50) {
      const part = due.slice(i, i + 50)
      const got = await details(part.map((v) => v.video_id), spend)
      if (got.length === 0 && part.length > 5) throw new Error('유튜브가 빈 답을 줘서 지우지 않고 멈춥니다')
      const home = new Map(part.map((v) => [v.video_id, v.channel_id]))
      await saveVideos(got.map((v) => ({ ...v, channel_id: home.get(v.video_id) })))
      const alive = new Set(got.map((v) => v.video_id))
      const gone = part.map((v) => v.video_id).filter((id) => !alive.has(id))
      if (gone.length) {
        const { error } = await supabase.from('yt_news_videos').delete().in('video_id', gone)
        if (error) throw error
      }
    }
    return due.length
  }

  async function dropOld() {
    const old = new Map()
    for (const v of await videos.refresh()) {
      if (v.status !== 'new' || ageDays(v.published_at) <= NEWS.KEEP_DAYS) continue
      if (!old.has(v.channel_id)) old.set(v.channel_id, [])
      old.get(v.channel_id).push(v)
    }
    const drop = [...old.values()].flatMap((l) => l.sort((a, b) => b.views - a.views).slice(NEWS.KEEP_OLD)).map((v) => v.video_id)
    for (let i = 0; i < drop.length; i += 100) {
      const { error } = await supabase.from('yt_news_videos').delete().in('video_id', drop.slice(i, i + 100))
      if (error) throw error
    }
    return drop.length
  }

  // 일 하나를 돌린다. 겹쳐 돌지 않게 하고, 쓴 양은 조금씩 장부에 적어 도중에 꺼져도 남긴다.
  async function exclusive(name, stop, job) {
    if (state.running) return null
    Object.assign(state, { running: name, done: 0, total: 0, found: 0 })
    const report = { what: name, at: new Date().toISOString(), units: 0, missed: [], errors: [] }
    let unsaved = 0
    const flush = () => { if (unsaved) addUnitsToday(unsaved, 'news'); unsaved = 0 }
    const spend = (n) => { report.units += n; unsaved += n; if (unsaved >= 20) flush() }
    try {
      const base = await unitsToday()
      const left = () => stop - base - report.units
      await job(report, spend, left)
    } catch (err) {
      logFailure(`news:${name}`, err)
      if (isQuotaError(err)) report.aborted = 'quota'
      else report.errors.push(err.message)
    } finally {
      flush()
      await Promise.all([videos, channels].map((part) => {
        part.change()
        return part.refresh().catch((err) => { part.drop(); console.error('[news] 다시 읽기 실패:', err.message) })
      }))
      state.running = null
      state.last = report
    }
    console.log(`[news] ${name} 완료`, JSON.stringify(report))
    if (waiting.size) setImmediate(() => scanWaiting().catch((err) => console.error('[news] 실패:', err.message)))
    return report
  }

  // 몇 개씩 함께 돌린다. 한 채널이 실패해도 나머지는 계속하고, 할당량이 바닥나면 모두 멈춘다.
  async function eachOf(list, report, left, cost, work) {
    state.total += list.length
    const queue = [...list]
    await Promise.all(Array.from({ length: NEWS.AT_ONCE }, async () => {
      while (queue.length && !report.aborted) {
        if (left() < cost) { report.aborted = 'budget'; return }
        const item = queue.shift()
        try {
          await work(item)
        } catch (err) {
          logFailure(`news:${item.title ?? item.channel_id}`, err)
          if (isQuotaError(err)) report.aborted = 'quota'
          else report.errors.push(`${item.title ?? item.channel_id}: ${err.message}`)
        }
        state.done += 1
      }
    }))
  }

  const scan = (stop, only = null) => exclusive('scan', stop, async (report, spend, left) => {
    if ((await channels.refresh()).length === 0) {
      await seed(report, spend)
      await channels.refresh()
    }
    const on = (await channels.get()).filter((c) => c.status === 'on' && (!only || c.channel_id === only))
      .sort((a, b) => ((a.checked_at ?? '') < (b.checked_at ?? '') ? -1 : 1)) // 오래 안 본 채널부터
    const info = await channelInfo(on.map((c) => c.channel_id), spend)
    const budget = { searches: NEWS.POPULAR_SEARCHES }
    report.channels = 0
    report.hits = 0
    await eachOf(on, report, left, 30, async (c) => {
      const now = info.get(c.channel_id)
      if (!now) throw new Error('유튜브에서 채널을 찾지 못했어요')
      await patchChannel(c.channel_id, { title: now.title, handle: now.handle, subscribers: now.subscribers })
      const r = await scanChannel({ ...c, subscribers: now.subscribers }, spend, budget)
      report.channels += 1
      report.hits += r.hits
    })
    if (only || report.aborted) return
    report.refreshed = await refreshVideos(spend, report.at)
    report.dropped = await dropOld()
  })

  // 목록 한 쪽을 읽고, 처음 보는 영상 중 많이 본 것을 돌려준다. 어디까지 읽었는지는 spot 에 적는다.
  async function digPage(c, lane, spot, spend, known) {
    spot.list ??= lane === 'popular' ? 'UULP' : 'UULF'
    let data
    try {
      data = await ytGet('playlistItems', {
        part: 'contentDetails', playlistId: listOf(spot.list, c.channel_id), maxResults: 50, pageToken: spot.token
      })
    } catch (err) {
      spend(1)
      // 이어 읽을 자리가 더는 통하지 않으면 처음부터. 이미 읽은 날짜는 아래에서 건너뛴다.
      if (err.status === 400 && spot.token) { spot.token = null; return [] }
      if (err.status !== 404) throw err
      if (spot.list === 'UULF') Object.assign(spot, { list: 'UU', token: null })
      else spot.end = true
      return []
    }
    spend(1)
    const items = (data.items ?? []).map((x) => x.contentDetails).filter((x) => x?.videoId)
    const oldest = items.map((x) => x.videoPublishedAt).filter(Boolean).sort()[0]
    spot.token = data.nextPageToken ?? null
    spot.pages = (spot.pages ?? 0) + 1
    if (!spot.token) spot.end = true

    if (lane === 'recent' && oldest) {
      // 채널을 처음 넣을 때 읽은 만큼과 지난번에 읽은 날짜까지는 다시 묻지 않는다
      const firstRead = spot.pages <= NEWS.FIRST_PAGES && Date.parse(oldest) >= Date.parse(c.added_at) - NEWS.FIRST_DAYS * DAY
      const again = spot.at && oldest >= spot.at
      if (!spot.at || oldest < spot.at) spot.at = oldest
      if (firstRead || again) return []
    }
    const list = (await details(items.map((x) => x.videoId).filter((id) => !known.has(id)), spend)).filter(fitsLength)
    // 많이 본 순이라, 한 쪽이 통째로 10만 회 밑이면 그 뒤는 볼 것이 없다
    if (lane === 'popular' && list.length && list.every((v) => v.views < BURST.VIEWS)) spot.end = true
    return list.filter((v) => isHit(v, c.usual_views, c.subscribers)).map((v) => ({ ...v, channel_id: c.channel_id }))
  }

  // [더 찾기]. 누를 때마다 고른 기간 안에서 아직 안 읽은 옛 영상으로 거슬러 간다.
  const dig = ({ days, kind, channel }) => exclusive('dig', NEWS.DIG_STOP, async (report, spend, left) => {
    const { exclude } = await words.get()
    const isHard = hardTest(exclude)
    const known = new Set((await videos.refresh()).map((v) => v.video_id))
    const list = (await channels.refresh())
      .filter((c) => c.status === 'on' && (!kind || c.kind === kind) && (!channel || c.channel_id === channel))
      .map((c) => ({ ...c }))
    Object.assign(report, { days, added: 0, hard: 0, left: 0 })
    state.total = NEWS.DIG_UNITS
    const use = (n) => { spend(n); state.done = Math.min(report.units, NEWS.DIG_UNITS) }
    const count = (hits) => {
      for (const v of hits) {
        if (known.has(v.video_id)) continue
        known.add(v.video_id)
        report.added += 1
        if (isHard(v.title)) report.hard += 1
      }
      state.found = report.added
    }
    const room = (need) => {
      if (left() < need) report.aborted = 'budget'
      return !report.aborted && report.units < NEWS.DIG_UNITS
    }
    const busy = new Set()
    const failed = new Set()
    // 채널 하나씩 맡아 돈다. 한 채널이 실패해도 나머지는 계속한다.
    const together = (pick, work) => Promise.all(Array.from({ length: NEWS.AT_ONCE }, async () => {
      while (room(10)) {
        const c = pick()
        if (!c) return
        busy.add(c)
        try {
          await work(c)
        } catch (err) {
          failed.add(c)
          logFailure(`news:${c.title}`, err)
          if (isQuotaError(err)) report.aborted = 'quota'
          else report.errors.push(`${c.title}: ${err.message}`)
        }
        busy.delete(c)
      }
    }))

    // 먼저 최근 며칠. 더 거슬러 읽을 것이 없으면 조금 더 자주 본다.
    const hours = list.some((c) => digLeft(c, days)) ? NEWS.DIG_RECENT_HOURS : 1
    const stale = list.filter((c) => !c.checked_at || ageDays(c.checked_at) * 24 >= hours)
    const budget = { searches: 0 }
    await together(() => stale.shift(), async (c) => {
      const r = await scanChannel(c, use, budget)
      Object.assign(c, r.patch)
      count(r.videos)
    })

    // 그다음은 가장 덜 거슬러 읽은 채널부터. 그래야 모든 채널이 고르게 옛날로 간다.
    const depth = (c) => (digLeft(c, days) === 'popular' ? `p${c.why?.dig?.popular?.pages ?? 0}`.padStart(6, ' ')
      : c.why?.dig?.recent?.at ?? 'z')
    const next = () => list.filter((c) => !busy.has(c) && !failed.has(c) && digLeft(c, days))
      .sort((a, b) => (days == null
        ? (a.why?.dig?.turns ?? 0) - (b.why?.dig?.turns ?? 0)
        : depth(a) < depth(b) ? 1 : -1))[0]
    await together(next, async (c) => {
      const spots = structuredClone(c.why?.dig ?? {})
      const hits = []
      for (let i = 0; i < NEWS.DIG_PAGES && (i === 0 || room(2)); i++) {
        const lane = digLeft({ why: { dig: spots } }, days)
        if (!lane) break
        spots[lane] ??= {}
        hits.push(...await digPage(c, lane, spots[lane], use, known))
      }
      spots.turns = (spots.turns ?? 0) + 1
      // 영상을 먼저 적고 자리를 적는다. 중간에 꺼지면 다시 읽을 뿐 빠뜨리지 않는다.
      await saveVideos(hits)
      count(hits)
      const why = { ...c.why, dig: spots }
      await patchChannel(c.channel_id, { why })
      c.why = why
    })
    report.left = list.filter((c) => digLeft(c, days)).length
  })

  // 새로 넣은 채널은 바로 모은다. 다른 일이 도는 중이면 끝난 뒤에 이어서 한다.
  const waiting = new Set()
  async function scanWaiting() {
    while (waiting.size && !state.running) {
      const [id] = waiting
      waiting.delete(id)
      await scan(NEWS.MANUAL_STOP, id)
    }
  }
  function scanSoon(id) {
    waiting.add(id)
    scanWaiting().catch((err) => console.error('[news] 실패:', err.message))
  }

  // ---- 늘리기

  // 이미 모아 둔 것에서 먼저 찾는다. 유닛을 쓰지 않는다.
  async function knownFits(isHard) {
    const found = new Map()
    const at = (v) => {
      if (!found.has(v.channel_id)) found.set(v.channel_id, { channel_id: v.channel_id, title: v.channel_title, picks: 0, vqn: 0, from: [] })
      return found.get(v.channel_id)
    }
    // 표가 없는 곳은 건너뛴다 (VQN 이나 후보함 SQL 을 아직 안 돌린 경우)
    const vqn = await readAll('yt_vqn_videos', 'video_id,channel_id,channel_title,title,views,reach,status', 'video_id',
      (q) => q.eq('in_topic', true).neq('status', 'skip')).catch(() => [])
    for (const v of vqn) {
      if (!v.channel_id || isHard(v.title)) continue
      if (v.status === 'pick') at(v).picks += 1
      if (isBurst({ views: v.views, reach: v.reach == null ? null : Number(v.reach) })) at(v).vqn += 1
    }
    const picked = await readAll('yt_videos', 'video_id,channel_id,channel_title', 'video_id',
      (q) => q.gte('pick_level', 1)).catch(() => [])
    for (const v of picked) if (v.channel_id) at(v).picks += 1
    return [...found.values()].filter((c) => c.picks > 0 || c.vqn >= 2)
  }

  // 관심 키워드와, 담아 둔 영상 제목에 자주 나온 말로 찾는다. 매번 같은 말만 돌지 않게 섞는다.
  async function searchTerms(n, include) {
    const pool = [...new Set([...include, ...await interestKeywords(30)])]
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]]
    }
    return pool.slice(0, n)
  }

  async function searchFits(term, spend) {
    const ko = /[가-힣]/.test(term)
    const data = await ytGet('search', {
      part: 'snippet', type: 'video', q: term, order: 'viewCount', videoDuration: 'medium', maxResults: 50,
      publishedAfter: new Date(Date.now() - NEWS.SEARCH_DAYS * DAY).toISOString(),
      ...(ko ? { regionCode: 'KR', relevanceLanguage: 'ko' } : {})
    })
    spend(100)
    const found = new Map()
    for (const { snippet: s } of data.items ?? []) {
      if (!s?.channelId) continue
      const c = found.get(s.channelId) ?? { channel_id: s.channelId, title: s.channelTitle, picks: 0, vqn: 0, from: [term], times: 0 }
      c.times += 1
      found.set(s.channelId, c)
    }
    return [...found.values()]
  }

  const expand = (stop, term = null) => exclusive('expand', stop, async (report, spend, left) => {
    const [{ include, exclude }, have, watched, dismissed] = await Promise.all([
      words.get(), channels.refresh(), watchedChannelIds(), dismissedChannelIds()
    ])
    const isHard = hardTest(exclude)
    // 내가 넣거나 뺀 채널, 감시 중이거나 관심없음을 누른 채널, 얼마 전에 확인한 채널은 다시 권하지 않는다.
    const skip = new Set([...watched, ...dismissed, ...have.filter((c) => !['cand', 'weak'].includes(c.status)
      || (c.checked_at && ageDays(c.checked_at) < NEWS.RECHECK_DAYS)).map((c) => c.channel_id)])

    const pool = new Map((term ? [] : await knownFits(isHard)).map((c) => [c.channel_id, c]))
    report.terms = term ? [term] : await searchTerms(NEWS.SEARCHES, include)
    for (const t of [...report.terms]) {
      if (left() < 100 + NEWS.CHECK * 2) { report.aborted = 'budget'; break }
      for (const c of await searchFits(t, spend)) {
        const old = pool.get(c.channel_id)
        if (old) { old.from.push(t); old.times = (old.times ?? 0) + c.times } else pool.set(c.channel_id, c)
      }
    }
    const weight = (c) => c.picks * 3 + c.vqn + (c.times ?? 0)
    const list = [...pool.values()].filter((c) => !skip.has(c.channel_id)).sort((a, b) => weight(b) - weight(a)).slice(0, NEWS.CHECK)
    report.checked = 0
    report.found = 0
    if (report.aborted || list.length === 0) return
    const info = await channelInfo(list.map((c) => c.channel_id), spend)
    await eachOf(list, report, left, 5, async (c) => {
      const now = info.get(c.channel_id)
      if (!now) return
      const recent = await details(await uploads(c.channel_id, 1, spend), spend)
      const r = judge(recent, now.subscribers, c, isHard)
      const { error } = await supabase.from('yt_news_channels').upsert({
        ...now, kind: r.kind ?? '지식·해설', status: r.ok ? 'cand' : 'weak', score: r.score, why: r.why ?? null,
        usual_views: usualViews(recent.filter(fitsLength)), checked_at: new Date().toISOString(),
        source: c.from.length ? `검색: ${c.from.slice(0, 3).join(', ')}` : '이미 모아 둔 것에서'
      }, { onConflict: 'channel_id' })
      if (error) throw error
      report.checked += 1
      if (r.ok) report.found += 1
    })
  })

  async function daily() {
    if (!(await tablesReady())) return console.log('[news] 표가 없어 건너뜁니다 (TODO-SQL.md 0-K)')
    if (!(await readSettings()).newsDailyOn) return console.log('[news] 매일 모으기가 꺼져 있습니다')
    if ((await channels.refresh()).length === 0) return console.log('[news] 아직 시작하지 않았습니다')
    await scan(NEWS.AUTO_STOP)
  }
  async function weekly() {
    if (!(await tablesReady()) || !(await readSettings()).newsDailyOn) return
    if ((await channels.refresh()).length === 0) return
    await expand(NEWS.AUTO_STOP)
  }

  // 상태바 '예상'에 더할 하루치. 방송사는 영상이 많아 하루 몇 쪽씩 읽는다.
  async function estimate() {
    if (!(await tablesReady())) return 0
    const list = (await channels.get()).filter((c) => c.status === 'on')
    if (list.length === 0) return 0
    const tv = list.filter((c) => c.kind === '방송 뉴스').length
    return tv * 16 + (list.length - tv) * 3 + Math.ceil((NEWS.SEARCHES * 100 + NEWS.CHECK * 2) / 7)
  }

  // ---- 화면용 API

  const wrap = (fn) => async (req, res) => {
    try {
      if (!(await tablesReady())) return res.status(503).json({ error: 'TODO-SQL.md 0-K 의 SQL 을 먼저 실행해 주세요', setup: true })
      await fn(req, res)
    } catch (err) {
      sendYtError(res, err)
    }
  }
  const progress = () => ({ running: state.running, done: state.done, total: state.total, found: state.found, last: state.last })
  // 답을 먼저 주고 뒤에서 돌린다
  const start = (res, job) => {
    if (state.running) return res.status(409).json({ error: '이미 모으는 중이에요. 끝나면 화면이 바뀌어요' })
    job().catch((err) => console.error('[news] 실패:', err.message))
    res.json({ ok: true, ...progress() })
  }

  app.get('/api/news/progress', requireAuth, (req, res) => res.json(progress()))

  app.get('/api/news', requireAuth, async (req, res) => {
    try {
      if (!(await tablesReady())) return res.json({ ready: false })
      const [chans, all, { exclude }] = await Promise.all([channels.get(), videos.get(), words.get()])
      const on = new Map(chans.filter((c) => c.status === 'on').map((c) => [c.channel_id, c]))
      if (on.size === 0) return res.json({ ready: true, empty: true, seeds: SEED.length, progress: progress() })

      const isHard = hardTest(exclude)
      const q = req.query
      const days = PERIODS[q.period] === undefined ? 30 : PERIODS[q.period]
      const status = ['pick', 'skip'].includes(q.status) ? q.status : 'new'
      const [min, max] = LENGTHS[q.length] ?? [0, null]
      const text = String(q.q ?? '').trim().toLowerCase()

      // 기간·상태까지 고른 것이 바탕이다. 여기서 갈래별 건수와 '함께 터진 말'을 센다.
      // since: 방금 [더 찾기]로 찾은 것만. 서버와 DB 의 시계가 조금 다를 수 있어 몇 초 앞에서부터 본다.
      const since = Date.parse(q.since) - 5000
      const base = all.filter((v) => on.has(v.channel_id) && v.status === status
        && (since ? Date.parse(v.first_seen_at) >= since : days == null || ageDays(v.published_at) <= days))
      const calm = q.hard === '1' ? base : base.filter((v) => !isHard(v.title))
      const picked = calm.filter((v) => {
        const c = on.get(v.channel_id)
        return (!q.kind || c.kind === q.kind) && (!q.channel || v.channel_id === q.channel)
          && v.duration_sec >= min && (max == null || v.duration_sec < max)
      })
      const kinds = {}
      for (const v of calm) { const k = on.get(v.channel_id).kind; kinds[k] = (kinds[k] ?? 0) + 1 }

      const found = picked.filter((v) => !text || v.title.toLowerCase().includes(text)).map((v) => {
        const c = on.get(v.channel_id)
        return {
          ...v, channel_title: c.title, kind: c.kind, subscribers: c.subscribers,
          multiple: c.usual_views ? round(v.views / c.usual_views, 1) : null,
          talk: v.views ? v.comments / v.views : 0
        }
      })
      const by = {
        multiple: (a, b) => (b.multiple ?? 0) - (a.multiple ?? 0),
        talk: (a, b) => b.talk - a.talk,
        new: (a, b) => (a.published_at < b.published_at ? 1 : -1)
      }[q.sort] ?? ((a, b) => b.views - a.views)
      found.sort(by)

      const offset = Math.max(0, Number.parseInt(q.offset, 10) || 0)
      res.json({
        ready: true, total: found.length, page: NEWS.PAGE, hidden: base.length - calm.length,
        rows: found.slice(offset, offset + NEWS.PAGE).map(({ talk, ...v }) => ({ ...v, talk: round(talk * 1000, 1) })),
        words: togetherWords(calm, extractKeywords), kinds,
        channels: [...on.values()].map((c) => ({ id: c.channel_id, title: c.title, kind: c.kind }))
          .sort((a, b) => a.title.localeCompare(b.title, 'ko')),
        cands: chans.filter((c) => c.status === 'cand').length,
        dig: {
          units: NEWS.DIG_UNITS,
          left: [...on.values()].filter((c) => (!q.kind || c.kind === q.kind) && (!q.channel || c.channel_id === q.channel)
            && digLeft(c, days)).length
        },
        progress: progress()
      })
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  app.get('/api/news/channels', requireAuth, wrap(async (req, res) => {
    const [chans, all, { newsDailyOn }] = await Promise.all([channels.get(), videos.get(), readSettings()])
    const count = new Map()
    for (const v of all) {
      const c = count.get(v.channel_id) ?? { hits: 0, month: 0 }
      c.hits += 1
      if (ageDays(v.published_at) <= 30) c.month += 1
      count.set(v.channel_id, c)
    }
    const of = (status) => chans.filter((c) => c.status === status)
    res.json({
      on: of('on').map((c) => ({ ...c, ...(count.get(c.channel_id) ?? { hits: 0, month: 0 }) }))
        .sort((a, b) => (b.subscribers ?? 0) - (a.subscribers ?? 0)),
      off: [...of('off'), ...of('skip')],
      cands: of('cand').sort((a, b) => (b.score ?? 0) - (a.score ?? 0)),
      weak: of('weak').length, kinds: KINDS, daily_on: newsDailyOn, progress: progress(),
      cost: { search: NEWS.SEARCHES * 100 + NEWS.CHECK * 2 + 1, word: 100 + NEWS.CHECK * 2 + 1 }
    })
  }))

  app.post('/api/news/run', requireAuth, wrap(async (req, res) => {
    if (req.body?.what === 'dig') {
      const { period, kind, channel } = req.body
      const days = PERIODS[period] === undefined ? 30 : PERIODS[period]
      return start(res, () => dig({ days, kind: String(kind ?? ''), channel: String(channel ?? '') }))
    }
    const term = String(req.body?.term ?? '').trim().slice(0, 60) || null
    start(res, () => (req.body?.what === 'expand' ? expand(NEWS.MANUAL_STOP, term) : scan(NEWS.MANUAL_STOP)))
  }))

  async function setStatus(id, status) {
    const { error } = await supabase.from('yt_news_videos').update({ status }).eq('video_id', id)
    if (error) throw error
    videos.change((list) => { for (const v of list) if (v.video_id === id) v.status = status })
  }

  app.post('/api/news/status', requireAuth, wrap(async (req, res) => {
    const { video_id: id, status } = req.body ?? {}
    if (!id || !['new', 'pick', 'skip'].includes(status)) return res.status(400).json({ error: '입력을 확인해 주세요' })
    await setStatus(id, status)
    res.json({ ok: true })
  }))

  // 후보함은 yt_videos 를 읽는다. 담을 영상만 그쪽에 옮겨 적고, 담기 자체는 화면이 /api/pick 으로 한다.
  // 그래야 용도 짐작과 댓글 모으기가 다른 목록에서 담을 때와 똑같이 돈다.
  app.post('/api/news/copy', requireAuth, wrap(async (req, res) => {
    const id = String(req.body?.video_id ?? '')
    if (!(await videos.get()).some((v) => v.video_id === id)) return res.status(404).json({ error: '목록에 없는 영상이에요' })
    await copyToRadar(id)
    res.json({ ok: true })
  }))

  app.post('/api/news/channels', requireAuth, wrap(async (req, res) => {
    const value = String(req.body?.value ?? '').trim()
    if (!value) return res.status(400).json({ error: '채널 주소나 @핸들을 적어 주세요' })
    const kind = KINDS.includes(req.body?.kind) ? req.body.kind : KINDS[1]
    const id = await resolveChannelId(value)
    if (!id) return res.status(400).json({ error: '채널을 찾지 못했어요' })
    if ((await channels.get()).some((c) => c.channel_id === id && c.status === 'on')) {
      return res.status(400).json({ error: '이미 모으고 있는 채널이에요' })
    }
    const info = (await channelInfo([id], (n) => addUnitsToday(n, 'news'))).get(id)
    if (!info) return res.status(400).json({ error: '채널을 찾지 못했어요' })
    const { error } = await supabase.from('yt_news_channels')
      .upsert({ ...info, kind, status: 'on', source: '직접 넣음', checked_at: null, popular_at: null }, { onConflict: 'channel_id' })
    if (error) throw error
    channels.drop()
    scanSoon(id)
    res.json({ ok: true, title: info.title, progress: progress() })
  }))

  app.post('/api/news/channels/:id', requireAuth, wrap(async (req, res) => {
    const { status, kind } = req.body ?? {}
    const patch = {}
    if (['on', 'off', 'skip'].includes(status)) patch.status = status
    if (KINDS.includes(kind)) patch.kind = kind
    const now = (await channels.get()).find((c) => c.channel_id === req.params.id)
    if (!now || Object.keys(patch).length === 0) return res.status(400).json({ error: '입력을 확인해 주세요' })
    // 권한 채널을 넣으면 처음부터 다시 읽는다. 확인할 때는 최근 50개만 봤다.
    const fresh = patch.status === 'on' && now.status !== 'on' && !now.popular_at
    if (fresh) patch.checked_at = null
    await patchChannel(now.channel_id, patch)
    channels.change((list) => { for (const c of list) if (c.channel_id === now.channel_id) Object.assign(c, patch) })
    if (fresh) scanSoon(now.channel_id)
    res.json({ ok: true, progress: progress() })
  }))

  app.post('/api/settings/news-daily', requireAuth, async (req, res) => {
    try {
      res.json(await toggleSetting('newsDaily', req.body?.on))
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  return { daily, weekly, estimate, tablesReady, scan, expand }
}

module.exports = { createNews, NEWS, SEED, isHit, judge, togetherWords, usualViews, HARD_RE }
