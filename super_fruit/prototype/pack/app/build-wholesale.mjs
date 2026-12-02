#!/usr/bin/env node
/**
 * 도매 정산 날짜 파일 → 전국 주별 합 → 화면용 app\data-wholesale.js (키워드랩 트렌드 탭 "검색 철 vs 도매 철")
 *
 * 실행
 *   node build-wholesale.mjs             늘 새로 만든다
 *   node build-wholesale.mjs --if-new    새로 받은 날 · 새 검색 추세(data-trend.js) · 이 스크립트가 바뀐 게 없으면 바로 끝 (매일 수집 bat)
 *   --budget 300   화면 파일이 이 KB 를 넘으면 경고
 *
 * 느려지지 않게 (자료가 해마다 쌓여도)
 *   1) 시장 × 해 묶음을 naver-out\wholesale\cache\<시장>-<연도>.json 에 둔다.
 *      그 해 날짜 파일 수 · 가장 늦은 수정 시각이 같으면 다시 읽지 않는다 → 매주 바뀌는 것은 올해(연초면 작년 끝)뿐.
 *   2) 화면 파일은 키워드 수 × 52주 곡선이라 자료가 10년이 돼도 크기가 거의 그대로다 (300KB 넘으면 경고).
 *   3) 화면은 이 파일을 트렌드 탭을 처음 열 때만 불러온다 (keyword-lab.js wsLoad).
 *
 * 전국 합에 넣는 시장
 *   2023-11-27 부터 하루도 빠짐없이 받은 시장만 (3년치를 채우는 중인 시장은 다 찰 때까지 뺌).
 *   그 시장들이 모두 가진 마지막 날까지만 → 그 안의 "다 찬 주"(월~일)까지 곡선 · 최근 4주에 쓴다.
 *
 * 셈 규칙 (가락 시안 때와 같음)
 *   - 물량(unit_tot_qty)은 kg. kg 이 아닌 단위 줄은 뺀다(지금까지 0줄). 물량 · 총액 0 이하(정정 거래) 뺀다.
 *   - kg값 = 금액 합 ÷ 물량 합 (상자값 평균이 아님).
 *   - 곡선: 해마다 그해 최고로 나눔 → 해의 주(0~51) 평균 → 앞뒤 1주 이동평균 → 최고 100. 26주 미만만 있는 해는 뺀다.
 *
 * 출력
 *   app\data-wholesale.js                    window.WHOLESALE = {meta, e:[{kw,w,k,rule,y,c,p,m,n}]}
 *       c = 해의 주 52칸 곡선(0~100)을 두 자리 16진수로 붙인 글자(104자) — 화면에서 풂
 *       p = 주요 산지 [[이름, %]]   m = 많이 들어온 시장 [[이름, %]] (최근 52주)   n = 최근 4주 · 작년 같은 4주 물량 · kg값
 *   naver-out\wholesale\weekly-all.json      전국 합 주별 품목 · 품종 (분석용)
 *   naver-out\wholesale\data-wholesale_빠진것.txt   짝을 못 지은 · 적어서 뺀 키워드와 까닭
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const APPDIR = path.dirname(SELF);
const ROOT = path.basename(APPDIR).toLowerCase() === "app" ? path.dirname(APPDIR) : APPDIR;
const W = path.join(ROOT, "naver-out", "wholesale");
const CACHE = path.join(W, "cache");
const args = process.argv.slice(2);
const opt = (f, d) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : d; };
const IFNEW = args.includes("--if-new");
const OUTJS = path.join(APPDIR, "data-wholesale.js");
const TREND = path.join(APPDIR, "data-trend.js");
const BUDGET = +opt("--budget", "300");
const START = "2023-11-27";                                 // 키워드랩 3년 추세 첫 주(월요일)
const DAY = 864e5, t0 = Date.parse(START + "T00:00:00Z");
const dayIdx = ymd => Math.round((Date.parse(ymd + "T00:00:00Z") - t0) / DAY);
const weekOf = ymd => Math.floor(dayIdx(ymd) / 7);
const addDays = (ymd, n) => new Date(Date.parse(ymd + "T00:00:00Z") + n * DAY).toISOString().slice(0, 10);
const T0 = Date.now();
const mtime = f => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };

if (!fs.existsSync(path.join(W, "names.json"))) { console.error("names.json 이 없다. fetch-wholesale.mjs 를 먼저."); process.exit(1); }
const names = JSON.parse(fs.readFileSync(path.join(W, "names.json"), "utf8"));
for (const k of ["mrkt", "lclsf", "mclsf", "sclsf", "unit", "plor"]) names[k] ||= {};
let mlist = []; try { mlist = JSON.parse(fs.readFileSync(path.join(W, "markets.json"), "utf8")); } catch {}
const mName = c => names.mrkt[c] || (mlist.find(m => m.whsl_mrkt_cd === c) || {}).whsl_mrkt_nm || c;
const KG_UNITS = new Set(Object.entries(names.unit).filter(([, n]) => /^kg$/i.test(n)).map(([c]) => c));
let state = {}; try { state = JSON.parse(fs.readFileSync(path.join(W, "state.json"), "utf8")); } catch {}

/* ── 1) 시장마다 받은 날짜 목록 → 2023-11-27 부터 빠짐없이 이어진 마지막 날 ── */
const markets = fs.readdirSync(W).filter(d => /^\d{6}$/.test(d) && fs.statSync(path.join(W, d)).isDirectory());
const info = {};
for (const m of markets) {
  const years = {}, dates = new Set();
  for (const y of fs.readdirSync(path.join(W, m)).filter(y => /^\d{4}$/.test(y))) {
    const fl = fs.readdirSync(path.join(W, m, y)).filter(f => f.endsWith(".json.gz")).sort();
    years[y] = fl; for (const f of fl) dates.add(f.slice(0, 10));
  }
  let d = START, last = null;
  while (dates.has(d)) { last = d; d = addDays(d, 1); }
  info[m] = { years, last, n: dates.size };
}
const lasts = Object.values(info).map(v => v.last).filter(Boolean).sort();
if (!lasts.length) { console.error("2023-11-27 부터 이어 받은 시장이 없다."); process.exit(1); }
const maxLast = lasts[lasts.length - 1];
/* 다 찬 시장은 7일에 한 번 갱신, 최근 4일은 빈 날을 확정 못 함 → 가장 앞선 시장보다 21일 넘게 뒤처지면 아직 채우는 중으로 본다 */
const IN = markets.filter(m => info[m].last && info[m].last >= addDays(maxLast, -21));
const E = IN.map(m => info[m].last).sort()[0];
const L = Math.floor((dayIdx(E) - 6) / 7);                  // 월~일 다 찬 마지막 주
const NW = L + 1;
const weeks = Array.from({ length: NW }, (_, i) => new Date(t0 + i * 7 * DAY).toISOString().slice(0, 10));
const wait = markets.filter(m => !IN.includes(m));

