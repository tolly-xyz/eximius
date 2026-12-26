# Writing plugins

A plugin is a JavaScript file that does something on a page, such as sending a
message or printing new ones as they come. It runs inside the page, but apart from
the site's own scripts: they can't see it, and it can't use their variables.

Save this as `~/.config/zatypota/plugins/chat.js`:

```js
// @action send https://chat.example.com/{room}  Sends a message.
// @arg text What to say
zaty.actions.send = async ({ text }) => {
  await zaty.type({ target: "textarea", text, submit: true });
  await zaty.wait({ selector: ".delivered" });
  return document.querySelectorAll(".message").length;
};

// @action listen https://chat.example.com/{room}  Prints messages as they come.
// @network /socket
zaty.actions.listen = async function* () {
  for await (const { body } of zaty.network()) {
    const { author, text } = JSON.parse(body);
    if (text) yield { author, text };
  }
};
```

```sh
zaty run                                  # what there is
zaty run chat                             # and what it needs
zaty run chat send room=17 text="hi there"
zaty run chat listen room=17
```

Edits take effect on the next run. It has to be a single file, without imports, and
all of it runs again for each action.

## The comments

They're how zaty knows what a plugin can do. `@arg` and `@network` lines belong to
the `@action` above them.

- `// @action NAME [ADDRESS] [DESCRIPTION]`
- `// @arg NAME DESCRIPTION` for an argument, or `// @arg [NAME] DESCRIPTION` for one
  that can be left out. Any others are refused. From the command line, they're
  always text; `NAME=-` reads one from stdin, such as a password.
- `// @network [URL_PART] [--type LIST]` records what the page sends and receives, for
  `zaty.network()`. It works like `zaty network follow`, and like that, needs a browser
  that was opened with `zaty open --network`. That makes it slightly easier to notice, so
  leave it out if reading the page will do.

## Where an action runs

- **At an address**, like the ones above, it gets a tab of its own, which closes once
  it's done.
- **If part of the address is left out**, such as `room`, it runs in the current tab,
  which has to be at such an address already. The same goes for an address that ends
  in `*`, which stands for anything.
- **Without an address**, it runs in the current tab, whatever that shows.
- **With `--tab TAB`**, it always runs in that tab, which has to be at the address or
  somewhere below it.

An action ends when its page goes away. So a click that leads to another page can
only be its last step; what comes next has to be an action of its own.

## What it can use

Everything that scripts in a page can, and:

- `await zaty.click({ target })`, `hover`, `type`, `press`, `select` and `scroll`, which
  take the same as over HTTP. This is real input, unlike `element.click()`, which a
  site can tell apart. There's only one mouse, so don't forget the `await`.
- `await zaty.wait({ text })`, or `selector` or `url`, with `gone: true` for the opposite.
  It gives up after 30 seconds, or `timeout` milliseconds.
- `await zaty.sleep(milliseconds)`
- `zaty.added(selector, key)`, for `for await`: every element that matches, now and as
  they appear. The key tells them apart, as in `(el) => el.dataset.id`, because sites
  often replace an element with a copy.
- `zaty.network()`, for `for await`: what the `@network` line asks for, since the action's
  own tab opened, or since it started in another one. Each has a `type`, `url` and `body`,
  and either `status` and `method`, or a `direction` (`received` or `sent`). A binary
  body has `base64: true`. One that couldn't be recorded has a `missing` instead, which
  says why.
- `zaty.find({ target })`, `zaty.text({ target })` and `zaty.snapshot({ target })`, for an
  element, its text and its outline.
- `chrome.storage.local`, to remember something between runs. All plugins share it, so
  start the keys with the plugin's name.

## Results

What an action returns is printed as JSON. One that's written as `async function*`
prints a line for each `yield`, and can go on for as long as it likes. It ends when
whoever runs it does, for example with Ctrl-C or `| head -n 1`: then `zaty`'s functions
throw, and `finally` blocks run. For anything else that goes on, there's a signal:

```js
zaty.actions.clicks = async function* (args, { signal }) {
  addEventListener("click", …, { signal });
```

`console.log` and its siblings print to stderr. The page doesn't notice.

An error ends the action, and says which line it comes from. That includes errors in
timers and in promises that nothing waits for. Actions that return have 30 seconds
and those that yield have as long as they need, unless `--timeout` says otherwise.

## Staying unnoticed

- Don't change the page: it can see new elements and attributes, and even its own
  `localStorage`.
- `fetch` looks like the site's own requests to its server, cookies included, and the
  page doesn't see it. Unusual requests still stand out.

Plugins have the extension's access to every site, so only add ones that you trust.
