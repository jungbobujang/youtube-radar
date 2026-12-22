// VQN 영상에 나라·내용·촬영 꼬리표를 붙인다. API 를 더 부르지 않고 이미 받은 글자만 본다.
// 결과는 yt_vqn_videos.cc_flags 에 'n:일본' 처럼 머리글자를 붙여 함께 둔다 — 표를 바꾸는 SQL 이 필요 없다.
//   n: 나라   c: 내용   s: 촬영   t: 규칙 판 번호
// 규칙을 고치면 TAG_VERSION 을 올린다. 예전 판으로 붙은 영상은 서버가 다시 붙인다.
const TAG_VERSION = 't:1'

// 한글 지명은 다른 낱말 속에 숨는 일이 많다(파리바게뜨·호주머니·인도네시아). 그런 것은 앞뒤를 막아 둔다.
const COUNTRIES = [
  ['한국', /한국|국내|서울|부산|인천|제주|대전|광주|수원|대구(?!탕)|울산|강릉|경주|전주|여수|명동|홍대|강남|성수동|이태원|동대문|남대문|광장시장|\b(south )?korean?\b|\bseoul\b|\bbusan\b|\bincheon\b|\bjeju\b|\bmyeong-?dong\b|\bhongdae\b|\bgangnam\b|\binsa-?dong\b|\bitaewon\b|\bdongmyo\b|\bgwangjang\b|\bdongdaemun\b|\bnamdaemun\b|\bsuwon\b|\bdaegu\b|\bdaejeon\b|\bgyeongju\b|\bktx\b/i],
  ['일본', /일본|도쿄|오사카|교토|후쿠오카|삿포로|홋카이도|오키나와|나고야|시부야|신주쿠|도톤보리|\bjapan(ese)?\b|\btokyo\b|\bosaka\b|\bkyoto\b|\bfukuoka\b|\bsapporo\b|\bhokkaido\b|\bokinawa\b|\bnagoya\b|\bshibuya\b|\bshinjuku\b|\bakihabara\b|\bdotonbori\b|\bshinkansen\b|東京|大阪|京都|日本/i],
  ['미국', /미국|뉴욕|로스앤젤레스|라스베이거스|샌프란시스코|시카고|하와이|호놀룰루|워싱턴|실리콘밸리|트럼프|\busa\b|\bu\.s\.|\bunited states\b|\bamerican?\b(?! latina)|\bnew york\b|\bnyc\b|\btimes square\b|\bmanhattan\b|\blos angeles\b|\blas vegas\b|\bsan francisco\b|\bchicago\b|\bhawaii\b|\bflorida\b|\btexas\b|\bcalifornia\b|\bwashington\b/i],
  ['중국', /중국|베이징|상하이|선전시|광저우|충칭|\bchin(a|ese)\b(?! ?town)|\bbeijing\b|\bshanghai\b|\bshenzhen\b|\bguangzhou\b|\bchongqing\b|\bchengdu\b/i],
  ['대만', /대만|타이베이|타이완|가오슝|\btaiwan(ese)?\b|\btaipei\b|\bkaohsiung\b/i],
  ['홍콩', /홍콩|\bhong ?kong\b/i],
  ['베트남', /베트남|하노이|호[찌치]민|다낭|나트랑|\bvietnam(ese)?\b|\bhanoi\b|\bho chi minh\b|\bsaigon\b|\bda ?nang\b/i],
  ['태국', /태국|방콕|푸켓|치앙마이|\bthai(land)?\b|\bbangkok\b|\bphuket\b|\bchiang mai\b|\bpattaya\b/i],
  ['싱가포르', /싱가포르|\bsingapore\b/i],
  ['말레이시아', /말레이시아|쿠알라룸푸르|\bmalaysian?\b|\bkuala lumpur\b/i],
  ['인도네시아', /인도네시아|자카르타|(?<![가-힣])발리(?!볼)|\bindonesian?\b|\bjakarta\b|\bbali\b/i],
  ['필리핀', /필리핀|마닐라|세부(?= ?(여행|시티|물가))|\bphilippines?\b|\bfilipino\b|\bmanila\b|\bcebu\b/i],
  ['캄보디아', /캄보디아|시엠레아프|앙코르와트|\bcambodian?\b|\bsiem reap\b/i],
  ['인도', /(?<![가-힣])인도(?!네시아|적|주의|양|차이나|하|를 걷|에서 걷)|뉴델리|뭄바이|\bindian?\b(?! ocean)|\bdelhi\b|\bmumbai\b|\bbangalore\b/i],
  ['아랍에미리트', /두바이(?! ?(쫀득|초콜릿|쿠키))|아부다비|아랍에미리트|\bdubai\b(?! chocolate)|\babu dhabi\b|\buae\b/i],
  ['튀르키예', /튀르키예|터키|이스탄불|\bturkey\b|\bt[uü]rkiye\b|\bturkish\b|\bistanbul\b/i],
  ['영국', /영국|런던(?!베이글)|\buk\b|\bunited kingdom\b|\bengland\b|\bbritish\b|\blondon\b(?! bagel)|\bmanchester\b|\bedinburgh\b|\bscotland\b/i],
  ['프랑스', /프랑스|(?<![가-힣])파리(?!바게|크라|채|지옥|떼)|\bfrance\b|\bfrench\b(?! fries)|\bparis\b(?! baguette)/i],
  ['독일', /독일|베를린|뮌헨|\bgerman(y)?\b|\bberlin\b|\bmunich\b|\bhamburg\b|\bfrankfurt\b/i],
  ['이탈리아', /이탈리아|(?<![가-힣])로마(?!자|네)|베네치아|피렌체|밀라노|\bital(y|ian)\b|\brome\b|\bvenice\b|\bflorence\b|\bmilan\b/i],
  ['스페인', /스페인|바르셀로나|마드리드|\bspain\b|\bspanish\b|\bbarcelona\b|\bmadrid\b/i],
  ['포르투갈', /포르투갈|리스본|\bportug(al|uese)\b|\blisbon\b/i],
  ['네덜란드', /네덜란드|암스테르담|\bnetherlands\b|\bdutch\b|\bamsterdam\b|\brotterdam\b/i],
  ['벨기에', /벨기에|브뤼셀|\bbelgi(um|an)\b|\bbrussels\b/i],
  ['스위스', /스위스|인터라켄|취리히|\bswitzerland\b|\bswiss\b|\bzurich\b/i],
  ['오스트리아', /오스트리아|\baustrian?\b|\bvienna\b/i],
  ['체코', /체코|프라하|\bczech\b|\bprague\b/i],
  ['헝가리', /헝가리|부다페스트|\bhungar(y|ian)\b|\bbudapest\b/i],
  ['폴란드', /폴란드|바르샤바|\bpoland\b|\bpolish\b(?=.*\b(food|street|city)\b)|\bwarsaw\b/i],
  ['그리스', /(?<![가-힣])그리스(?!도|마스)|아테네|\bgreece\b|\bathens\b/i],
  ['핀란드', /핀란드|헬싱키|\bfinland\b|\bhelsinki\b/i],
  ['덴마크', /덴마크|코펜하겐|\bdenmark\b|\bcopenhagen\b/i],
  ['스웨덴', /스웨덴|스톡홀름|\bsweden\b|\bstockholm\b/i],
  ['노르웨이', /노르웨이|\bnorway\b|\boslo\b/i],
  ['아일랜드', /(?<![가-힣])아일랜드(?! ?식탁)|더블린|\bireland\b|\bdublin\b/i],
  ['리투아니아', /리투아니아|빌뉴스|\blithuania\b|\bvilnius\b/i],
  ['몰타', /(?<![가-힣])몰타|발레타|\bmalta\b|\bvalletta\b/i],
  ['러시아', /러시아|모스크바|푸틴|\brussian?\b|\bmoscow\b/i],
  ['우크라이나', /우크라이나|\bukrain(e|ian)\b/i],
  ['캐나다', /캐나다|밴쿠버|토론토|\bcanad(a|ian)\b|\bvancouver\b|\btoronto\b/i],
  ['멕시코', /멕시코|\bmexic(o|an)\b(?! grill)/i],
  ['브라질', /브라질|리우데자네이루|상파울루|\bbrazil(ian)?\b|\brio de janeiro\b/i],
  ['페루', /(?<![가-힣])페루|쿠스코|\bperu\b|\bcusco\b/i],
  ['아르헨티나', /아르헨티나|\bargentin(a|e)\b/i],
  ['호주', /(?<![가-힣])호주(?!머니)|시드니|멜버른|\baustralian?\b|\bsydney\b|\bmelbourne\b/i],
  ['뉴질랜드', /뉴질랜드|오클랜드|\bnew zealand\b|\bauckland\b/i],
  ['이집트', /이집트|(?<![가-힣])카이로|\begypt(ian)?\b|\bcairo\b/i],
  ['모로코', /모로코|마라케시|\bmorocc(o|an)\b|\bmarrakech\b/i]
]