/* ── 2) 시장 × 해 묶음 (바뀐 해만 다시 읽음) ── */
fs.mkdirSync(CACHE, { recursive: true });
let rebuilt = 0, reused = 0;
function yearCache(m, y) {
  const fl = info[m].years[y];
  const dir = path.join(W, m, y);
  let mt = 0; for (const f of fl) mt = Math.max(mt, fs.statSync(path.join(dir, f)).mtimeMs);
  const cf = path.join(CACHE, `${m}-${y}.json`);
  try { const c = JSON.parse(fs.readFileSync(cf, "utf8")); if (c.v === 2 && c.n === fl.length && c.mt === mt) { reused++; return c; } } catch {}
  const items = {}; let rows = 0, used = 0, dropped = 0, nonKg = 0;
  for (const f of fl) {
    const j = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(dir, f))));
    if (j.d < START || !j.rows.length) continue;
    const w = weekOf(j.d);
    const C = Object.fromEntries(j.cols.map((c, i) => [c, i]));
    for (const r of j.rows) {
      rows++;
      const kg = r[C.unit_tot_qty], won = r[C.totprc];
      if (!(kg > 0) || !(won > 0)) { dropped++; continue; }
      if (KG_UNITS.size && !KG_UNITS.has(r[C.unit_cd])) { nonKg++; continue; }
      used++;
      const S = r[C.gds_lclsf_cd] + r[C.gds_mclsf_cd] + r[C.gds_sclsf_cd];
      const o = items[S] ||= { kg: {}, won: {}, p: {} };
      o.kg[w] = (o.kg[w] || 0) + kg; o.won[w] = (o.won[w] || 0) + won;
      const p = r[C.plor_cd]; if (p) o.p[p] = (o.p[p] || 0) + kg;
    }
  }
  for (const o of Object.values(items)) {
    for (const k in o.kg) { o.kg[k] = Math.round(o.kg[k] * 10) / 10; o.won[k] = Math.round(o.won[k]); }
    for (const k in o.p) o.p[k] = Math.round(o.p[k]);
  }
  const c = { v: 2, m, y, n: fl.length, mt, rows, used, dropped, nonKg, items };
  fs.writeFileSync(cf, JSON.stringify(c));
  rebuilt++;
  return c;
}

