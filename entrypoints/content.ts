const TIMELINE_SELECTOR = "[aria-label='Home timeline']";
const POSTS_SELECTOR = "[aria-label^='Timeline:']";
export default defineContentScript({
  matches: ["https://x.com/*"],
  runAt: "document_start",
  registration: "manifest",
  main(ctx) {
    //chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    //  switch (message.action) {
    //    case "getPosts":
    //      //const posts = getPosts();
    //      //sendResponse(posts);
    //      break;
    //  }
    //  return true;
    //});

    console.log("HELLO");

    function waitForPosts(): Promise<HTMLElement> {
      return new Promise((resolve) => {
        let posts = document.querySelector<HTMLElement>(POSTS_SELECTOR);
        if (posts !== null) {
          return resolve(posts);
        }

        const waitObserver = new MutationObserver((mutations) => {
          mutations.forEach((mutation) => {
            const target = mutation.target;
            if (!mutation.addedNodes.length || target.nodeName === "SCRIPT") {
              return;
            }
            posts = document.querySelector<HTMLElement>(POSTS_SELECTOR);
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

    const postIds = new Set();
    const postObserver = new MutationObserver((mutations) => {
      mutations.forEach((mutation) => {
        if (
          mutation.addedNodes.length &&
          mutation.target.parentElement?.matches(POSTS_SELECTOR)
        ) {
          mutation.addedNodes.forEach((node) => {
            if (!isPostDiv(node)) return;
            const article = node.querySelector("article");
            const postId = article
              ?.querySelector<HTMLAnchorElement>("a[href*=status]")
              ?.href.split("/")
              .pop();
            if (!postId || postIds.has(postId)) return;
            postIds.add(postId);
            console.log(postId);
            // article can't be null if postId isn't falsy
            parsePost(article!, postId).then((post) => console.log(post));
          });
        }
      });
    });

    ctx.addEventListener(document, "DOMContentLoaded", () => {
      console.log("LOADED");
      waitForPosts().then((posts) => observePosts(posts));
    });
    function observePosts(posts: HTMLElement) {
      postObserver.observe(posts, {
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
    let pfp = pfpAnchor.querySelector<HTMLImageElement>("img")?.src;
    if (pfp !== undefined) {
      return resolve(pfp);
    }

    const pfpObserver = new MutationObserver((mutations) => {
      mutations.forEach((mutation) => {
        mutation.addedNodes.forEach((node) => {
          if (node instanceof HTMLImageElement) {
            return resolve(node.src);
          }
        });
      });
    });
    pfpObserver.observe(pfpAnchor, {
      childList: true,
      subtree: true,
    });
  });
}