const CONTENTS = [
  ['음식·카페', /음식|맛집|식당|외식|먹거리|요리|카페|커피|디저트|베이커리|제빵|빵집|(?<![가-힣])빵|치킨|피자|버거|김밥|떡볶이|분식|국밥|고깃집|족발|보쌈|라면|뷔페|급식|\bfoods?\b|\brestaurants?\b|\bcaf[eé]s?\b|\bcoffee\b|\bbaker(y|ies)\b|\bbread\b|\bcook(ing)?\b|\bchicken\b|\bpizza\b|\bburgers?\b|\bkimbap\b|\btteokbokki\b|\bdessert\b|\bstarbucks\b|\bmcdonald'?s\b|\bburger king\b/i],
  ['시장·상점가', /시장(?!님| ?점유| ?경제| ?규모)|상점가|골목|상권|상가|노점|야시장|\b(flea|night|street|traditional|fish|food) market\b|\bmarket (walk|tour|street|food)\b|\bshopping street\b|\balley\b|\bstorefronts?\b/i],
  ['매장·쇼핑', /매장|편의점|마트|백화점|쇼핑|면세|아울렛|다이소|코스트코|이케아|쿠팡|무인판매|\bstores?\b|\bshops?\b|\bshopping\b|\bmalls?\b|\bsupermarkets?\b|\bikea\b|\bcostco\b|\bwalmart\b|\bdaiso\b|\bduty.?free\b/i],
  ['거리·도시', /거리(?!두기)|도심|도시|야경|산책|번화가|\bstreets?\b(?! food)|\bcity\b|\bdowntown\b|\bwalk(ing)?\b|\bskyline\b|\bcrowds?\b|\btimes square\b/i],
  ['교통·항공', /교통|지하철|기차|철도|열차|고속철|버스|택시|도로|고속도로|공항|항공|비행기|자동차|전기차|운전|\bsubway\b|\bmetro\b|\btrains?\b|\brailway\b|\bshinkansen\b|\bktx\b|\bbus(es)?\b|\btraffic\b|\bhighway\b|\bairports?\b|\bairplanes?\b|\baircraft\b|\bflight\b|\blanding\b|\btake-?off\b|\bcars?\b|\bdriv(e|ing)\b(?! thru)|\bev charg|\belectric vehicle/i],
  ['공장·물류', /공장|제조|생산라인|제철|조선소|물류|택배|창고|항만|컨테이너|해운|발전소|태양광|\bfactor(y|ies)\b|\bmanufactur|\bproduction line\b|\bassembly\b|\bwarehouses?\b|\blogistics\b|\bparcel\b|\bcontainers?\b|\bcargo\b|\bshipyard\b|\bport of\b|\bsteel\b|\bsolar\b|\bpower plant\b|\bindustrial\b/i],
  ['집·건물', /아파트|부동산|집값|전세|월세|청약|분양|재개발|재건축|주택|빌라|공실|건설|\bapartments?\b|\bhous(e|es|ing)\b|\bconstruction\b|\breal estate\b|\bbuildings?\b/i],
  ['돈·물가', /물가|가격|연봉|월급|시급|세금|연금|보험|은행|대출|금리|환율|주식|투자|수익|매출|적자|파산|폐업|경제|부자|만\s?원|억\s?원|\bprices?\b|\bcosts?\b|\beconom(y|ic|ics)\b|\bmoney\b|\bbank(s|ing)?\b|\binflation\b|\bstock market\b/i],
  ['일·직장', /직장|직업|취업|알바|노동|근무|퇴사|자영업|사장님|창업|부업|일자리|\bjobs?\b|\bworkers?\b|\boffice\b|\bemploy/i],
  ['학교·교육', /학교|교육|수능|입시|대학|학원|학생|교사|교실|시험|공부|유학|\bschools?\b|\bclassrooms?\b|\buniversity\b|\bcampus\b|\bstudents?\b|\bstudy(ing)?\b|\bgraduation\b|\blibrary\b/i],
  ['건강·의료', /건강|병원|의사|의료|약국|간호|다이어트|수면|질병|영양|\bhospitals?\b|\bhealth\b|\bmedical\b|\bdoctors?\b|\bpharmacy\b/i],
  ['기술·AI', /반도체|인공지능|로봇|데이터센터|스마트폰|배터리|(?<![a-z])AI(?![a-z])|\brobot(s|ic|ics)?\b|\bsemiconductors?\b|\bdata cent(er|re)s?\b|\bclean ?room\b|\bservers?\b|\btechnology\b/i],
  ['여행·자연', /여행|관광|바다|해변|(?<![가-힣])산(?= )|국립공원|호텔|숙박|축제|\btravel\b|\btour(ist|ism)?\b|\bbeach(es)?\b|\bmountains?\b|\bnature\b|\bfestival\b|\bpalace\b|\btemple\b|\bhotels?\b/i],
  ['사람·생활', /가족|노인|고령|육아|저출산|1인\s?가구|결혼|이민|외국인|반려|인구|생활|일상|\bfamil(y|ies)\b|\bkids\b|\belderly\b|\bdaily life\b|\bwedding\b/i],
  ['해외 정치', /대통령|총리|정상회[의담]|국왕|선거|외교|백악관|\bpresident\b|\bprime minister\b|\bsummit\b|\belections?\b|\bparliament\b/i]
]

const SHOTS = [
  ['걷기', /산책|걷기|\bwalk(ing)?\b/i],
  ['드론·항공', /드론|항공 ?(촬영|샷|뷰)|\bdrones?\b|\baerial\b/i],
  ['야간', /야경|야간|(?<![가-힣])밤(?= |거리|에)|야시장|\bnight(s|time)?\b/i],
  ['비·눈', /비 오는|빗속|눈 오는|폭설|\brain(y|ing)?\b|\bsnow(y|ing|fall)?\b/i],
  ['타임랩스', /타임랩스|\btime-?lapse\b|\bhyper-?lapse\b/i],
  ['소재 영상', /자료 ?화면|\bb-?roll\b|\bstock (footage|video)\b|\bfree footage\b/i],
  ['4K', /\b4k\b|\b2160p\b|\b8k\b/i]
]

const match = (rules, text) => rules.filter(([, re]) => re.test(text)).map(([name]) => name)

// 제목이 가장 믿을 만하다. 제목에 없을 때만 채널 이름 → 찾은 검색어 → 설명 순으로 본다.
// 설명에는 해시태그로 여러 나라를 늘어놓는 일이 많아, 딱 한 나라만 나올 때만 믿는다.
function countriesOf(v) {
  for (const text of [v.title, v.channel_title, v.term]) {
    const hit = match(COUNTRIES, text ?? '')
    if (hit.length) return hit.slice(0, 3)
  }
  const hit = match(COUNTRIES, v.description ?? '')
  if (hit.length === 1) return hit
  return /[가-힣]/.test(v.title ?? '') ? ['한국'] : []
}

function contentsOf(v) {
  const hit = match(CONTENTS, v.title ?? '')
  return (hit.length ? hit : match(CONTENTS, v.term ?? '')).slice(0, 3)
}

function tagsOf(v) {
  const list = (prefix, names) => (names.length ? names : ['미확인']).map((n) => `${prefix}:${n}`)
  return [
    ...list('n', countriesOf(v)),
    ...list('c', contentsOf(v)),
    ...match(SHOTS, v.title ?? '').map((n) => `s:${n}`),
    TAG_VERSION
  ]
}

// 검색어 자체가 어느 나라 것인지. 나라를 고르고 [지금 찾기]를 누를 때 쓴다.
const termCountries = (term) => {
  const hit = match(COUNTRIES, term)
  return hit.length ? hit : /[가-힣]/.test(term) ? ['한국'] : []
}

const tagValues = (flags, prefix) => (flags ?? [])
  .filter((f) => f.startsWith(`${prefix}:`)).map((f) => f.slice(prefix.length + 1))

const TAG_NAMES = {
  country: ['n', [...COUNTRIES.map(([n]) => n), '미확인']],
  content: ['c', [...CONTENTS.map(([n]) => n), '미확인']],
  shot: ['s', SHOTS.map(([n]) => n)]
}

module.exports = { TAG_VERSION, TAG_NAMES, tagsOf, tagValues, termCountries }