/* ── 3) 전국 합 (IN 시장) · 시장 몫(최근 52주) ── */
const nat = {};                                             // 품종코드 → {kg[], won[], p{}, mk{}}
const slot = S => nat[S] ||= { kg: new Array(NW).fill(0), won: new Array(NW).fill(0), p: {}, mk: {} };
const W52 = Math.max(0, L - 51);
let rowsAll = 0, droppedAll = 0;
for (const m of IN) for (const y of Object.keys(info[m].years).sort()) {
  if (+y < 2023) continue;
  const c = yearCache(m, y); rowsAll += c.rows; droppedAll += c.dropped;
  for (const [S, o] of Object.entries(c.items)) {
    const t = slot(S);
    for (const k in o.kg) { const w = +k; if (w > L) continue; t.kg[w] += o.kg[k]; t.won[w] += o.won[k]; if (w >= W52) t.mk[m] = (t.mk[m] || 0) + o.kg[k]; }
    for (const k in o.p) t.p[k] = (t.p[k] || 0) + o.p[k];
  }
}
const anyNew = rebuilt > 0;
const outOld = mtime(OUTJS);
if (IFNEW && !anyNew && !state.dirty && outOld && mtime(TREND) <= outOld && mtime(SELF) <= outOld) {
  console.log(`도매 화면 파일 그대로 — 새로 받은 날 없음 (시장 ${IN.length}곳 · ${E} 까지 · ${((Date.now() - T0) / 1000).toFixed(1)}초)`);
  process.exit(0);
}

/* ── 4) 품목(중분류) · 품종(소분류) 묶음 ── */
const lName = S => names.lclsf[S.slice(0, 2)] || S.slice(0, 2);
const midN = M => names.mclsf[M] || M;
const itemN = S => names.sclsf[S] || S;
const MID = {};                                             // 중분류코드 → 품종코드[]
for (const S of Object.keys(nat)) (MID[S.slice(0, 4)] ||= []).push(S);

/* 분석용 전국 주별 (weekly-all.json) */
{
  const pack = codes => { const kg = new Array(NW).fill(0), won = new Array(NW).fill(0); for (const S of codes) nat[S].kg.forEach((x, i) => { kg[i] += x; won[i] += nat[S].won[i]; }); return { kg: kg.map(Math.round), won: won.map(Math.round) }; };
  const mid = {}, item = {};
  for (const [M, list] of Object.entries(MID)) mid[M] = { n: midN(M), l: lName(M), ...pack(list) };
  for (const S of Object.keys(nat)) item[S] = { n: itemN(S), m: midN(S.slice(0, 4)), l: lName(S), ...pack([S]) };
  fs.writeFileSync(path.join(W, "weekly-all.json"), JSON.stringify({ markets: IN, built: new Date().toISOString(), from: START, to: E, weeks, mid, item }));
}

