#!/usr/bin/env node
/**
 * 수집 잠금 — 수집 bat 두 개가 한꺼번에 돌지 않게 한다 (2026-12-01, 보갬 "응, 오늘 회차 끝나면 고쳐줘")
 *
 * 왜
 *   11/29(일) 회차가 10시에 늦게 시작해 27시간 걸렸고, 11/30(월) 07:02 회차가 그 사이에 또 시작해 6시간 반 동안
 *   두 수집이 같은 naver-out 파일을 함께 썼다. 결과는 멀쩡했지만 다음에도 그러리란 법은 없다.
 *
 * 어떻게
 *   bat 이 부른 node 의 부모(process.ppid)가 그 bat 을 돌리는 cmd.exe 다. 그 번호를 naver-out\collect.lock 에 적는다.
 *   - take  : 잠금이 비었거나, 적힌 cmd 가 이미 끝났거나(창을 닫았거나 멈춘 경우), 48시간 넘게 묵었으면 가져간다 → 종료 코드 0
 *             적힌 cmd 가 바로 나(같은 창)면 → 10. 정기 수집 bat 이 같은 창에서 매일 수집 bat 을 부를 때다(풀지 않는다)
 *             다른 cmd 가 살아 있으면 1분마다 다시 보며 기다린다(--wait-hours, 기본 12시간). 끝내 안 비면 → 2
 *   - release : 적힌 cmd 가 나일 때만 지운다.
 * 실행: node collect-lock.mjs take <이름> [--wait-hours 12]   ·   node collect-lock.mjs release
 *       (--lock <파일> 은 시험용)
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const LOCK = opt("--lock", path.join(HERE, "..", "naver-out", "collect.lock"));
const WAIT_H = +opt("--wait-hours", 12), STALE_H = 48, POLL = +opt("--poll-sec", 60) * 1000;
const [cmd, label = "collection"] = argv.filter((a, i) => !a.startsWith("--") && !(i > 0 && argv[i - 1].startsWith("--")));
const ME = process.ppid;
const hhmm = d => new Date(d).toLocaleString("sv-SE", { hour12: false }).slice(5, 16);

const read = () => { try { return JSON.parse(fs.readFileSync(LOCK, "utf8")); } catch { return null; } };
/* 그 번호의 프로그램이 지금도 cmd.exe 로 살아 있나 */
function alive(pid) {
  if (!pid) return false;
  try {
    const out = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true });
    return /^"cmd\.exe"/im.test(out);
  } catch { return false; }
}
function write() {
  fs.mkdirSync(path.dirname(LOCK), { recursive: true });
  fs.writeFileSync(LOCK, JSON.stringify({ pid: ME, label, at: new Date().toISOString() }), "utf8");
}
/* 비었으면 가져간다: 'mine' · 'took' · 'busy' */
function tryTake() {
  const L = read();
  if (L && L.pid === ME) return "mine";
  const stale = !L || !alive(L.pid) || (Date.now() - Date.parse(L.at)) / 36e5 > STALE_H;
  if (!stale) return "busy";
  if (L) console.log(`  (lock from ${L.label} ${hhmm(L.at)} was left behind - that window is gone. Taking it.)`);
  /* 둘이 동시에 비었다고 볼 수 있으니, 쓰고 다시 읽어 내 것인지 본다 */
  write(); const back = read();
  return back && back.pid === ME ? "took" : "busy";
}

if (cmd === "release") {
  const L = read();
  if (L && L.pid === ME) { try { fs.unlinkSync(LOCK); } catch {} }
  process.exit(0);
}
if (cmd !== "take") { console.log("usage: node collect-lock.mjs take <name> | release"); process.exit(1); }

let r = tryTake();
if (r === "mine") process.exit(10);
if (r === "took") process.exit(0);
const L0 = read() || {};
console.log(`  Another keyword collection is running (${L0.label || "?"}, since ${L0.at ? hhmm(L0.at) : "?"}).`);
console.log(`  Waiting for it to finish (checking every ${Math.round(POLL / 1000)} s, up to ${WAIT_H} hours) - two at once write the same files.`);
const t0 = Date.now(), until = t0 + WAIT_H * 36e5;
let lastNote = t0;
while (Date.now() < until) {
  await new Promise(res => setTimeout(res, POLL));
  r = tryTake();
  if (r === "took" || r === "mine") { console.log(`  The other collection finished. Waited ${((Date.now() - t0) / 60000).toFixed(0)} min. Starting now.`); process.exit(0); }
  if (Date.now() - lastNote >= 30 * 60000) { lastNote = Date.now(); console.log(`  ... still waiting (${((Date.now() - t0) / 60000).toFixed(0)} min)`); }
}
console.log(`  The other collection was still running after ${WAIT_H} hours.`);
process.exit(2);
