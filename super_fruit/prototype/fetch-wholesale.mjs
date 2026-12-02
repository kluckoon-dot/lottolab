#!/usr/bin/env node
/**
 * 공영도매시장 정산정보 수집기 — aT 「전국 공영도매시장 정산정보」 (공공데이터포털)
 *
 * 검색 추세만으로는 산지 수확 끝 · 저장 · 판매 마감, 연중 팔리는 품목(부사 · 사과)의 철을 못 가른다.
 * 도매시장에 실제로 들어온 물량(kg) · kg값 · 산지를 날마다 받아 둔다. (2026-12-02 가락, 12-03 전국 33곳)
 *
 * 실행
 *   node fetch-wholesale.mjs --auto                  매일 수집이 부르는 것. 아래 "auto" 참고
 *   node fetch-wholesale.mjs --market 110001 --from 2024-01-01 --to 2024-01-07
 *   node fetch-wholesale.mjs --market all            33곳 모두, 빠진 날만
 *   --max-calls 8000   이번에 부를 최대 횟수      --workers 4   한꺼번에 부르는 수
 *
 * auto (매일 수집 bat 에서)
 *   1) 3년치(2023-11-27~)가 덜 찬 시장은 큰 시장부터 빠진 날을 채운다 — 하루 한도 안에서, 다음 날 이어서.
 *   2) 다 찬 시장은 "매일" 이 아니라 7일에 한 번만 새 날짜를 받는다(최근 4일은 다시 받아 정산 고침을 반영).
 *   그래서 처음 며칠은 하루 8,000번쯤, 그 뒤로는 일주일에 한 번 400번쯤만 부른다.
 *
 * 키      key.txt 의  DATA_GO_KR=...  (공공데이터포털 일반 인증키). 화면 · 로그에 찍지 않는다.
 * 한도    개발계정 하루 10,000번. naver-out\wholesale\calls.json 에 한국 날짜별로 세고 9,000번에서 멈춘다.
 * 저장    naver-out\wholesale\<시장코드>\<연도>\<날짜>.json.gz
 *           서울가락(110001) = 받은 줄 그대로(코드 · 숫자만)  — 기준 시장, 등급 · 크기 · 법인까지 남김
 *           다른 시장 = 품종 × 단위 × 산지로 합친 줄(물량 · 금액 · 줄 수) — 디스크를 1/3~1/5 로
 *         naver-out\wholesale\names.json  코드 → 이름 (받으면서 모음)
 *         naver-out\wholesale\state.json  시장별 3년치 다 찼는지 · 마지막 갱신일 · 새로 받은 게 있는지(dirty)
 * 이어받기 이미 받은 날짜는 건너뛴다. 거래 없는 날(휴장)도 빈 파일로 남겨 다시 부르지 않는다
 *         (단, 최근 4일은 정산이 덜 끝났을 수 있어 빈 파일을 남기지 않고, 파일이 있어도 다시 받는다).
 * 끝 코드 0 = 정상(하루 한도에 닿아 멈춘 것도 정상) · 1 = 오류
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const APPDIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.basename(APPDIR).toLowerCase() === "app" ? path.dirname(APPDIR) : APPDIR;
const OUT = path.join(ROOT, "naver-out", "wholesale");

const args = process.argv.slice(2);
const opt = (f, d) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : d; };
const AUTO = args.includes("--auto");

/* ── 키 ── */
function loadKey() {
  const NAMES = new Set(["datagokr", "공공데이터", "공공데이터키", "servicekey"]);
  for (const here of [...new Set([ROOT, APPDIR])]) {
    let raw; try { raw = fs.readFileSync(path.join(here, "key.txt"), "utf8"); } catch { continue; }
    for (const line of raw.replace(/^﻿/, "").split(/\r?\n/)) {
      const t = line.trim(); if (!t || t.startsWith("#")) continue;
      const i = t.indexOf("="); if (i < 0) continue;
      const k = t.slice(0, i).trim().toLowerCase().replace(/[\s_-]/g, "");
      const v = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
      if (NAMES.has(k) && v && !/여기에|붙여넣|paste|<|>/.test(v)) return v;
    }
  }
  return null;
}
let KEY = loadKey();
if (!KEY) { console.error("key.txt 에 DATA_GO_KR= 줄이 없다. 공공데이터포털 인증키를 넣어라."); process.exit(AUTO ? 0 : 1); }
if (/%[0-9A-Fa-f]{2}/.test(KEY)) { try { KEY = decodeURIComponent(KEY); } catch {} }
const hide = s => String(s).split(KEY).join("***").split(encodeURIComponent(KEY)).join("***");

