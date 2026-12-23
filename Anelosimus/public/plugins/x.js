// @action post https://x.com/compose/post
// @action timeline https://x.com/home

{
  const EDITOR = "[data-testid='tweetTextarea_0']";
  const SUBMIT = "[data-testid='tweetButton']";
  const squash = (text) => (text ?? "").replace(/\s+/g, " ").trim();

  // Waits for the page to show `selector`, unless X wants a login instead.
  const ready = async (selector) => {
    for (let i = 0; i < 200; i++) {
      if (document.querySelector(selector)) return;
      if (/^\/(login|i\/flow\/login)/.test(location.pathname))
        throw new Error("not logged in to X in this browser profile");
      await eximius.sleep(100);
    }
    throw new Error(`X didn't show ${selector}; its page may have changed`);
  };

  eximius.actions.post = async ({ text }) => {
    if (typeof text !== "string" || !text.trim()) throw new Error("text is required");
    await ready(EDITOR);
    const editor = document.querySelector(EDITOR);
    if (squash(editor.innerText)) throw new Error("the composer already has a draft in it");
    await eximius.type({ selector: EDITOR, text });

    // Never send something other than what was asked for.
    if (squash(editor.innerText) !== squash(text))
      throw new Error("not posted: the composer's text doesn't match what was typed");
    const button = document.querySelector(SUBMIT);
    if (!button || button.disabled || button.getAttribute("aria-disabled") === "true")
      throw new Error("not posted: X won't accept this text (is it too long?)");
    await eximius.click({ selector: SUBMIT });

    for (let i = 0; i < 100; i++) {
      const toast = document.querySelector("[data-testid='toast']");
      const link = toast?.querySelector("a[href*='/status/']");
      if (link) return { url: link.href };
      if (toast && document.querySelector(EDITOR))
        throw new Error(`X said: ${squash(toast.innerText)}`);
      await eximius.sleep(100);
    }
    throw new Error("clicked Post, but X didn't confirm it; check before trying again");
  };

  eximius.actions.timeline = async ({ count = 10 }) => {
    await ready("article [data-testid='User-Name']");
    const posts = new Map();
    for (let i = 0; i < 20 && posts.size < count; i++) {
      for (const article of document.querySelectorAll("article")) {
        const time = article.querySelector("time");
        const url = time?.closest("a")?.href;
        if (!url) continue; // ads have no timestamp
        const [name, handle] = [...article.querySelector("[data-testid='User-Name']").children];
        const stat = (id) => squash(article.querySelector(`[data-testid='${id}']`)?.textContent);
        posts.set(url, {
          url,
          name: squash(name?.textContent),
          handle: squash(handle?.textContent).split("·")[0],
          time: time.dateTime,
          text: article.querySelector("[data-testid='tweetText']")?.innerText ?? "",
          replies: stat("reply"),
          reposts: stat("retweet"),
          likes: stat("like"),
        });
      }
      if (posts.size >= count) break;
      await eximius.scroll({ dy: 1500 });
      await eximius.sleep(300);
    }
    return [...posts.values()].slice(0, count);
  };
}
