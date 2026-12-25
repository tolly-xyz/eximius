# one.sh TOOL headed|headless N: run one tool against the page that run.sh serves
H=$(cd "$(dirname "$0")" && pwd)
t=$1 m=$2 n=$3; id="$t-$m"; url="http://127.0.0.1:$SITE/?id=$id"
export DISPLAY=:$((600+n)); Xvfb $DISPLAY -screen 0 1920x1080x24 >/dev/null 2>&1 & x=$!; sleep 0.5
curl -s -X DELETE "http://127.0.0.1:$SITE/result?id=$id" >/dev/null
cd /tmp
case $t in
 playwright|patchright|rebrowser|puppeteer|stealth) timeout 45 node "$H/node.mjs" $t "$url" $m;;
 playwright-mcp|devtools-mcp) timeout 45 node "$H/mcp.mjs" $t "$url" $m;;
 selenium|uc|seleniumbase|seleniumbase-cdp|nodriver) timeout 45 "$H/.venv/bin/python" "$H/py.py" $t "$url" $m;;
 *) timeout 45 node "$H/other.mjs" $t "$url" $m $((47100+n));;
esac > "$OUT/$id.log" 2>&1; echo "$id exit $?"
curl -s "http://127.0.0.1:$SITE/result?id=$id" > "$OUT/$id.json"; kill $x 2>/dev/null