/* ── 날짜 ── */
const kstToday = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const addDays = (ymd, n) => { const d = new Date(ymd + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const daysBetween = (a, b) => Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 864e5);
const START = "2023-11-27";                              // 키워드랩 3년 주간 추세 첫 주와 맞춤
const FROM = opt("--from", START);
const TO = opt("--to", addDays(kstToday(), -1));
const MAX_CALLS = +opt("--max-calls", "9000");
const WORKERS = Math.max(1, Math.min(6, +opt("--workers", "4")));
const DAY_LIMIT = 9000;                                  // 하루 10,000번 중 여유 1,000번
const RECENT = addDays(kstToday(), -4);                  // 이 날짜 뒤로는 빈 날을 확정하지 않는다
const EVERY = 7;                                         // 다 찬 시장은 7일에 한 번
if (!/^\d{4}-\d{2}-\d{2}$/.test(FROM) || !/^\d{4}-\d{2}-\d{2}$/.test(TO) || FROM > TO) { console.error("--from / --to 는 YYYY-MM-DD, from ≤ to"); process.exit(1); }

/* ── 시장 목록 (표준코드 API 에서 받아 둔 것) · 큰 시장부터 ── */
const BIG = ["110001", "110008", "311201", "220001", "210001", "210009", "230003", "240001", "250001", "230001", "310401", "310101", "240004", "250003", "310901",
  "330101", "350101", "380101", "340101", "380201", "370101", "380401", "370401", "371501", "350301", "360301", "320201", "320101", "320301", "330201", "350402", "380303", "210005"];
let MARKETS = [];
try { MARKETS = JSON.parse(fs.readFileSync(path.join(OUT, "markets.json"), "utf8")).map(m => [m.whsl_mrkt_cd, m.whsl_mrkt_nm]); } catch {}
if (!MARKETS.length) MARKETS = BIG.map(c => [c, c]);
MARKETS.sort((a, b) => (BIG.indexOf(a[0]) + 1 || 99) - (BIG.indexOf(b[0]) + 1 || 99));
const mName = Object.fromEntries(MARKETS);
const RAW_MARKET = "110001";                             // 받은 줄 그대로 남기는 기준 시장

/* ── 호출 횟수 (한국 날짜별) · 상태 ── */
fs.mkdirSync(OUT, { recursive: true });
const CALLS_FILE = path.join(OUT, "calls.json"), STATE_FILE = path.join(OUT, "state.json");
let calls = {}; try { calls = JSON.parse(fs.readFileSync(CALLS_FILE, "utf8")); } catch {}
const usedToday = () => calls[kstToday()] || 0;
const countCall = () => { const d = kstToday(); calls[d] = (calls[d] || 0) + 1; fs.writeFileSync(CALLS_FILE, JSON.stringify(calls)); };
let state = { markets: {}, dirty: false }; try { state = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); } catch {}
state.markets ||= {};
const saveState = () => fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 1));

/* ── 이름 사전 ── */
const NAMES_FILE = path.join(OUT, "names.json");
let names = {}; try { names = JSON.parse(fs.readFileSync(NAMES_FILE, "utf8")); } catch {}
for (const k of ["mrkt", "corp", "lclsf", "mclsf", "sclsf", "unit", "pkg", "sz", "grd", "plor"]) names[k] ||= {};
let namesDirty = false;
const note = (k, cd, nm) => { if (cd == null || cd === "" || nm == null || nm === "") return; if (names[k][cd] !== nm) { names[k][cd] = nm; namesDirty = true; } };

/* 저장 칸 — 이름은 names.json 으로 빼고 코드와 숫자만 */
const COLS = ["corp_cd", "gds_lclsf_cd", "gds_mclsf_cd", "gds_sclsf_cd", "trd_se", "unit_qty", "unit_cd", "pkg_cd", "sz_cd", "grd_cd", "plor_cd", "unit_tot_qty", "totprc", "lwprc", "hgprc", "avgprc"];
const NUM = new Set(["unit_qty", "unit_tot_qty", "totprc", "lwprc", "hgprc", "avgprc"]);
const SLIM = ["gds_lclsf_cd", "gds_mclsf_cd", "gds_sclsf_cd", "unit_cd", "plor_cd", "unit_tot_qty", "totprc", "n"];