/* ── 5) 키워드 ↔ 도매 이름 짝 (시안 make-wholesale-data 와 같은 규칙) ── */
const ctx = { window: {} }; vm.createContext(ctx);
vm.runInContext(fs.readFileSync(TREND, "utf8"), ctx);
const KW = new Set(Object.keys(ctx.window.TRENDDATA || {}));
if (!KW.size) { console.error("data-trend.js 에서 키워드를 못 읽었다."); process.exit(1); }

const wD = weeks.map(p => new Date(p + "T00:00:00Z"));
const woy = d => Math.min(51, Math.floor((d - Date.UTC(d.getUTCFullYear(), 0, 1)) / 864e5 / 7));
function curve(kg) {
  const yMax = {}, yCnt = {};
  for (let i = 0; i <= L; i++) { const y = wD[i].getUTCFullYear(); yMax[y] = Math.max(yMax[y] || 0, kg[i]); yCnt[y] = (yCnt[y] || 0) + 1; }
  const s = new Array(52).fill(0), c = new Array(52).fill(0);
  for (let i = 0; i <= L; i++) { const y = wD[i].getUTCFullYear(); if (yCnt[y] < 26 || !(yMax[y] > 0)) continue; const w = woy(wD[i]); s[w] += kg[i] / yMax[y]; c[w]++; }
  const a = s.map((x, w) => c[w] ? x / c[w] : 0);
  const sm = a.map((_, w) => (a[(w + 51) % 52] + a[w] + a[(w + 1) % 52]) / 3);
  const mx = Math.max(...sm); return mx > 0 ? sm.map(x => Math.round(x / mx * 100)) : null;
}
const hex = c => c.map(v => v.toString(16).padStart(2, "0")).join("");
const PROV = [[/^경상북도|^경북/, "경북"], [/^경상남도|^경남/, "경남"], [/^전라북도|^전북특별자치도|^전북/, "전북"], [/^전라남도|^전남광주통합특별시|^전남광주통합|^전남/, "전남"],
  [/^충청북도|^충북/, "충북"], [/^충청남도|^충남/, "충남"], [/^강원특별자치도|^강원도|^강원/, "강원"], [/^제주특별자치도|^제주도|^제주/, "제주"], [/^경기도|^경기/, "경기"],
  [/^세종특별자치시|^세종/, "세종"], [/^부산광역시|^부산/, "부산"], [/^대구광역시|^대구/, "대구"], [/^인천광역시|^인천/, "인천"], [/^광주광역시|^광주/, "광주"], [/^대전광역시|^대전/, "대전"], [/^울산광역시|^울산/, "울산"]];
