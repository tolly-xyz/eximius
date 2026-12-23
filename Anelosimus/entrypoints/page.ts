/**
 * Runs in the page's isolated world, where the page's scripts can't see it. It
 * must not touch the DOM: any attribute or element it added would be visible.
 */
export default defineUnlistedScript(() => {
  const scope = globalThis as any;
  if (scope.eximius) return;

  type Target = { ref?: string; selector?: string };

  const refs = new Map<string, WeakRef<Element>>();
  const refOf = new WeakMap<Element, string>();
  let lastRef = 0;

  function ref(element: Element): string {
    let id = refOf.get(element);
    if (!id) {
      id = `e${++lastRef}`;
      refOf.set(element, id);
      refs.set(id, new WeakRef(element));
    }
    return id;
  }

  function find({ ref, selector }: Target): Element {
    if (ref) {
      const element = refs.get(ref)?.deref();
      if (!element?.isConnected)
        throw new Error(`${ref} is no longer on the page; take a new snapshot`);
      return element;
    }
    if (!selector) throw new Error("ref or selector is required");
    const matches = [...document.querySelectorAll(selector)];
    if (!matches.length) throw new Error(`nothing matches ${selector}`);
    return matches.find(visible) ?? matches[0];
  }

  const visible = (element: Element) =>
    element.checkVisibility({ visibilityProperty: true, opacityProperty: false });

  const squash = (text: string | null | undefined) =>
    (text ?? "").replace(/\s+/g, " ").trim();

  const ROLES: Record<string, string> = {
    A: "link",
    BUTTON: "button",
    SELECT: "combobox",
    TEXTAREA: "textbox",
    SUMMARY: "button",
    IMG: "image",
    NAV: "navigation",
    MAIN: "main",
    ARTICLE: "article",
    DIALOG: "dialog",
    LI: "listitem",
  };
  const INPUT_ROLES: Record<string, string> = {
    button: "button",
    submit: "button",
    reset: "button",
    image: "button",
    checkbox: "checkbox",
    radio: "radio",
    range: "slider",
  };
  const INTERACTIVE = new Set(
    "button link textbox combobox checkbox radio slider switch tab menuitem option searchbox".split(" "),
  );

  function roleOf(element: Element): string | undefined {
    const explicit = element.getAttribute("role");
    if (explicit) return explicit;
    if (/^H[1-6]$/.test(element.tagName)) return "heading";
    if (element instanceof HTMLInputElement) return INPUT_ROLES[element.type] ?? "textbox";
    if (element instanceof HTMLElement && element.isContentEditable)
      return element.parentElement?.isContentEditable ? undefined : "textbox";
    return ROLES[element.tagName];
  }

  function nameOf(element: Element): string {
    const labelledBy = element.getAttribute("aria-labelledby");
    const labels =
      labelledBy?.split(/\s+/).map((id) => document.getElementById(id)?.textContent) ??
      [...((element as HTMLInputElement).labels ?? [])].map((label) => label.textContent);
    return squash(
      element.getAttribute("aria-label") ||
        labels.join(" ") ||
        element.getAttribute("alt") ||
        element.getAttribute("placeholder") ||
        element.getAttribute("title"),
    );
  }

  /** The page as an indented outline, with a ref for anything you can act on. */
  function snapshot(): string {
    const lines: string[] = [];
    const quote = (text: string) =>
      JSON.stringify(text.length > 300 ? `${text.slice(0, 300)}…` : text);

    function walk(node: Node, depth: number) {
      const indent = "  ".repeat(depth);
      if (node instanceof Text) {
        const text = squash(node.data);
        if (text) lines.push(`${indent}${quote(text)}`);
        return;
      }
      if (!(node instanceof Element) || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|svg)$/.test(node.tagName))
        return;
      // display: contents has no box, but its children do
      const display = getComputedStyle(node).display;
      if (display !== "contents" && !visible(node)) return;
      if (node.getAttribute("aria-hidden") === "true") return;

      const role = roleOf(node);
      let childDepth = depth;
      if (role && role !== "presentation" && role !== "none") {
        const interactive = INTERACTIVE.has(role);
        let name = nameOf(node);
        const leaf = interactive || role === "heading";
        if (!name && leaf) name = squash((node as HTMLElement).innerText);

        let line = `${indent}- ${role}`;
        if (name) line += ` ${quote(name)}`;
        if (interactive) line += ` [${ref(node)}]`;
        if (
          node instanceof HTMLInputElement ||
          node instanceof HTMLTextAreaElement ||
          node instanceof HTMLSelectElement
        ) {
          if (node.type === "password") line += node.value ? " (filled)" : "";
          else if (role === "checkbox" || role === "radio")
            line += (node as HTMLInputElement).checked ? " (checked)" : "";
          else if (node.value) line += ` value=${quote(node.value)}`;
        }
        if ((node as HTMLButtonElement).disabled || node.getAttribute("aria-disabled") === "true")
          line += " (disabled)";
        lines.push(line);
        if (leaf && role !== "textbox") return;
        childDepth++;
      }
      const root = chrome.dom.openOrClosedShadowRoot(node as HTMLElement);
      for (const child of (root ?? node).childNodes) walk(child, childDepth);
    }

    walk(document.body, 0);
    return lines.join("\n");
  }

  function text(target: Target): string {
    const element =
      target.ref || target.selector ? find(target) : document.body;
    return (element as HTMLElement).innerText ?? element.textContent ?? "";
  }

  /** Scrolls the target into view and says where to click it. */
  function locate(target: Target): { x: number; y: number } {
    const element = find(target);
    element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const rects = [...element.getClientRects()];
    const box = rects.find((rect) => rect.width > 0 && rect.height > 0);
    if (!box) throw new Error("the element isn't visible");
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;

    let hit = document.elementFromPoint(x, y);
    while (hit) {
      const inner = chrome.dom.openOrClosedShadowRoot(hit as HTMLElement)?.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    const label = element.closest("label");
    if (!hit || !(element.contains(hit) || hit.contains(element) || label?.contains(hit)))
      throw new Error(
        `the element is covered by ${hit ? `<${hit.tagName.toLowerCase()}> ${squash(hit.textContent).slice(0, 60)}` : "something"}`,
      );
    return { x, y };
  }

  /** Selects a field's current content, so that typing replaces it. */
  function selectContent(target: Target) {
    const element = find(target);
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)
      element.select();
    else getSelection()?.selectAllChildren(element);
  }

  type Condition = { selector?: string; text?: string; url?: string; gone?: boolean; timeout?: number };

  /** Resolves once every given condition holds. */
  async function wait(condition: Condition): Promise<void> {
    const { selector, text, url, gone, timeout = 30_000 } = condition;
    if (!selector && !text && !url) throw new Error("selector, text or url is required");
    const met = () => {
      const present =
        (!selector || [...document.querySelectorAll(selector)].some(visible)) &&
        (!text || document.body?.innerText.includes(text)) &&
        (!url || location.href.includes(url));
      return gone ? !present : present;
    };
    const deadline = Date.now() + timeout;
    while (!met()) {
      if (Date.now() > deadline)
        throw new Error(`timed out waiting for ${gone ? "the absence of " : ""}${selector ?? text ?? url}`);
      await sleep(100);
    }
  }

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  // Real input has to come from the debugger, which only the background has.
  const ask = (op: string) => async (args: object) => {
    const reply = await chrome.runtime.sendMessage({ op, args });
    if (reply.error) throw new Error(reply.error);
    return reply.value;
  };

  scope.eximius = {
    /** Plugins add their actions here. */
    actions: {},
    find,
    snapshot,
    text,
    locate,
    selectContent,
    wait,
    sleep,
    click: ask("click"),
    type: ask("type"),
    press: ask("press"),
    scroll: ask("scroll"),
  };
});
