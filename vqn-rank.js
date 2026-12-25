// VQN 목록에 무엇을 먼저 보일지, 어떤 주제가 꾸준한지 정한다. DB 와 유튜브를 부르지 않는 계산만 둔다.
// 레이더와 vqn-site 가 같은 표를 쓰므로 이 파일은 두 곳에 똑같이 둔다.
const { tagValues } = require('./vqn-tags')

// ---- 소재: 분석할 만큼 크게 터진 영상
const BURST = {
  VIEWS: 100000,      // 이만큼은 봐야 '터졌다'고 본다. 구독자 100명에 몇천 회는 배수가 커도 뺀다
  REACH: 1,           // 조회수 ÷ 구독자
  BIG_VIEWS: 1000000, // 큰 채널은 구독자보다 적게 봐도, 이만큼 보면 담는다
  BIG_REACH: 0.3
}
const isBurst = (v) => v.views >= BURST.VIEWS && (v.reach == null || v.reach >= BURST.REACH
  || (v.views >= BURST.BIG_VIEWS && v.reach >= BURST.BIG_REACH))

// 조회수가 먼저고 배수는 거든다. 배수가 100배면 조회수 10배와 같은 무게다.
const burstScore = (v) => Math.log10(Math.max(1, v.views))
  + 0.5 * Math.log10(Math.min(100, Math.max(0.1, v.reach ?? 1)))

// ---- 화면(CC BY): 조회수는 보지 않는다. 화질과 장면으로만 고른다
// 말로 끌고 가는 영상은 화면만 떼어 쓰기 어렵다.
const TALK_RE = /레시피|리뷰|총평|공부법|해결법|이유|(?<![가-힣])[가-힣]{2,4}쌤|강의|강좌|인터뷰|설교|간증|팟캐스트|토크|브이로그|요약|\b(recipes?|review(s|ed)?|lectures?|interviews?|podcast|webinar|sermon|vlog|tutorial|how to|explained|why|gameplay|reaction|reacts?|haul|unboxing)\b/i
// 말 없이 장면이 이어지는 영상에 흔한 말
const FOOTAGE_RE = /주행|드라이브|풍경|전경|한 ?바퀴|\b(driving|drive tour|no talking|ambience|street view|scenery)\b/i
// 매물을 파는 채널도 드론으로 동네를 찍는다. 촬영 꼬리표가 있으면 살아남게 조금만 깎는다.
const AGENT_RE = /부동산|중개|\breal estate\b/i
// 제목이나 채널에 이런 말이 있으면 떼어 쓸 장면이 아니다. 지우지 않고 '쓸만한 것'에서만 뺀다.
const NOT_SCENE = [
  /플레이리스트|\bplay ?list\b|pʟᴀʏ|노래 ?모음|음악 ?모음|(힐링|카페|수면|감성|명상) ?음악|(?<![가-힣])명상(?!가)|팝송|발라드|통기타|클럽 ?믹스|재즈 ?(팝|타임)|음원|\blo-?fi|\bbgm\b|\bno copyright music\b|\bofficial (audio|m\/?v|music video)\b/i, // 음악
  /주가|주식|수혜주|급등주|테마주|종목|코스피|코스닥|\bstocks? (price|market|to buy|analysis)\b/i, // 주가
  /매물|급매|매매|분양 ?(문의|가|정보|안내|현장)|임대 ?(문의|안내)|타경|(상가|아파트|부동산|토지|주택|빌라|오피스텔|건물) ?(경매|투자)|\b(house|home|apartment|condo|property) for (sale|rent)\b/i, // 매물
  /오디오북|책 ?읽어|듣는 ?소설|\baudio ?books?\b/i, // 낭독
  /(출국|입국)(?!장|심사|장면| ?층).*airport (departure|arrival)|\bk-?pop\b.*공항/i, // 연예인 출입국
  /게임 ?플레이|\b(gta|minecraft|roblox|palworld|modded)\b/i, // 게임
  /민주당|국민의힘|조국혁신당|개혁신당|정치 ?코멘트/ // 국내 정당
]
const NOT_SCENE_CHANNEL = /뮤직|음악|music|주식|증권|주가|자본시장|민주당|국민의힘|k-?pop/i
// 𝐏𝐥𝐚𝐲𝐥𝐢𝐬𝐭 처럼 꾸민 글자는 보통 글자로 바꿔 본다
const plain = (s) => (s ?? '').normalize('NFKC')
const isScene = (v) => !NOT_SCENE.some((re) => re.test(plain(v.title))) && !NOT_SCENE_CHANNEL.test(plain(v.channel_title))