function cleanPlor(pmap) {
  const tot = Object.values(pmap).reduce((a, b) => a + b, 0); if (!tot) return [];
  const m = new Map();
  for (const [code, kg] of Object.entries(pmap)) {
    const t = String(names.plor[code] || code).trim();
    if (!t || /^서울/.test(t) || /^\d+$/.test(t)) continue;   // 서울 ○○구 = 출하 주소(유통인) · 숫자만 = 이름 없는 코드
    let p = t, rest = "";
    for (const [re, ab] of PROV) if (re.test(t)) { p = ab; rest = t.replace(re, "").replace(/^(특별자치도|특별자치시|특별시|광역시)\s*/, "").trim(); break; }
    const tok = rest.split(/\s+/).filter(Boolean);
    let city = (tok[0] === p ? tok[1] : tok[0]) || "";      // "부산광역시 부산 강서구" → 강서구
    city = city.replace(/사서함.*$/, "").replace(/우체국$/, "");
    const key = p === "전남" && city === "광주" ? "광주 " + (tok[1] || "") : city ? p + " " + city : p;
    m.set(key, (m.get(key) || 0) + kg / tot);
  }
  return [...m.entries()].sort((a, b) => b[1] - a[1]).filter(x => x[1] >= 0.03).slice(0, 3).map(([k, s]) => [k.trim(), Math.round(s * 100)]);
}
const shortM = nm => String(nm).replace(/농수산물|도매시장|공판장|공영|\s/g, "");
function marketShare(mk) {
  const tot = Object.values(mk).reduce((a, b) => a + b, 0); if (!tot) return [];
  return Object.entries(mk).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([c, k]) => [shortM(mName(c)), Math.round(k / tot * 100)]).filter(x => x[1] >= 1);
}
function stats(kg, won) {
  const sum = (a, e) => { let s = 0; for (let k = e - 3; k <= e; k++) s += a[k] || 0; return s; };
  const r = sum(kg, L), ly = sum(kg, L - 52), rw = sum(won, L), lyw = sum(won, L - 52);
  return { r: Math.round(r), ly: Math.round(ly), rp: r > 0 ? Math.round(rw / r) : null, lyp: ly > 0 ? Math.round(lyw / ly) : null };
}
function sumOf(codes) {
  const kg = new Array(NW).fill(0), won = new Array(NW).fill(0), p = {}, mk = {};
  for (const S of codes) {
    const t = nat[S]; for (let i = 0; i < NW; i++) { kg[i] += t.kg[i]; won[i] += t.won[i]; }
    for (const k in t.p) p[k] = (p[k] || 0) + t.p[k];
    for (const k in t.mk) mk[k] = (mk[k] || 0) + t.mk[k];
  }
  return { kg, won, p, mk, tot: kg.reduce((a, b) => a + b, 0) };
}
const ALIAS = {
  "부사": ["사과", /후지|부사/], "부사사과": ["사과", /후지|부사/],
  "샤인머스캣": ["포도", /샤인마스캇/], "샤인머스켓": ["포도", /샤인마스캇/],
  "대봉감": ["떫은감", /^대봉시$/], "대봉": ["떫은감", /^대봉시$/], "대봉시": ["떫은감", /^대봉시$/],
  "캠벨포도": ["포도", /^캠벨얼리$/], "캠벨": ["포도", /^캠벨얼리$/], "캠벨얼리": ["포도", /^캠벨얼리$/],
  "키위": ["참다래(키위)", null], "참다래": ["참다래(키위)", null], "골드키위": ["참다래(키위)", /^골드키위$/],
  "귤": ["감귤", null], "하우스귤": ["감귤", /^하우스감귤$/], "하우스감귤": ["감귤", /^하우스감귤$/],
  "홍시": ["떫은감", null], "곶감": ["곶감", null],
};
const midByName = {}; for (const M of Object.keys(MID)) (midByName[midN(M)] ||= []).push(M);
const out = [], seen = new Set(), why = {};
function add(kw, codes, label, kind, rule) {
  if (seen.has(kw) || !KW.has(kw) || !codes.length) return;
  const s = sumOf(codes);
  const yearT = s.tot / 1000 / ((L + 1) / 52);
  const weeksOn = s.kg.filter(x => x > 0).length;
  if (kind === "m" ? yearT < 50 : (yearT < 20 || weeksOn < 8)) { why[kw] = `${label} 전국 연 ${yearT.toFixed(1)}톤 — 적어서 뺌`; return; }
  const c = curve(s.kg); if (!c) return;
  seen.add(kw);
  out.push({ kw, w: label, k: kind, rule, y: Math.round(yearT), c: hex(c), p: cleanPlor(s.p), m: marketShare(s.mk), n: stats(s.kg, s.won) });
}
const itemsOfMid = M => MID[M] || [];
for (const [kw, [mid, re]] of Object.entries(ALIAS)) {
  const Ms = midByName[mid]; if (!Ms) continue;
  if (!re) { add(kw, Ms.flatMap(itemsOfMid), mid + " (전 품종)", "m", "맞춤표"); continue; }
  const codes = Ms.flatMap(itemsOfMid).filter(S => re.test(itemN(S)));
  const nm = [...new Set(codes.map(itemN))];
  add(kw, codes, mid + ">" + (nm.length > 2 ? nm.slice(0, 2).join("·") + " 등" : nm.join("·")), "s", "맞춤표");
}
for (const [name, Ms] of Object.entries(midByName)) add(name, Ms.flatMap(itemsOfMid), name + " (전 품종)", "m", "품목");
const BAD = /\(일반\)|기타|\(수입\)/;
const byVar = {}; for (const S of Object.keys(nat)) if (!BAD.test(itemN(S))) (byVar[itemN(S)] ||= []).push(S);
for (const [name, codes] of Object.entries(byVar)) {
  const mids = new Set(codes.map(S => midN(S.slice(0, 4))));
  if (mids.size === 1) add(name, codes, [...mids][0] + ">" + name, "s", "품종");
  else if (KW.has(name)) why[name] = `${[...mids].join(" · ")} 여러 품목에 같은 이름 — 품종만으로는 못 고름`;
}
for (const S of Object.keys(nat)) {
  const v = itemN(S); if (BAD.test(v)) continue;
  const mFull = midN(S.slice(0, 4)), m = mFull.replace(/\(.*\)$/, "");
  for (const kw of [v + m, m + v]) add(kw, [S], mFull + ">" + v, "s", "품종+품목");
}
out.sort((a, b) => b.y - a.y);