const sleep = ms => new Promise(r => setTimeout(r, ms));
class Stop extends Error {}
let runCalls = 0;

async function callOnce(market, date, page, rows) {
  if (usedToday() >= DAY_LIMIT) throw new Stop(`오늘(${kstToday()}) ${usedToday()}번 불렀다 — 하루 한도 여유선 ${DAY_LIMIT}번. 다음에 이어서.`);
  if (runCalls >= MAX_CALLS) throw new Stop(`이번 최대 호출 ${MAX_CALLS}번에 닿았다.`);
  const q = new URLSearchParams({ serviceKey: KEY, returnType: "JSON", pageNo: String(page), numOfRows: String(rows) });
  q.set("cond[trd_clcln_ymd::EQ]", date);
  q.set("cond[whsl_mrkt_cd::EQ]", market);
  const url = "https://apis.data.go.kr/B552845/katSale/trades?" + q.toString();
  for (let attempt = 1; ; attempt++) {
    let text, status;
    try {
      countCall(); runCalls++;
      const res = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(60000) });
      status = res.status; text = await res.text();
    } catch (e) {
      if (attempt >= 4) throw new Error(`${market} ${date} 연결 실패 ${attempt}번: ${hide(e.message)}`);
      await sleep(3000 * attempt); continue;
    }
    if (/^\s*</.test(text)) {
      const auth = (text.match(/<returnAuthMsg>([\s\S]*?)<\/returnAuthMsg>/) || [])[1] || "";
      if (/LIMITED_NUMBER|NOT_REGISTERED|DEADLINE|UNREGISTERED|SERVICE_ACCESS_DENIED/.test(auth)) throw new Stop(`포털이 막음: ${auth}`);
      if (attempt >= 4) throw new Error(`${market} ${date} XML 응답(HTTP ${status}): ${hide(text.slice(0, 200))}`);
      await sleep(3000 * attempt); continue;
    }
    if (status >= 500 || status === 429) { if (attempt >= 4) throw new Error(`${market} ${date} HTTP ${status}`); await sleep(5000 * attempt); continue; }
    let j; try { j = JSON.parse(text); } catch { if (attempt >= 4) throw new Error(`${market} ${date} JSON 아님: ${hide(text.slice(0, 200))}`); await sleep(3000 * attempt); continue; }
    /* 포털 게이트웨이 오류는 JSON 으로도 온다 — {"OpenAPI_ServiceResponse":{"cmmMsgHeader":{"errMsg":"HTTP_ERROR",...}}}
       이것을 "거래 없는 날" 로 저장하면 안 된다 (2026-12-03 새벽 전 시장이 이렇게 답함) */
    const gw = j.OpenAPI_ServiceResponse?.cmmMsgHeader;
    if (gw) {
      const msg = `${gw.errMsg || ""} ${gw.returnAuthMsg || ""} (${gw.returnReasonCode || "?"})`.trim();
      if (/LIMITED_NUMBER|NOT_REGISTERED|DEADLINE|UNREGISTERED|SERVICE_ACCESS_DENIED|SERVICE_KEY/.test(msg)) throw new Stop(`포털이 막음: ${msg}`);
      if (attempt >= 4) throw new Stop(`포털 응답 오류 ${msg} — 서비스가 잠시 멈춘 듯. 받은 것까지 두고 다음에 이어서.`);
      await sleep(10000 * attempt); continue;
    }
    const head = j.response?.header ?? j.header ?? {}, body = j.response?.body ?? j.body;
    if (!body || body.totalCount == null) {   // 모양이 다른 응답 — 빈 날로 치지 않는다
      if (attempt >= 4) throw new Error(`${market} ${date} 알 수 없는 응답: ${hide(text.slice(0, 200))}`);
      await sleep(3000 * attempt); continue;
    }
    if (head.resultCode != null && !["0", "00"].includes(String(head.resultCode))) {
      if (attempt >= 4) throw new Error(`${market} ${date} 결과코드 ${head.resultCode} ${head.resultMsg}`);
      await sleep(3000 * attempt); continue;
    }
    let items = body?.items?.item ?? body?.items ?? [];
    if (!Array.isArray(items)) items = items ? [items] : [];
    return { items, total: +body.totalCount || 0 };
  }
}