function sceneScore(v) {
  const shots = tagValues(v.cc_flags, 's')
  return (v.cc_score ?? 0) + (shots.includes('4K') ? 25 : 0) + (shots.some((s) => s !== '4K') ? 15 : 0)
    + (FOOTAGE_RE.test(v.title) ? 15 : 0) - (TALK_RE.test(v.title) ? 25 : 0)
    - (AGENT_RE.test(v.channel_title ?? '') ? 25 : 0) - (isScene(v) ? 0 : 100)
}
const isUsable = (v) => v.definition === 'hd' && sceneScore(v) >= 0

// 쓸만한 것 중에서는 한국 것, 최근 것을 먼저 보인다. 나머지도 숨기지 않고 뒤에 둔다.
function footageScore(v, now = Date.now()) {
  const days = v.published_at ? (now - Date.parse(v.published_at)) / 864e5 : Infinity
  const countries = tagValues(v.cc_flags, 'n')
  return sceneScore(v) + (countries[0] === '한국' ? 60 / countries.length : 0)
    + (days <= 90 ? 40 : days <= 365 ? 25 : days <= 730 ? 10 : 0)
    - (/shorts/i.test(v.title) ? 30 : 0) // 세로 화면이라 가로 영상에 쓰기 어렵다
}

// 한 채널이 목록 앞을 다 차지하지 않게, 같은 채널의 둘째 영상부터 점수를 조금씩 더 깎아 뒤로 보낸다.
const SAME_CHANNEL = 20
function spreadChannels(items) {
  const seen = new Map()
  return [...items].sort(byScore).map((it) => {
    const n = seen.get(it.v.channel_id) ?? 0
    seen.set(it.v.channel_id, n + 1)
    return { ...it, score: it.score - (it.v.channel_id ? n * SAME_CHANNEL : 0) }
  }).sort(byScore)
}
const byScore = (a, b) => b.score - a.score || (a.v.video_id < b.v.video_id ? -1 : 1)

// ---- 제목에서 보이는 끌리는 점
const HOOKS = [
  ['이유·질문', /왜|이유|까닭|어떻게|무엇|뭐가|\?|\bwhy\b|\bhow\b/i],
  ['숫자', /\d/],
  ['돈', /\d\s?(만|억|조)?\s?원|연봉|월급|가격|원가|수익|매출|부자|공짜|\$\d/],
  ['위기·몰락', /몰락|망한|망하|망했|위기|폭락|폐업|파산|최악|붕괴|사라지|사라진|무너/],
  ['숨은 이야기', /비밀|진실|진짜|실체|정체|몰랐|모르는|숨겨|숨은|아무도/],
  ['비교', /\bvs\b|비교|차이|보다/i],
  ['직접 해 봄', /직접|해봤|해 봤|가봤|가 봤|먹어봤|써봤|살아보|살아 보|체험|하루/]
]
// '2025년' 의 숫자는 끌리는 점이 아니라 날짜다
const hooksOf = (title) => {
  const text = (title ?? '').replace(/20\d\d/g, '')
  return HOOKS.filter(([, re]) => re.test(text)).map(([n]) => n)
}

// ---- 꾸준한 주제
const STEADY = { MIN_VIDEOS: 4, MIN_CHANNELS: 3, RECENT_DAYS: 90 }

// 주제 이름에 붙지만 그것만으로는 무슨 이야기인지 모르는 말
const VAGUE = new Set(('기업 시장 생활 산업 기술 변화 선택 비교 소비 국가 국가별 나라별 해외 한국 미국 일본 수도 정부 문화 지역 '
  + '미래 디지털 품질 가격 신제품 행사 지역행사 이슈 업계 근무문화 방송 효과 방식 생활가전 집안 접근 전환 공공기관 '
  + '건강 여가 체험 경제 기기 제조 공간 관광 여행 교통 일자리 치르는 프리미엄 멤버십 인구 가구 사회 교육 시험').split(' '))