const meta = {
  scope: "전국", markets: IN.length, total: mlist.length || markets.length, names: IN.map(c => shortM(mName(c))),
  from: START, to: E, lastWeek: weeks[L], weeks: NW, built: new Date().toISOString().slice(0, 10),
  source: "aT 전국 공영도매시장 정산정보 (공공데이터포털)",
};
const js = "/* 전국 공영도매시장 정산 — 키워드별 해의 주 반입 곡선(c: 16진수 52칸) · 최근 4주 · 산지 · 시장 (build-wholesale.mjs 가 만든다) */\nwindow.WHOLESALE=" + JSON.stringify({ meta, e: out }) + ";\n";
fs.writeFileSync(OUTJS + ".tmp", js); fs.renameSync(OUTJS + ".tmp", OUTJS);
fs.writeFileSync(path.join(W, "data-wholesale_빠진것.txt"), Object.entries(why).map(([k, v]) => k + "\t" + v).join("\n"));
if (state.dirty) { state.dirty = false; fs.writeFileSync(path.join(W, "state.json"), JSON.stringify(state, null, 1)); }

const kb = Buffer.byteLength(js, "utf8") / 1024;          // 한글은 3바이트 — 글자 수가 아닌 내려받는 크기
console.log(`전국 ${IN.length}곳(33곳 중) · ${START}~${E} · 다 찬 주 ${NW}주(마지막 ${weeks[L]}) · 줄 ${rowsAll.toLocaleString()} (정정 뺌 ${droppedAll.toLocaleString()})`);
console.log(`시장×해 묶음 새로 ${rebuilt} · 그대로 ${reused} · 품종 ${Object.keys(nat).length} · 짝 ${out.length}개 → data-wholesale.js ${kb.toFixed(0)}KB · ${((Date.now() - T0) / 1000).toFixed(1)}초`);
if (wait.length) console.log(`아직 3년치 채우는 중(전국 합에서 뺌) ${wait.length}곳: ` + wait.map(m => `${shortM(mName(m))}(${info[m].last || "시작 전"})`).join(" · "));
if (kb > BUDGET) console.log(`[!] 화면 파일이 ${BUDGET}KB 를 넘었다 (${kb.toFixed(0)}KB). 줄 수 · 기준(연 톤)을 다시 볼 것.`);
