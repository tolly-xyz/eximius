//const TIMELINE_SELECTOR = "[aria-label='Home timeline']";
const POSTS_CONTAINER_SELECTOR = "[aria-label^='Timeline:']";
export default defineContentScript({
  matches: ["https://x.com/*"],
  registration: "runtime",
  main(_ctx) {
    console.log("STARTING");
    const postIds = new Set();
    const posts: Post[] = [];

    browser.runtime.onMessage.addListener((message, _sender, _sendResponse) => {
      console.log("MESSAGE RECEIVED:", message);
      waitForPosts().then((posts) => observePosts(posts));
      const interval = setInterval(() => {
        if (posts.length < 5) {
          console.log("waiting");
        } else {
          clearInterval(interval);
          chrome.runtime.sendMessage({
            id: message.id,
            data: JSON.stringify(posts),
          });
        }
      }, 500);
    });

    function waitForPosts(): Promise<HTMLElement> {
      return new Promise((resolve) => {
        let posts = document.querySelector<HTMLElement>(
          POSTS_CONTAINER_SELECTOR,
        );
        if (posts !== null) {
          return resolve(posts);
        }

        const waitObserver = new MutationObserver((mutations) => {
          mutations.forEach((mutation) => {
            const target = mutation.target;
            if (!mutation.addedNodes.length || target.nodeName === "SCRIPT") {
              return;
            }
            posts = document.querySelector<HTMLElement>(
              POSTS_CONTAINER_SELECTOR,
            );
            if (posts !== null) {
              console.log("FOUND IT");
              waitObserver.disconnect();
              waitObserver.takeRecords();
              return resolve(posts);
            }
          });
        });

        waitObserver.observe(document.body, {
          childList: true,
          subtree: true,
        });
      });
    }

    const postObserver = new MutationObserver((mutations) => {
      mutations.forEach((mutation) => {
        console.debug("MUTATION", mutation.addedNodes);
        if (
          mutation.addedNodes.length &&
          mutation.target.parentElement?.matches(POSTS_CONTAINER_SELECTOR)
        ) {
          console.debug("MUTATION", mutation.addedNodes);
          mutation.addedNodes.forEach((node) => {
            if (!isPostDiv(node)) return;
            console.debug("found post div", node);
            const article = node.querySelector("article");
            const postId = article
              ?.querySelector<HTMLAnchorElement>("a[href*=status]")
              ?.href.split("/")
              .pop();
            if (!postId || postIds.has(postId)) return;
            // article can't be null if postId isn't falsy
            parsePost(article!, postId)
              .then((post) => posts.push(post))
              .catch((reason) => console.error(reason));
          });
        }
      });
    });

    function observePosts(posts: HTMLElement) {
      postObserver.observe(posts.parentNode!, {
        childList: true,
        subtree: true,
      });
    }

    console.log("DONE");
  },
});

function isPostDiv(node: Node): node is HTMLDivElement {
  return (
    node instanceof HTMLDivElement &&
    node.dataset.testid === "cellInnerDiv" &&
    node.childElementCount === 2 &&
    !isAd(node)
  );
}

function isAd(div: HTMLDivElement): boolean {
  return document.evaluate(
    ".//span[text()='Ad']",
    div,
    null,
    XPathResult.BOOLEAN_TYPE,
    null,
  ).booleanValue;
}

async function parsePost(article: HTMLElement, postId?: string): Promise<Post> {
  console.debug("parsing post", article);
  const { promise, resolve } = Promise.withResolvers<string>();
  const pfpAnchor = article.querySelector<HTMLAnchorElement>(
    "div[data-testid^='UserAvatar-Container-'] a",
  )!;
  waitForPfp(pfpAnchor).then((pfp) => {
    resolve(pfp);
  });
  const id =
    postId ||
    article
      ?.querySelector<HTMLAnchorElement>("a[href*=status]")
      ?.href.split("/")
      .pop() ||
    "";
  const nameDiv = article.querySelector<HTMLDivElement>(
    'div[data-testid="User-Name"]',
  );
  const username = nameDiv?.firstElementChild?.textContent || "";
  const [handle, date] = nameDiv?.lastElementChild?.textContent?.split("·") || [
    "",
    "",
  ];
  const verified = Boolean(
    nameDiv?.querySelector('svg[aria-label="Verified account"]'),
  );

  const textDiv = article.querySelector("div[data-testid='tweetText']");
  const text = textDiv?.textContent || "";

  const hasMore = Boolean(textDiv?.nextElementSibling);

  const replies =
    article.querySelector("button[data-testid=reply]")?.textContent || "";
  const reposts =
    article.querySelector("button[data-testid=retweet]")?.textContent || "";
  const likes =
    article.querySelector("button[data-testid=like]")?.textContent || "";
  const views = article.querySelector("a[href$=analytics]")?.textContent || "";

  return promise.then((pfp) => ({
    id,
    username,
    handle,
    pfp,
    verified,
    date,
    text,
    hasMore,
    replies,
    reposts,
    likes,
    views,
  }));
}

function waitForPfp(pfpAnchor: HTMLAnchorElement): Promise<string> {
  return new Promise((resolve) => {
    const pfpObserver = new MutationObserver((mutations) => {
      mutations.forEach((mutation) => {
        mutation.addedNodes.forEach((node) => {
          if (node instanceof HTMLImageElement) {
            pfpObserver.disconnect();
            pfpObserver.takeRecords();
            return resolve(node.src);
          }
        });
      });
    });
    pfpObserver.observe(pfpAnchor, {
      childList: true,
      subtree: true,
    });

    // make sure img isn't missed by the observer
    const pfp = pfpAnchor.querySelector<HTMLImageElement>("img")?.src;
    if (pfp !== undefined) {
      return resolve(pfp);
    }
  });
}