const NOT_AFTER = { 파리: '(?!바게|크라|채|지옥|떼)', 로마: '(?!자|네)', 인도: '(?!네시아|적|주의)' }
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// '커피·카페' 는 둘 중 하나만 제목에 있어도 그 주제로 본다. 가릴 말이 없으면 null.
function topicMatcher(name) {
  const words = [...new Set(name.split(/[^가-힣A-Za-z0-9]+/).filter((w) => w.length >= 2 && !VAGUE.has(w)
    && (!/^AI[가-힣]?$/.test(w) || name.includes('인공지능'))))] // 'AI 부정행위' 의 AI 까지 찾으면 AI 영상이 다 딸려 온다
  if (words.length === 0) return null
  const re = new RegExp(words.map((w) => (/^[A-Za-z0-9]+$/.test(w)
    ? `(?<![A-Za-z0-9])${w}(?![A-Za-z0-9])` : reEsc(w) + (NOT_AFTER[w] ?? ''))).join('|'), 'i')
  return { words, re }
}

const JOSA_RE = /(으로|에서|까지|부터|에게|이라는|라는|이란|이라고|처럼|보다|만의|은|는|이|가|을|를|의|에|도|와|과|로|만)$/
const VERB_RE = /(니다|세요|[어아해]요|[을를할될]까|나요|하면|되면|리면|지면|하는|되는|하고|했다|한다|된다|이다)$/
const COMMON = new Set(('이렇게 저렇게 그렇게 이유 진짜 정말 이것 그것 우리 지금 이제 하는 있는 없는 되는 어떻게 무엇 모든 한번 요즘 최근 영상 오늘 사람 사람들 '
  + '가장 결국 그리고 하지만 다시 바로 절대 이런 저런 그런 때문 정도 이상 이하 한국 대한민국 뉴스 shorts the and for with this that '
  + 'full ep 다큐 다큐멘터리 방송 풀버전 몰아보기 합니다 했다 있다 없다 된다 한다').split(' '))
function wordsOf(title) {
  const out = new Set()
  for (const raw of (title ?? '').toLowerCase().split(/[^가-힣a-z0-9]+/)) {
    if (/^\d/.test(raw)) continue
    if (VERB_RE.test(raw)) continue
    const cut = /[가-힣]$/.test(raw) ? raw.replace(JOSA_RE, '') : raw
    const w = cut.length >= 2 ? cut : raw
    if (w.length >= 2 && !COMMON.has(w) && !COMMON.has(raw)) out.add(w)
  }
  return out
}

const kst = (iso) => new Date(Date.parse(iso) + 9 * 3600e3)
const median = (list) => (list.length ? [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] : null)

// 한 해에서 어느 때 몰리는지. 이어지는 두 달에 절반 넘게 모이면 그때가 제철이다.
function peakOf(months) {
  const total = months.reduce((a, b) => a + b, 0)
  let best = { sum: -1 }
  for (let i = 0; i < 12; i++) {
    const sum = months[i] + months[(i + 1) % 12]
    if (sum > best.sum) best = { sum, at: i }
  }
  if (total < 6 || best.sum / total < 0.5) return null // 몇 개 안 되면 우연히도 몰린다
  return [best.at, (best.at + 1) % 12].filter((m) => months[m] / total >= 0.15).map((m) => m + 1)
}

// videos: 터진 영상들, names: 주제 이름과 분야. 제목에 그 말이 있는 영상만 센다 —
// 검색어로 딸려 온 엉뚱한 영상이 주제를 부풀리지 않게 한다.
const monthOf = (v) => kst(v.published_at).getUTCMonth() + 1
// 여러 채널 제목에 함께 나오는 말. 한 채널이 되풀이한 말은 공통점이 아니다.
function sharedWords(list, m, n) {
  const said = new Map()
  for (const v of list) {
    for (const w of wordsOf(v.title)) {
      if (m?.re.test(w)) continue
      if (!said.has(w)) said.set(w, new Set())
      said.get(w).add(v.channel_id)
    }
  }
  return [...said].filter(([, c]) => c.size >= 2).sort((a, b) => b[1].size - a[1].size).slice(0, n).map(([w]) => w)
}

