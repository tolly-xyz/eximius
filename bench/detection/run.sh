# run.sh DIR [MODE...]: run every tool, four at a time, and put the results in DIR
H=$(cd "$(dirname "$0")" && pwd)
export OUT=$(mkdir -p "$1" && cd "$1" && pwd) SITE=${SITE:-47000}; shift
export BROWSER=${BROWSER:-$(command -v chromium)} CHROMEDRIVER=${CHROMEDRIVER:-$(command -v chromedriver)}
export ZATY=${ZATY:-$H/../../zig-out/bin/zaty}
node "$H/site.mjs" $SITE & server=$!; sleep 0.5
for m in ${@:-headed headless}; do
  n=0 pids=()
  for t in clean cdp zaty zaty-net playwright patchright rebrowser puppeteer stealth selenium uc seleniumbase seleniumbase-cdp nodriver playwright-mcp devtools-mcp; do
    n=$((n+1)); bash "$H/one.sh" $t $m $n 2>&1 & pids+=($!)
    if [ ${#pids[@]} = 4 ]; then wait "${pids[@]}"; pids=(); fi
  done
  [ ${#pids[@]} = 0 ] || wait "${pids[@]}"
done
kill $server