const fileFor = (market, date) => path.join(OUT, market, date.slice(0, 4), date + ".json.gz");

async function fetchDay(market, date) {
  const ROWS = 5000;
  const first = await callOnce(market, date, 1, ROWS);
  let items = first.items;
  for (let p = 2; items.length < first.total && p <= 10; p++) items = items.concat((await callOnce(market, date, p, ROWS)).items);
  if (items.length < first.total) throw new Error(`${market} ${date} ${first.total}줄 중 ${items.length}줄만 받음`);
  for (const r of items) {
    note("mrkt", r.whsl_mrkt_cd, r.whsl_mrkt_nm); note("corp", r.corp_cd, r.corp_nm);
    note("lclsf", r.gds_lclsf_cd, r.gds_lclsf_nm);
    note("mclsf", r.gds_lclsf_cd + r.gds_mclsf_cd, r.gds_mclsf_nm);
    note("sclsf", r.gds_lclsf_cd + r.gds_mclsf_cd + r.gds_sclsf_cd, r.gds_sclsf_nm);
    note("unit", r.unit_cd, r.unit_nm); note("pkg", r.pkg_cd, r.pkg_nm); note("sz", r.sz_cd, r.sz_nm);
    note("grd", r.grd_cd, r.grd_nm); note("plor", r.plor_cd, r.plor_nm);
  }
  if (!items.length && date > RECENT) return 0;
  let body;
  if (market === RAW_MARKET) {
    const rows = items.map(r => COLS.map(c => NUM.has(c) ? (r[c] == null || r[c] === "" ? null : +r[c]) : (r[c] ?? "")));
    body = { d: date, m: market, total: first.total, cols: COLS, rows };
  } else {
    /* 품종 × 단위 × 산지로 합친다. 정정 줄(물량 · 총액 0 이하)은 build 처럼 뺀다 */
    const agg = new Map(); let dropped = 0;
    for (const r of items) {
      const kg = +r.unit_tot_qty, won = +r.totprc;
      if (!(kg > 0) || !(won > 0)) { dropped++; continue; }
      const k = [r.gds_lclsf_cd, r.gds_mclsf_cd, r.gds_sclsf_cd, r.unit_cd, r.plor_cd].join("|");
      const a = agg.get(k); if (a) { a[5] += kg; a[6] += won; a[7]++; } else agg.set(k, [r.gds_lclsf_cd, r.gds_mclsf_cd, r.gds_sclsf_cd, r.unit_cd, r.plor_cd ?? "", kg, won, 1]);
    }
    body = { d: date, m: market, total: first.total, slim: true, dropped, cols: SLIM, rows: [...agg.values()].map(a => [a[0], a[1], a[2], a[3], a[4], Math.round(a[5] * 1000) / 1000, Math.round(a[6]), a[7]]) };
  }
  const f = fileFor(market, date);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, zlib.gzipSync(JSON.stringify(body)));
  state.dirty = true;
  return items.length;
}

