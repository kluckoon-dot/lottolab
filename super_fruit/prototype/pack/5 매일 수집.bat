@echo off
chcp 65001 >nul
cd /d "%~dp0app"
title Daily keyword values
where node >nul 2>nul
if errorlevel 1 goto nonode
echo.
echo  Daily - every keyword gets today's numbers from the Naver keyword tool
echo  (Naver's numbers are the last 30 days and change every day)
echo    1. related lists for item names (about 490)
echo    2. related lists for every fresh-food keyword with 100+ searches (every day)
echo       and for fresh-food keywords with 10-99 searches (once a week each),
echo       every fresh-food item name in app\vocab-fresh.json asked directly (once a week),
echo       item name + cooking / use / region words asked directly (up to 6,000 calls a day)
echo    3. keywords looked up on the page that were missing (naver-out\requests.txt)
echo    4. keywords that were in none of today's lists, asked 5 at a time
echo    5. 3-year weekly trends for keywords that have none yet (API HUB search trend only,
echo       up to 15,000 calls; once a month the whole set moves to the latest weeks)
echo    6. page files: every keyword Naver showed goes in, lists as Naver gave them
echo.
echo  About 2-3 hours. Safe to stop - run again to continue.
echo  Add the word  auto  after the file name to run without waiting for a key.
echo.
rem one collection at a time (12/1): the 11/29 Sunday run took 27 hours and the Monday run started on top of it,
rem   so two runs wrote the same files for 6.5 hours. collect-lock.mjs waits (up to 12 hours) for another collection window.
rem   A weekly run in this same window already holds it (exit 10) - then this file does not release it.
set "D_LOCK="
node collect-lock.mjs take daily
if errorlevel 10 (
  set "D_LOCK="
) else if errorlevel 1 (
  goto busy
) else (
  set "D_LOCK=1"
)
echo  [%time%] 1/6 related lists for item names
node --max-old-space-size=8192 build-related.mjs --max-age 12
if errorlevel 1 goto fail
echo.
echo  [%time%] 2/6 related lists for every fresh-food keyword
node --max-old-space-size=8192 fetch-related-more.mjs --min 100 --max-age 0.5
if errorlevel 1 goto fail
node --max-old-space-size=8192 fetch-related-more.mjs --min 10 --max-age 7
if errorlevel 1 goto fail
node --max-old-space-size=8192 fetch-vocab.mjs --max-age 7
if errorlevel 1 goto fail
node --max-old-space-size=8192 fetch-vocab.mjs --merge
if errorlevel 1 goto fail
node --max-old-space-size=8192 fetch-combos.mjs --workers 2 --max-age 30 --max-calls 6000
if errorlevel 1 echo  [!] Combination keywords were not all asked. Going on.
echo.
echo  [%time%] 3/6 keywords looked up on the page
if exist ..\naver-out\requests.txt (
  node --max-old-space-size=8192 fetch-requests.mjs
  if errorlevel 1 goto fail
  node --max-old-space-size=8192 refresh-trend.mjs --extra ..\naver-out\requests-all.txt --extra-only --search-only --keep-period --max-calls 500
  if errorlevel 1 echo  [!] Trends for looked-up keywords were not fetched. Going on.
) else (
  echo  none
)
echo.
echo  [%time%] 4/6 keywords in none of today's lists
node --max-old-space-size=8192 fetch-stale.mjs
if errorlevel 1 goto fail
echo.
echo  [%time%] 5/6 page files
node --max-old-space-size=8192 build-web.mjs ..\naver-out\pack .
if errorlevel 1 goto fail
node --max-old-space-size=8192 build-related-more.mjs
if errorlevel 1 goto fail
node --max-old-space-size=8192 build-related.mjs --max-age 100000
if errorlevel 1 goto fail
node --max-old-space-size=8192 build-related-more.mjs --no-fetch
if errorlevel 1 goto fail
echo.
rem 3-year trends AFTER page files: refresh-trend picks keywords from data-kw / data-dict, so keywords that came in today get trends today (10/29: they waited a day)
echo  [%time%] 6/6 3-year weekly trends
node --max-old-space-size=8192 refresh-trend.mjs --all-section --dict-min 300 --extra ..\naver-out\requests-all.txt --search-only --keep-period --refresh-days 28 --max-calls 15000
if errorlevel 1 echo  [!] Trends were not refreshed. Going on.
node --max-old-space-size=8192 build-web.mjs ..\naver-out\pack .
if errorlevel 1 goto fail
rem Naver tag dictionary (Commerce API, 11/27): tag candidates on the product-name tab keep only tags Naver applies. 2 calls a second, up to 7,000 a day (about 1 hour)
echo  [%time%] tag dictionary (Commerce API)
node --max-old-space-size=8192 fetch-tags.mjs --max-calls 7000 --max-age 30
if errorlevel 1 echo  [!] Tag dictionary was not checked. Going on.
rem Wholesale markets (aT settlement, data.go.kr, 12/03): 33 public wholesale markets. Fills 3 years market by market (up to 8,000 calls a day),
rem then each full market only once in 7 days. build-wholesale rebuilds data-wholesale.js only when new days or new trends came in.
echo  [%time%] wholesale markets (aT, data.go.kr)
node --max-old-space-size=8192 fetch-wholesale.mjs --auto --max-calls 8000
if errorlevel 1 echo  [!] Wholesale data was not fetched. Going on.
node --max-old-space-size=8192 build-wholesale.mjs --if-new
if errorlevel 1 echo  [!] Wholesale page file was not rebuilt. Going on.
rem related and dictionary bundles as gzip+base64 z\*.txt - the claude.ai page holds at most 256 MB per version (10/29: 304 MB)
node --max-old-space-size=8192 pack-z.mjs
if errorlevel 1 goto fail
node --max-old-space-size=8192 fetch-stale.mjs --stat
echo.
if defined D_LOCK node collect-lock.mjs release
echo  [%time%] Done. The page on this PC shows today's values.
echo   The claude.ai page is updated when Claude publishes it again.
echo.
if /i "%~1"=="auto" exit /b 0
pause
exit /b
:fail
if defined D_LOCK node collect-lock.mjs release
echo.
echo  [X] Stopped with an error. Send the text above.
if /i "%~1"=="auto" exit /b 1
pause
exit /b
:busy
echo.
echo  [X] Another keyword collection was still running after 12 hours. Stopped without collecting.
if /i "%~1"=="auto" exit /b 1
pause
exit /b
:nonode
echo  [X] Node.js is not installed. https://nodejs.org
if /i "%~1"=="auto" exit /b 1
start https://nodejs.org/ko
pause
