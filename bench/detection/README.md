# What a page can detect, tool by tool

A comparison of browser automation tools. Each one drives the same local page, which
looks for signs of automation. `index.html` is the resulting table.

## Running it

It needs Linux, Node, Python, Xvfb, xdotool, curl, Chromium, a ChromeDriver of the
same major version, and a build of zaty.

```sh
npm ci --ignore-scripts
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
# SeleniumBase wants its own copies of ChromeDriver
for name in chromedriver uc_driver; do
  cp "$CHROMEDRIVER" .venv/lib/python*/site-packages/seleniumbase/drivers/$name
done

export BROWSER=/path/to/chromium CHROMEDRIVER=/path/to/chromedriver
bash run.sh out/1
bash run.sh out/2
node marks.mjs out/1 out/2    # writes results.json
node chart.mjs                # writes index.html
```

`clean` is a browser with no tool, and `cdp` is a script that's meant to be caught.
Check both before trusting a run.

## Still to do

- Polish the page.
- Run against real Google Chrome, where a tool can use it.
- SeleniumBase's UC mode was driven with ordinary calls, not its reconnecting ones.
- Patchright recommends Google Chrome, which wasn't available.
- The "Can drive Google Chrome" column wasn't tested.
- Not checked at all: graphics, network and TLS fingerprints, and behavior.
