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

    const postObserver = new MutationObserver((mutations) => {
      const postIds = new Set<string>();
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
            console.log(article?.innerText);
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
    function isPostDiv(node: Node): node is HTMLDivElement {
      return (
        node instanceof HTMLDivElement &&
        node.dataset.testid === "cellInnerDiv" &&
        node.childElementCount === 2
      );
    }
    console.log("DONE");
  },
});
