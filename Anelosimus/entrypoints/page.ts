/**
 * Runs in the page's isolated world, where the page's scripts can't see it. It
 * must not touch the DOM: any attribute or element it added would be visible.
 */
import { unlessAborted, waitTimeout } from "@/lib/errors";

export default defineUnlistedScript(() => {
  const scope = globalThis as any;
  if (scope.zaty) return;

  /** A ref from a snapshot, such as "e12", or a CSS selector. */
  type Target = { target?: string };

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

  function find({ target }: Target): Element {
    if (!target) throw new Error("target is required");
    if (/^e\d+$/.test(target)) {
      const element = refs.get(target)?.deref();
      if (!element?.isConnected)
        throw new Error(`${target} isn't on the page any more; take a new snapshot`);
      return element;
    }
    let matches: Element[];
    try {
      matches = [...document.querySelectorAll(target)];
    } catch {
      throw new Error(`${target} is neither a ref nor a valid CSS selector`);
    }
    if (!matches.length) throw new Error(`nothing matches ${target}`);
    return matches.find(visible) ?? matches[0];
  }

  // Fields that were filled with something that shouldn't be read back.
  const secrets = new WeakSet<Element>();
  const markSecret = () => {
    let element = document.activeElement;
    while (element) {
      secrets.add(element);
      element = chrome.dom.openOrClosedShadowRoot(element as HTMLElement)?.activeElement ?? null;
    }
  };

  const visible = (element: Element) =>
    element.checkVisibility({ visibilityProperty: true, opacityProperty: false });

  const squash = (text: string | null | undefined) =>
    (text ?? "").replace(/\s+/g, " ").trim();

  const ROLES: Record<string, string> = {
    A: "link",
    OPTION: "option",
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
    file: "file input",
  };
  const INTERACTIVE = new Set(
    "button link textbox combobox checkbox radio slider switch tab menuitem searchbox".split(" "),
  ).add("file input");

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

  /**
   * The page as an indented outline, with a ref for anything you can act on. With
   * `find`, only the lines around some text.
   */
  function snapshot({ target, find: wanted }: Target & { find?: string } = {}): string {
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
        const secret = secrets.has(node);
        if (!name && leaf && !secret && role !== "textbox") name = squash((node as HTMLElement).innerText);

        let line = `${indent}- ${role}`;
        if (name) line += ` ${quote(name)}`;
        if (interactive) line += ` [${ref(node)}]`;
        if (
          node instanceof HTMLInputElement ||
          node instanceof HTMLTextAreaElement ||
          node instanceof HTMLSelectElement
        ) {
          if (node.type === "password" || secret) line += node.value ? " (filled)" : "";
          else if (role === "checkbox" || role === "radio")
            line += (node as HTMLInputElement).checked ? " (checked)" : "";
          else if (node instanceof HTMLSelectElement)
            line += ` value=${quote(squash(node.selectedOptions[0]?.label))} options=${quote([...node.options].map((option) => squash(option.label)).join(" | "))}`;
          else if (node.value) line += ` value=${quote(node.value)}`;
        } else if (secret) line += " (filled)";
        if ((node as HTMLButtonElement).disabled || node.getAttribute("aria-disabled") === "true")
          line += " (disabled)";
        lines.push(line);
        // Form fields' children only repeat their value.
        if (secret || node instanceof HTMLTextAreaElement || (leaf && role !== "textbox")) return;
        childDepth++;
      }
      const root = chrome.dom.openOrClosedShadowRoot(node as HTMLElement);
      for (const child of (root ?? node).childNodes) walk(child, childDepth);
    }

    walk(target ? find({ target }) : document.body, 0);
    if (!wanted) return lines.join("\n");

    const keep = new Set<number>();
    lines.forEach((line, i) => {
      if (line.toLowerCase().includes(wanted.toLowerCase()))
        for (let near = i - 2; near <= i + 2; near++) keep.add(near);
    });
    if (!keep.size) throw new Error(`${JSON.stringify(wanted)} isn't on the page`);
    return lines
      .flatMap((line, i) => (keep.has(i) ? [line] : keep.has(i - 1) ? ["…"] : []))
      .join("\n");
  }

  function text(target: Target = {}): string {
    const element = target.target ? find(target) : document.body;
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

  /**
   * Selects a field's current content, so that typing replaces it. Says whether
   * there was any.
   */
  function selectContent(target: Target): boolean {
    const element = find(target);
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      element.select();
      return element.value !== "";
    }
    getSelection()?.selectAllChildren(element);
    return element.textContent !== "";
  }

  /**
   * Focuses a drop-down and says how many options to move by. Setting the value
   * from here would fire events that the page can tell from a user's.
   */
  function selectSteps({ target, option }: Target & { option: string }): number {
    const element = find({ target });
    if (!(element instanceof HTMLSelectElement))
      throw new Error("not a <select>; click it and then the option instead");
    if (element.multiple) throw new Error("multiple-choice lists aren't supported; click the options");
    const usable = [...element.options].filter(
      (option) => !option.disabled && !(option.parentElement as HTMLOptGroupElement).disabled,
    );
    const wanted =
      usable.find(({ label }) => squash(label) === squash(option)) ??
      usable.find(({ value }) => value === option);
    if (!wanted) throw new Error(`no option ${JSON.stringify(option)}`);
    element.focus();
    const from = usable.indexOf(element.selectedOptions[0]);
    return usable.indexOf(wanted) - from;
  }

  /**
   * Where a file input is, as child indexes from the top of the document. The
   * debugger can follow them without us marking the element.
   */
  function filePath(target: Target): (number | "shadow")[] {
    let element = find(target);
    if (element instanceof HTMLLabelElement && element.control) element = element.control;
    if (!(element instanceof HTMLInputElement) || element.type !== "file")
      throw new Error("not a file input");
    const path: (number | "shadow")[] = [];
    for (let node: Element = element; ; ) {
      const parent = node.parentNode as ParentNode & Node;
      path.unshift([...parent.children].indexOf(node));
      if (parent === document) return path;
      if (parent instanceof ShadowRoot) {
        path.unshift("shadow");
        node = parent.host;
      } else node = parent as Element;
    }
  }

  type Condition = { selector?: string; text?: string; url?: string; gone?: boolean; timeout?: number };

  /**
   * Whatever takes time, tied to the run it's for: once that's over, all of it
   * throws. A tab can outlive its runs, so nothing else would stop them.
   */
  function tiedTo(
    signal: AbortSignal,
    who?: { run: string; live: boolean },
    unfinished = new Set<Error>(),
  ) {
    // Errors are made before any waiting, while the stack still says who called.

    const sleep = (ms: number) =>
      unlessAborted(signal, new Promise<void>((resolve) => setTimeout(resolve, ms)));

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
      const late = new DOMException(waitTimeout(condition), "TimeoutError");
      const deadline = Date.now() + timeout;
      while (!met()) {
        const left = deadline - Date.now();
        if (left <= 0) throw late;
        await sleep(Math.min(left, 100));
      }
    }

    // Real input has to come from the debugger, which only the background has.
    const ask = (op: string) => async (args: object) => {
      signal.throwIfAborted();
      const failure = new Error();
      const reply = await unlessAborted(signal, chrome.runtime.sendMessage({ op, args, who }));
      if (reply.error) throw Object.assign(failure, { message: reply.error });
      return reply.value;
    };
    // There's only one mouse and one keyboard, so two at once can only be a mistake.
    const act = (op: string) => async (args: object) => {
      for (const forgotten of unfinished) throw forgotten;
      const forgotten = new Error(`zaty.${op} needs an await in front of it`);
      unfinished.add(forgotten);
      return ask(op)(args).finally(() => unfinished.delete(forgotten));
    };

    /**
     * What an action's `@network` line asks for, from the start of the recording
     * and without end.
     */
    async function* network() {
      for (let after = 0; ; ) {
        const { entries, last } = await ask("network")({ after });
        yield* entries;
        after = last;
      }
    }

    /**
     * The elements that match, now and as they appear, without end. The key says
     * which are the same: pages often replace an element with a copy. One without
     * a key yet is left for later.
     */
    async function* added(selector: string, key: (element: Element) => unknown) {
      if (typeof key !== "function")
        throw new Error("zaty.added needs a key, such as (el) => el.dataset.id");
      const seen = new Set<unknown>();
      for (;;) {
        for (const element of document.querySelectorAll(selector)) {
          const id = key(element);
          if (!id || seen.has(id)) continue;
          seen.add(id);
          yield element;
        }
        await sleep(100);
      }
    }

    return {
      sleep,
      wait,
      network,
      added,
      click: act("click"),
      hover: act("hover"),
      type: act("type"),
      press: act("press"),
      select: act("select"),
      scroll: act("scroll"),
    };
  }

  /** An error in one line, with the line of the plugin it comes from. */
  function explain(error: any): string {
    const [, name, line] = /\/plugins\/([\w-]+)\.js:(\d+)/.exec(error?.stack) ?? [];
    const text = String(error).replace(/^Error: /, "");
    return name ? `${name}.js:${Number(line) - 1}: ${text}` : text; // plugins are wrapped in a line
  }

  /** What a plugin logs, as text. It mustn't run any of the page's code. */
  function show(value: unknown): string {
    if (typeof value === "string") return value;
    if (value instanceof Error) return explain(value);
    if (value instanceof Element)
      return `<${[value.localName, ...[...value.attributes].map((a) => `${a.name}="${a.value}"`)].join(" ")}>`;
    try {
      return JSON.stringify(value) ?? String(value);
    } catch {
      return String(value);
    }
  }

  // Where plugins put themselves, and what went wrong if they couldn't.
  scope.zatyPlugins = {};
  /** What anything that an action leaves behind fails with. */
  const over = new Error("the action is over");
  /** The actions that are running, for errors that nothing in them catches. */
  const runs = new Set<{ plugin: string; fail: (error: unknown) => void }>();
  addEventListener("error", ({ filename, lineno, error }) => {
    const [, name] = filename.match(/^chrome-extension:.*\/plugins\/([\w-]+)\.js$/) ?? [];
    if (name && error instanceof SyntaxError && !/\n +at /.test(error.stack ?? "")) // so it's the file's
      scope.zatyPlugins[name] = `${name}.js:${lineno - 1}: ${error}`;
    else uncaught(error);
  });
  addEventListener("unhandledrejection", ({ reason }) => uncaught(reason));

  /** Ends the action it comes from, like it would end a program. */
  function uncaught(error: any) {
    if (error === over) return;
    const culprits = [...runs].filter(({ plugin }) => error?.stack?.includes(`/plugins/${plugin}.js:`));
    for (const run of culprits.length ? culprits : runs) run.fail(error);
  }

  scope.zaty = {
    find,
    snapshot,
    text,
    locate,
    markSecret,
    selectContent,
    selectSteps,
    filePath,
    tiedTo,
    explain,
    show,
    over,
    runs,
    ...tiedTo(new AbortController().signal),
  };
});