/* ── 할 일 짜기 ── */
const LOG = path.join(OUT, "fetch-log.txt");
const log = s => { const line = `[${new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 19).replace("T", " ")}] ${s}`; console.log(line); fs.appendFileSync(LOG, line + "\n"); };
/* 한 번에 하나만 — 손으로 돌린 채우기와 매일 수집이 겹치면 calls.json · 날짜 파일을 같이 쓴다 */
const LOCK = path.join(OUT, "fetch.lock");
{
  let other = null;
  try {
    const o = JSON.parse(fs.readFileSync(LOCK, "utf8"));
    let alive = false; try { process.kill(o.pid, 0); alive = true; } catch {}
    if (alive && o.pid !== process.pid && Date.now() - o.t < 12 * 3600e3) other = o;
  } catch {}
  if (other) { log(`다른 도매 수집이 도는 중 (pid ${other.pid}, ${new Date(other.t + 9 * 3600e3).toISOString().slice(11, 16)} 시작) — 이번엔 건너뜀`); process.exit(0); }
  fs.writeFileSync(LOCK, JSON.stringify({ pid: process.pid, t: Date.now() }));
  process.on("exit", () => { try { if (JSON.parse(fs.readFileSync(LOCK, "utf8")).pid === process.pid) fs.unlinkSync(LOCK); } catch {} });
}
function missingDays(market, from, to) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) if (!fs.existsSync(fileFor(market, d)) || d > RECENT) out.push(d);
  return out;
}
const sel = opt("--market", AUTO ? "all" : RAW_MARKET);
const list = sel === "all" ? MARKETS.map(m => m[0]) : sel.split(",");
const jobs = [];   // [market, date]
const plan = [];
/* 다 찬 시장은 7일에 한 번, 모두 같은 날 함께 갱신한다 — 시장마다 날이 다르면 전국 합의 끝 날짜가 가장 늦은 시장에 묶여 1주 더 밀린다 */
const sweepDue = !state.sweep || daysBetween(state.sweep, kstToday()) >= EVERY;
for (const m of list) {
  const st = state.markets[m] ||= {};
  if (AUTO && st.full && !sweepDue) { plan.push(`${m} ${mName[m] || ""} 다 참 · 전 시장 갱신 ${state.sweep} → 다음은 ${addDays(state.sweep, EVERY)}`); continue; }
  const days = missingDays(m, FROM, TO);
  if (days.length) { plan.push(`${m} ${mName[m] || ""} ${days.length}일`); for (const d of days) jobs.push([m, d]); }
}
log(`시작 · ${AUTO ? "auto · " : ""}${list.length}곳 · ${FROM}~${TO} · 받을 날 ${jobs.length}개 · 오늘 이미 ${usedToday()}번 · 이번 최대 ${MAX_CALLS}번 · 한꺼번에 ${WORKERS}`);
for (const p of plan.slice(0, 40)) log("  " + p);

/* ── 돌리기 (시장 순서대로, 날짜는 WORKERS 개씩 동시에) ── */
let done = 0, rowsSum = 0, stopped = null, failed = null, lastShown = Date.now();
const doneByMarket = {};
let next = 0;
async function worker() {
  while (!stopped && !failed && next < jobs.length) {
    const [m, d] = jobs[next++];
    try {
      rowsSum += await fetchDay(m, d); done++; doneByMarket[m] = (doneByMarket[m] || 0) + 1;
    } catch (e) { if (e instanceof Stop) stopped = e; else failed = e; return; }
    if (Date.now() - lastShown > 30000) {
      lastShown = Date.now();
      log(`  ${m} ${mName[m] || ""} ${d}까지 · ${done}/${jobs.length} · 줄 ${rowsSum.toLocaleString()} · 오늘 호출 ${usedToday()}`);
      if (namesDirty) { fs.writeFileSync(NAMES_FILE, JSON.stringify(names)); namesDirty = false; }
      saveState();
    }
    await sleep(100);
  }
}
await Promise.all(Array.from({ length: WORKERS }, worker));
if (namesDirty) fs.writeFileSync(NAMES_FILE, JSON.stringify(names));

/* 시장마다 3년치가 다 찼는지 다시 본다 (빈 날 확정 못 한 최근 4일은 빼고) */
const today = kstToday();
for (const m of list) {
  const st = state.markets[m] ||= {};
  const miss = missingDays(m, START, RECENT).filter(d => d <= RECENT);
  const wasFull = st.full;
  st.full = miss.length === 0;
  st.missing = miss.length;
  if (st.full && (doneByMarket[m] || !wasFull)) st.updated = today;
}
/* 이번에 다 찬 시장 갱신을 끝까지 했으면(한도 · 오류로 멈추지 않음) 갱신일을 적는다 */
if (AUTO && sweepDue && !stopped && !failed) state.sweep = today;
saveState();
if (failed) { log("오류: " + hide(failed.message)); log(`이번에 받은 날 ${done}개 · 줄 ${rowsSum.toLocaleString()} — 다시 실행하면 이어 받는다.`); process.exit(1); }
if (stopped) log("멈춤: " + hide(stopped.message));
const fullN = list.filter(m => state.markets[m].full).length;
log(`끝 · 받은 날 ${done}개 · 줄 ${rowsSum.toLocaleString()} · 3년치 다 찬 시장 ${fullN}/${list.length} · 오늘 호출 ${usedToday()}번`);
process.exit(0);
