# 39 · 수집은 한 번에 하나만 · 주간은 그 주 첫 회차만 (2026-12-01)

보갬: "응, 오늘 회차 끝나면 고쳐줘" (11/29~11/30 두 수집이 겹친 것을 보고 받은 뒤)

## 무슨 일이 있었나

| 날 | 일어난 일 |
|---|---|
| 11/28(토) | 회차가 없었다. PC가 꺼져 있었던 것으로 보인다. |
| 11/29(일) | PC가 늦게 켜져 10시에 시작했다. 꼬리 키워드 파일(`naver-out/related-tails.json`)이 6일보다 오래됐다. 그래서 예전 규칙대로 **주간 수집**이 됐고, 27시간 걸렸다. |
| 11/30(월) | 07:02에 월요일 주간 회차가 또 시작했다. 일요일 회차와 **6시간 반 동안 같은 `naver-out` 파일을 함께 썼다.** |

- 결과는 멀쩡했지만 다음에도 그러리라는 보장은 없다.
- 예약 작업은 앞 회차가 아직 돌아도 새 회차를 시작한다.

## 1. 수집 잠금 — `app/collect-lock.mjs`

- bat이 부른 node의 부모(`process.ppid`)는 그 bat을 돌리는 cmd.exe다. 그 번호를 `naver-out/collect.lock`에 `{pid, label, at}`으로 적는다.
- `node collect-lock.mjs take <이름>`
  - **0 (잡음)**: 잠금이 비었을 때, 적힌 cmd가 이미 끝났을 때(창 닫힘 · 멈춤), 적힌 지 48시간이 넘었을 때.
  - **10 (이미 내 것)**: 적힌 cmd가 바로 이 창이다. 주간 bat이 같은 창에서 매일 bat을 `call`할 때다. 이때 매일 bat은 잠금을 풀지 않는다.
  - **2 (포기)**: 다른 cmd가 살아 있으면 1분마다 다시 보며 기다린다(`--wait-hours`, 기본 12시간). 끝내 안 비면 포기한다.
  - 기다리는 동안의 출력:
    - `Another keyword collection is running (이름, since 월-일 시:분).`
    - 30분마다 `... still waiting (N min)`
    - 비면 `The other collection finished. Waited N min. Starting now.`
- `node collect-lock.mjs release`: 적힌 cmd가 이 창일 때만 지운다.
- 살아 있는지는 `tasklist /FI "PID eq N"`이 `cmd.exe`를 돌려주는지로 본다.
- 둘이 동시에 비었다고 볼 수 있다. 그래서 쓰고 나서 다시 읽어 내 것인지 확인한다.

## 2. bat 두 개

- `4 정기 수집.bat`(변수 `W_LOCK`)과 `5 매일 수집.bat`(변수 `D_LOCK`)은 1단계 앞에서 잠금을 잡는다.
- 정상으로 끝날 때와 `:fail`에서 잠금을 푼다.
- 12시간을 기다려도 안 비면 `:busy`로 간다. `[X] Another keyword collection was still running after 12 hours. Stopped without collecting.`을 내고 수집 없이 멈춘다(`auto`면 종료 코드 1).
- 두 bat은 같은 환경 변수를 쓴다(주간이 매일을 `call`). 그래서 변수 이름을 나눴다.

## 3. 주간은 그 주 첫 회차만 (예약 작업 지침)

- 예전 규칙: 월요일이면 주간. 아니어도 `related-tails.json`이 6일보다 오래됐으면 주간. 그래서 일요일에 늦게 켜지면 주간이 됐다.
- 지금 규칙: `related-tails.json`의 수정 시각이 **이번 주 월요일 0시보다 앞이면**(또는 파일이 없으면) 주간, 아니면 매일 수집이다.
  ```powershell
  $f="...\navercollector\naver-out\related-tails.json"; $m=(Get-Date).Date.AddDays(-(((Get-Date).DayOfWeek.value__+6)%7)); if((Test-Path $f) -and (Get-Item $f).LastWriteTime -ge $m){"DAILY"}else{"WEEKLY"}
  ```
- 확인한 날:

  | 날 | 결과 |
  |---|---|
  | 11/29(일) | DAILY |
  | 11/30(월) | WEEKLY |
  | 월요일을 놓친 화요일 | WEEKLY |
  | 월요일 두 번째 회차 | DAILY |
  | 12/1(화) | DAILY |

- 예약 작업이 지킬 것:
  - 기다리는 것은 오류가 아니다. 기다린 시간을 보고에 적는다.
  - `[X] … still running after 12 hours`는 코드 문제가 아니다. 고치거나 다시 돌리지 않고 보고와 알림만 한다.
  - `collect.lock`은 지우지 않는다. 예약 세션 훅이 셸로 지우거나 쓰는 것을 막는다.

## 확인

- 시험용 잠금 파일로 확인한 다섯 가지:
  1. 두 번째가 첫 번째를 기다렸다가 돈다.
  2. 기다림 한도를 넘으면 포기한다.
  3. 죽은 창의 잠금은 넘겨받는다.
  4. 같은 창에서 다시 잡으면 10이 나온다.
  5. 남의 잠금은 풀지 않는다.
- 단계를 빈 것으로 바꾼 bat 사본으로 확인한 것:
  - 주간은 처음부터 끝까지 `weekly` 잠금 하나를 쥔다. 매일 부분에서도 풀리지 않는다.
  - 오류 길에서도 잠금이 풀린다.
- 실제 자리 확인: 잡기 0 → 같은 창 다시 잡기 10 → 풀기 → 파일이 사라짐.
- 12/2 회차: 예약 작업이 DAILY로 판단했다. 08:23에 `daily` 잠금을 잡고 1단계를 시작했다.

## 그대로 둔 드문 경우

- 월요일 주간이 꼬리 단계(2/4)에 닿기 전에 화요일 07시 회차가 시작될 수 있다.
- 그러면 화요일도 WEEKLY로 판단해, 기다렸다가 주간을 한 번 더 돈다.
- 입찰가를 한 번 더 받을 뿐이고, 두 수집이 겹치지는 않는다.