function steadyTopics(videos, names, now = Date.now()) {
  const list = videos.filter((v) => v.published_at)
  const base = Object.fromEntries(HOOKS.map(([n]) => [n, 0]))
  const hooks = new Map(list.map((v) => [v, hooksOf(v.title)]))
  for (const h of hooks.values()) for (const n of h) base[n] += 1 / list.length

  const out = []
  for (const { name, sector } of names) {
    const m = topicMatcher(name)
    const hits = list.filter((v) => (m ? m.re.test(v.title) : v.keyword === name))
    const channels = new Set(hits.map((v) => v.channel_id))
    if (hits.length < STEADY.MIN_VIDEOS || channels.size < STEADY.MIN_CHANNELS) continue

    const months = Array(12).fill(0)
    const years = new Set()
    const spread = new Set()
    let recent = 0
    const yearsAt = Array.from({ length: 12 }, () => new Set())
    const hook = {}
    for (const v of hits) {
      const d = kst(v.published_at)
      months[d.getUTCMonth()] += 1
      years.add(d.getUTCFullYear())
      yearsAt[d.getUTCMonth()].add(d.getUTCFullYear())
      spread.add(d.toISOString().slice(0, 7))
      if (now - Date.parse(v.published_at) < STEADY.RECENT_DAYS * 864e5) recent += 1
      for (const n of hooks.get(v)) hook[n] = (hook[n] ?? 0) + 1
    }
    // 최근에만 몰린 것을 제철로 잘못 읽지 않도록 요즘인지부터 본다.
    // 한 해만 몰린 것은 그해 사건일 수 있다. 두 해 이상 같은 때 터져야 제철로 본다.
    const at = peakOf(months)
    const peak = at && new Set(at.flatMap((m) => [...yearsAt[m - 1]])).size >= 2 ? at : null
    const kind = recent / hits.length >= 0.6 ? 'now' : peak ? 'season' : spread.size >= 5 ? 'always' : 'watch'
    hits.sort((a, b) => burstScore(b) - burstScore(a))
    out.push({
      name, sector, kind, peak: kind === 'season' ? peak : null, months,
      years: [...years].sort(), videos: hits.length, channels: channels.size,
      small: new Set(hits.filter((v) => v.reach >= 1 && v.views / v.reach < 50000).map((v) => v.channel_id)).size,
      median_views: median(hits.map((v) => v.views)),
      median_sec: median(hits.map((v) => v.duration_sec).filter(Boolean)),
      words: sharedWords(hits, m, 6),
      // 수능이 10월에도 뜨는 것은 부정행위·개편 같은 일이 있어서다. 제철 밖에서 터진 까닭을 말로 짚어 준다.
      off_words: kind === 'season' ? sharedWords(hits.filter((v) => !peak.includes(monthOf(v))), m, 4) : [],
      // 어디에나 있는 특징은 공통점이 아니다. 전체 평균보다 뚜렷이 많은 것만 적는다.
      hooks: Object.entries(hook).map(([n, c]) => [n, c / hits.length])
        .filter(([n, r]) => r >= 0.3 && r >= base[n] * 1.2).sort((a, b) => b[1] - a[1]).slice(0, 3)
        .map(([n, r]) => [n, Math.round(r * 100)]),
      ids: hits.map((v) => v.video_id)
    })
  }
  // 여러 채널에서, 여러 달에 걸쳐 통한 주제가 먼저다.
  const weight = (t) => t.channels * Math.sqrt(t.months.filter(Boolean).length) * Math.sqrt(t.years.length)
  out.sort((a, b) => weight(b) - weight(a))

  // '일본 물가' 와 '국가별 물가' 처럼 사실상 같은 영상들이면 앞선 것만 남긴다.
  const kept = []
  for (const t of out) {
    const mine = new Set(t.ids)
    if (!kept.some((k) => k.ids.filter((id) => mine.has(id)).length >= mine.size * 0.8)) kept.push(t)
  }
  return kept
}

module.exports = { BURST, isBurst, burstScore, isUsable, sceneScore, footageScore, spreadChannels, hooksOf, steadyTopics, topicMatcher, wordsOf }
