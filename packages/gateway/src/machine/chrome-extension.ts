import { createHash } from "node:crypto";

declare const chrome: any;

const CHROME_EXTENSION_KEY = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEArpHopD8/76WIe+6oWGqlLQGPENc+ozeyWrBmQV8JoW1srDp4WslawfuShMRVlxKpbpPIF12Ujz7aXE33D2WrOLVQok/xWnw797y9bXGDcBmGXJ9aWEeAolnyHl4FuN+sxaLQ2zMbgqHIr1HSZKG9DRhYRTuuI/174OIU4blKUcjNdSifDJsk07WJbiMjh9lmiAPuYasgNU7yQGCCajndazOAdL2RrTwISO34QmgFOgkbEjKrKnG/+t91mDnwRRaz5zcNLibydIfndb8lIw5ylpTMteMZTboScMbv3ap+deZBu/Xi5stiEbcXuK07u/rlBPy56EOzOV4JHn3Mrh9CXwIDAQAB";
export const CHROME_EXTENSION_ID = "bgoloklnklafbmglpamkemgljkblkgdn";
export const CHROME_HOST_NAME = "com.tron.chrome_bridge";

type Viewport = { documentId: string; url: string; innerWidth: number; innerHeight: number };

async function page(operation: string, ref: string, text: string, timeout: number, generation: string, viewport?: Viewport): Promise<{ ok?: unknown; error?: string }> {
  const work = async (): Promise<unknown> => {
  const scope = globalThis as any, doc = scope.document;
  const recordHit = (element: any) => {
    scope.__tronHit?.();
    const record = (event: any) => {
      scope.__tronHit?.();
      void chrome.runtime.sendMessage({ hit: { trusted: event.isTrusted === true, target: event.target === element || element.contains(event.target) } });
    };
    scope.addEventListener("pointerdown", record, true);
    scope.__tronHit = () => { scope.removeEventListener("pointerdown", record, true); scope.__tronHit = undefined; };
  };
  const choiceState = (element: any): boolean | "mixed" | null | undefined => {
    if (element.tagName === "INPUT" && ["checkbox", "radio"].includes(element.type)) return element.indeterminate ? "mixed" : element.checked;
    if (!["checkbox", "radio"].includes(element.getAttribute("role"))) return undefined;
    const state = element.getAttribute("aria-checked");
    return state === "mixed" ? "mixed" : state === "true" || state === "false" ? state === "true" : null;
  };
  const choiceName = (element: any) => {
    const visible = (node: any) => node?.getClientRects().length ? node.innerText : "";
    const ids = element.getAttribute("aria-labelledby")?.trim().split(/\s+/u) ?? [];
    const parts = ids.map((id: string) => visible(doc.getElementById(id)));
    const labels = Array.from(element.labels ?? [], visible);
    const name = [parts.every(Boolean) && parts.join(" "), element.getAttribute("aria-label"), labels.join(" "), element.innerText, element.getAttribute("title")]
      .map(value => String(value || "").replace(/\s+/gu, " ").trim()).find(value => value && !/^(true|false|on|off)$/iu.test(value));
    return name && name.length <= 512 ? name : "";
  };
  const describe = (element: any) => {
    const tag = String(element.tagName).toLowerCase(), type = String(element.type ?? "").toLowerCase(), checked = choiceState(element);
    return {
      ...(checked !== undefined ? { checked } : {}),
      label: checked !== undefined ? choiceName(element) : String(element.getAttribute("aria-label") || element.innerText || (tag === "input" && type !== "password" ? element.value : "") || element.getAttribute("placeholder")
        || element.getAttribute("title") || element.getAttribute("alt") || "").replace(/\s+/gu, " ").trim().slice(0, 100),
      tag, type, role: element.getAttribute("role") ?? "", form: element.closest("form") !== null,
      search: type === "search" || element.closest("[role=search],form[role=search]") !== null,
      contentEditable: element.isContentEditable === true, password: type === "password", frame: tag === "iframe" || tag === "frame",
      editable: element.isContentEditable === true || tag === "textarea"
        || (tag === "input" && !["button", "submit", "checkbox", "radio", "file", "image", "reset", "range", "color", "hidden"].includes(type)),
    };
  };
  const panel = (anchor: any, target: ReturnType<typeof describe>) => {
    if (target.editable || target.password || target.frame) return;
    const rect = anchor.getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    if (!(x >= 0 && y >= 0 && x < scope.innerWidth && y < scope.innerHeight)) return;
    let box = anchor.parentElement;
    while (box && box !== doc.scrollingElement && (box.scrollHeight <= box.clientHeight || !/^(auto|scroll)$/u.test(scope.getComputedStyle(box).overflowY))) box = box.parentElement;
    if (!box || box === doc.scrollingElement || box === doc.body || box === doc.documentElement || scope.getComputedStyle(box).scrollSnapType !== "none") return;
    const bounds = box.getBoundingClientRect();
    const height = Math.min(box.clientHeight, Math.min(scope.innerHeight, bounds.bottom) - Math.max(0, bounds.top));
    if (!(height > 0 && x >= bounds.left && x < bounds.right && y >= bounds.top && y < bounds.bottom) || !anchor.contains(doc.elementFromPoint(x, y))) return;
    const state = JSON.stringify([scope.location.href, scope.innerWidth, scope.innerHeight, target, rect, bounds,
      box.scrollTop, box.scrollLeft, box.clientHeight, box.scrollHeight]);
    return { box, state, height };
  };
  const referenced = (scrolled = false) => {
    if (!generation || scope.__tron?.generation !== generation) throw new Error("stale_ref: this document has no snapshot");
    const entry = scope.__tron[Number(ref.slice(1))];
    if (!/^e\d+$/u.test(ref) || !entry?.element) throw new Error("stale_ref: ref absent from the current snapshot");
    if (!entry.element.isConnected) throw new Error(scrolled ? "stale_ref: element detached during positioning" : "stale_ref: snapshot element detached");
    if (entry.checked !== choiceState(entry.element)) {
      const radio = entry.element.type === "radio" || entry.element.getAttribute("role") === "radio";
      throw new Error(`stale_ref: ${radio ? "radio" : "checkbox"} state changed since the snapshot`);
    }
    return entry.element;
  };
  if (operation === "read") return { title: doc.title, url: scope.location.href, text: String(doc.body?.innerText ?? "").slice(0, 60_000) };
  const selector = "a[href],button,input:not([type=hidden]),textarea,select,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[role=textbox],[role=combobox],[contenteditable=''],[contenteditable=true]";
  if (operation === "snapshot") {
    const elements = [...doc.querySelectorAll(selector)].filter((element: any) => {
      const rect = element.getBoundingClientRect(), style = scope.getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
    }).slice(0, 300);
    scope.__tron?.scroll?.observer.disconnect();
    scope.__tron = Object.assign([], { generation });
    return { title: doc.title, url: scope.location.href, elements: elements.map((element, index) => {
      const target = describe(element), observed = panel(element, target);
      const { label, tag, type, role, checked } = target;
      scope.__tron.push({ element, checked, panel: observed });
      const value = checked === undefined && (tag === "input" || tag === "textarea") && type !== "password" ? String(element.value).slice(0, 100) : "";
      return { ref: `e${index}`, role: role || tag, ...(type && tag !== "a" ? { type } : {}), name: label, ...(observed ? { scrollable: true } : {}), ...(checked !== undefined ? { checked, focused: doc.activeElement === element && doc.hasFocus() } : {}), ...(value ? { value } : {}) };
    }) };
  }
  if (operation === "findText" || operation === "textPoint" || operation === "armText") {
    if (!doc.hasFocus() || doc.visibilityState !== "visible" || viewport?.url !== scope.location.href || viewport?.innerWidth !== scope.innerWidth || viewport?.innerHeight !== scope.innerHeight) {
      throw new Error("Exact text needs the same focused viewport");
    }
    const normalize = (value: string) => value.replace(/\s+/gu, " ").trim();
    const old = scope.__tronText;
    if (operation !== "textPoint") scope.__tronText = undefined;
    const walker = doc.createTreeWalker(doc.body, 4);
    const matches = [];
    const visible = (element: any) => {
      const style = scope.getComputedStyle(element);
      if (style.visibility !== "visible" || !/^rgb\(\d+, \d+, \d+\)$/u.test(style.webkitTextFillColor)) return false;
      for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
        const css = scope.getComputedStyle(ancestor);
        if (css.opacity !== "1" || css.filter !== "none" || css.maskImage !== "none" || css.mixBlendMode !== "normal") return false;
      }
      return true;
    };
    let count = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (++count > 20_000) throw new Error("Too much page text to verify a unique target");
      const parent = node.parentElement;
      if (normalize(node.data) !== text || !parent || !visible(parent)) continue;
      const range = doc.createRange();
      range.selectNodeContents(node);
      const rects = [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0
        && rect.left < scope.innerWidth && rect.top < scope.innerHeight);
      if (rects.length) matches.push({ node, parent, rects });
      if (matches.length > 1) break;
    }
    if (matches.length !== 1) throw new Error(matches.length ? "Exact visible text is ambiguous" : "Exact text is not visible in this document");
    const { node, parent, rects } = matches[0]!;
    const rect = rects[0]!, x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    const hit = doc.elementFromPoint(x, y);
    const blocked = parent.closest(`${selector},a,label,form,iframe,[inert],[aria-disabled=true]`);
    const reason = blocked ? "semantic or form ancestor" : normalize(parent.innerText ?? "") !== text || rects.length !== 1 ? "not a standalone text run"
      : hit !== parent || x < 0 || y < 0 || x >= scope.innerWidth || y >= scope.innerHeight ? "not an unobstructed hit"
      : scope.getComputedStyle(parent).cursor !== "pointer" ? "no pointer affordance" : null;
    const state = JSON.stringify([text, rect]);
    if (operation === "findText") {
      if (!reason) scope.__tronText = { node, parent, state, generation };
      return { tag: String(parent.tagName).toLowerCase(), role: parent.getAttribute("role"), reason };
    }
    if (reason || !generation || old?.generation !== generation || old.node !== node || old?.parent !== parent || old?.state !== state) throw new Error("The observed text target changed; nothing was sent");
    if (operation === "armText") recordHit(parent);
    return { target: describe(parent), title: doc.title, x, y, innerHeight: scope.innerHeight };
  }
  if (operation === "scrollPlan" || operation === "scroll") {
    const anchor = referenced(), target = describe(anchor), current = panel(anchor, target);
    const refs = scope.__tron, observed = refs[Number(ref.slice(1))].panel;
    if (!observed) throw new Error("This ref was not visible inside a supported scrolling panel");
    if (current?.box !== observed.box || current?.state !== observed.state) throw new Error("Scroll target changed since snapshot; nothing sent");
    const { box, height } = observed;
    if (!doc.hasFocus() || doc.visibilityState !== "visible" || viewport?.url !== scope.location.href || viewport?.innerWidth !== scope.innerWidth || viewport?.innerHeight !== scope.innerHeight) {
      throw new Error("Scroll needs the same focused viewport; nothing sent");
    }
    const top = box.scrollTop, remaining = text === "down" ? box.scrollHeight - box.clientHeight - top : top;
    const distance = Math.floor(Math.min(remaining, height * 0.75, 480));
    if ((text !== "up" && text !== "down") || !(distance > 0)) throw new Error("No scroll space in that direction; nothing sent");
    const plan = refs.scroll;
    if (operation === "scrollPlan") {
      plan?.observer.disconnect();
      const observer = new scope.MutationObserver(() => { observer.disconnect(); delete refs.scroll; });
      observer.observe(box, { subtree: true, childList: true, characterData: true, attributes: true });
      refs.scroll = { anchor, direction: text, observer };
      return { title: doc.title, label: target.label || target.role || target.tag, distance };
    }
    scope.__tron = undefined;
    const pending = plan?.observer.takeRecords().length;
    plan?.observer.disconnect();
    if (!plan || plan.anchor !== anchor || plan.direction !== text || pending) throw new Error("Scroll target changed during approval; nothing sent");
    const delta = text === "down" ? distance : -distance;
    box.scrollBy({ top: delta, behavior: "instant" });
    const moved = box.scrollTop - top;
    if (!moved) throw new Error("No immediate movement observed; do not repeat. Take a new snapshot.");
    if (Math.abs(moved - delta) > 1 || moved * delta <= 0) throw new Error("Unexpected panel movement; observe again. Do not replay.");
    return { moved };
  }
  const nativeField = (field: any) => field.tagName === "INPUT" || field.tagName === "TEXTAREA";
  const independent = (field: any) => {
    if (nativeField(field)) {
      const target = describe(field);
      return target.editable && !target.password && !field.disabled && !field.readOnly;
    }
    if (!field.isContentEditable || field.parentElement?.isContentEditable || field === doc.body || field === doc.documentElement) return false;
    const nodes = field.childNodes;
    return nodes.length === 0 || (nodes.length === 1 && (nodes[0].nodeType === 3 || nodes[0].nodeName === "BR"));
  };
  if (operation === "point") {
    const element = referenced();
    element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const rect = element.getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    const top = doc.elementFromPoint(x, y);
    referenced(true);
    if (!top || !(top === element || element.contains(top))) throw new Error(`covered: <${top ? String(top.tagName).toLowerCase() : "nothing"}> is over the target; take a new snapshot`);
    recordHit(element);
    return { target: describe(element), independent: independent(element), x, y, innerHeight: scope.innerHeight };
  }
  if (operation === "focus" || operation === "selected" || operation === "value") {
    const field = referenced();
    if (!independent(field)) throw new Error("The target is not an independent text field");
    const focused = doc.hasFocus() && doc.activeElement === field;
    const native = nativeField(field);
    if (operation === "focus") {
      if (focused) {
        if (native) field.select();
        else scope.getSelection()?.selectAllChildren(field);
      }
      return { focused };
    }
    if (!focused) throw new Error("The requested field is no longer focused");
    if (operation === "value") return { value: String(native ? field.value : field.innerText).slice(0, 4000) };
    if (native) return { selected: field.selectionStart === null || (field.selectionStart === 0 && field.selectionEnd === field.value.length) };
    const selection = scope.getSelection();
    if (selection?.rangeCount !== 1) return { selected: false };
    const range = selection.getRangeAt(0);
    return { selected: range.startContainer === field && range.startOffset === 0 && range.endContainer === field && range.endOffset === field.childNodes.length };
  }
  if (operation === "active" || operation === "verifyActive") {
    let active = doc.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    const target = active && active !== doc.body ? describe(active) : null;
    if (operation === "active") scope.__tronChoice = target?.checked !== undefined ? active : undefined;
    else if (target?.checked !== undefined && (scope.__tronChoice !== active || !doc.hasFocus())) throw new Error("Choice focus changed; nothing sent");
    return { target, url: scope.location.href, title: doc.title };
  }
  const deadline = Date.now() + timeout;
  for (;;) {
    const found = doc.readyState === "complete" && (!text || String(doc.body?.innerText ?? "").includes(text));
    if (found || Date.now() >= deadline) return { found, title: doc.title, url: scope.location.href };
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  };
  try { return { ok: await work() }; }
  catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
}

function serviceWorker(pageFunction: typeof page, build: string): void {
  const GROUP = "Tron";
  const hits = new Map<number, { trusted: boolean; target: boolean }>();
  const loads = new Map<number, () => void>();
  const worker = crypto.randomUUID();
  let retired: string | undefined;
  let port: any;

  const group = async () => {
    const groups = await chrome.tabGroups.query({ title: GROUP });
    if (groups.length > 1) throw new Error("Multiple Tron groups found; cannot choose a tab group safely");
    if (groups.length && groups[0].color !== "purple") throw new Error("The Tron group is not purple");
    return groups[0];
  };
  const owned = async (id: unknown) => {
    if (typeof id !== "number" || !Number.isInteger(id)) throw new Error("A Tron tab id is required; list tabs or open one");
    const [tab, tron] = await Promise.all([chrome.tabs.get(id), group()]);
    if (!tron || tab.groupId !== tron.id) throw new Error(`Tab ${id} is not in the Tron tab group`);
    return tab;
  };
  const view = (tab: any) => ({ tab: tab.id, title: tab.title, url: tab.url, active: tab.active });
  const web = (value: unknown) => {
    const url = new URL(String(value));
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Only http and https pages can be opened");
    return url.href;
  };
  const loaded = (id: number) => new Promise<void>((resolve) => {
    const timer = setTimeout(() => { loads.delete(id); resolve(); }, 20_000);
    loads.set(id, () => { clearTimeout(timer); loads.delete(id); resolve(); });
  });
  const inject = async (tab: any, func: unknown, args: unknown[] = [], documentId?: string) => {
    try { return await chrome.scripting.executeScript({ target: { tabId: tab.id, ...(documentId ? { documentIds: [documentId] } : {}) }, world: "ISOLATED", func, args }); }
    catch (error) {
      const message = String(error).replace(/^Error: /u, "");
      if (message === "Cannot access a chrome:// URL" || message === "The extensions gallery cannot be scripted." || message === "The New Tab Page cannot be scripted.") {
        throw new Error("Chrome protects this document from scripts. Do not request broader access.");
      }
      const target = /^Cannot access contents of url "([^"]+)"\. Extension manifest must request permission to access this host\.$/u.exec(message)?.[1];
      if (target || message === "Cannot access contents of the page. Extension manifest must request permission to access the respective host.") {
        const fresh = await owned(tab.id).catch(() => undefined);
        if (!fresh || fresh.url !== tab.url || [tab, fresh].some(t => t.status !== "complete" || t.pendingUrl || t.discarded)) {
          throw new Error("The tab changed or was not ready. List tabs before proceeding. Do not replay input.");
        }
        if (target?.startsWith("chrome-error://")) throw new Error("Chrome reported an error page. Stop; do not request broader access.");
        if (target && target !== tab.url) throw new Error("Chrome named a different URL than the listed tab. List tabs before proceeding. Do not replay input.");
        let granted: boolean | undefined;
        try {
          const url = new URL(web(tab.url));
          granted = await chrome.permissions.contains({ origins: [`${url.protocol}//${url.hostname}/*`] });
        } catch {}
        if (granted !== undefined) {
          const evidence = target ? "Chrome named the listed URL" : "Chrome did not identify the refused URL";
          const access = granted ? "host permission is present for the listed site. Stop; do not request broader access." : "host permission is absent for the listed site. Check Site access in Chrome.";
          throw new Error(`${evidence}; ${access}`);
        }
      }
      throw new Error("Chrome could not inspect this document. Check whether the page changed or is restricted. Do not replay input.");
    }
  };
  type Lookup = { generation: string; pin?: string };
  let snapshot: Lookup | undefined;
  const run = async (tab: any, operation: string, args: any, viewport?: Viewport, lookup: Lookup | undefined = snapshot) => {
    const [result] = await inject(tab, pageFunction,
      [operation, String(args.ref ?? ""), String(args.text ?? ""), Math.min(Number(args.timeoutMs) || 10_000, 20_000), lookup?.generation ?? "", ...(viewport ? [viewport] : [])], viewport?.documentId);
    const outcome = result?.result;
    if (!outcome) throw new Error("The page could not be read; it may be loading or restricted");
    if (typeof outcome.error === "string") throw new Error(outcome.error);
    if (operation === "snapshot" && lookup) lookup.pin = result.documentId;
    return outcome.ok;
  };
  const placement = async (tab: any, focus = false) => {
    await chrome.tabs.update(tab.id, { active: true });
    if ((await chrome.windows.get(tab.windowId)).state === "minimized") await chrome.windows.update(tab.windowId, { state: "normal" });
    if (focus && (await chrome.windows.getLastFocused()).id !== tab.windowId) await chrome.windows.update(tab.windowId, { focused: true });
    const [window, last, zoom] = await Promise.all([chrome.windows.get(tab.windowId), chrome.windows.getLastFocused(), chrome.tabs.getZoom(tab.id)]);
    return { window: { left: window.left, top: window.top, width: window.width, height: window.height }, title: (await chrome.tabs.get(tab.id)).title, url: tab.url,
      zoom, keyWindow: last.id === tab.windowId };
  };

  const ready = async (id: unknown) => {
    const tab = await owned(id);
    if (tab.id !== id || ![tab.id, tab.windowId, tab.groupId].every(n => Number.isInteger(n) && n >= 0)
      || tab.active !== true || tab.status !== "complete" || tab.pendingUrl || tab.discarded || tab.splitViewId >= 0) throw new Error("The Tron tab is not active and ready");
    return tab;
  };
  const offer = async (id: unknown) => {
    const tab = await ready(id);
    const frames = await inject(tab, () => (globalThis as any).location.href);
    const frame = frames[0];
    if (frames.length !== 1 || frame?.frameId !== 0 || typeof frame.documentId !== "string" || !frame.documentId || frame.result !== tab.url) {
      throw new Error("The Tron page changed while checking the offer");
    }
    return { tab: tab.id, groupId: tab.groupId, windowId: tab.windowId, documentId: frame.documentId, origin: new URL(web(tab.url)).origin };
  };
  const offered = (pin: any, current: Awaited<ReturnType<typeof offer>>) => {
    if (current.windowId !== pin.windowId || current.groupId !== pin.groupId || current.documentId !== pin.documentId || current.origin !== pin.origin) {
      throw new Error("The offered Tron page changed; request a new hand-off");
    }
  };
  const binding = async (id: unknown) => {
    const tab = await ready(id);
    const [window, zoom, frames] = await Promise.all([
      chrome.windows.get(tab.windowId), chrome.tabs.getZoom(tab.id),
      inject(tab, () => {
        const scope = globalThis as any, doc = scope.document;
        if (!doc.hasFocus() || doc.visibilityState !== "visible") return null;
        return { url: scope.location.href, innerWidth: scope.innerWidth, innerHeight: scope.innerHeight };
      }),
    ]);
    const { left, top, width, height } = window;
    const frame = frames[0], page = frame?.result;
    if (window.id !== tab.windowId || window.focused !== true || window.state === "minimized" || frames.length !== 1 || frame?.frameId !== 0
      || typeof frame.documentId !== "string" || !frame.documentId || !page || page.url !== tab.url
      || ![left, top].every(Number.isFinite) || ![width, height, zoom, page.innerWidth, page.innerHeight].every(n => Number.isFinite(n) && n > 0)) {
      throw new Error("The Tron page is not focused or its binding is incomplete");
    }
    return { tab: tab.id, windowId: tab.windowId, groupId: tab.groupId, documentId: frame.documentId, url: web(tab.url),
      window: { left, top, width, height }, zoom, innerWidth: page.innerWidth, innerHeight: page.innerHeight };
  };

  let textPin: Lookup | undefined;
  const findPoint = async (tab: number, text: string, operation: string) => {
    const lookup: Lookup | undefined = operation === "findText" ? { generation: crypto.randomUUID() } : textPin;
    if (!lookup) throw new Error("The observed text viewport changed; nothing was sent");
    textPin = operation === "armText" ? undefined : lookup;
    const current = await binding(tab), pin = JSON.stringify(current);
    if (operation === "armText") hits.delete(tab);
    if (operation !== "findText" && lookup.pin !== pin) throw new Error("The observed text viewport changed; nothing was sent");
    const result = await run(await ready(tab), operation, { text }, current, lookup);
    if (operation === "findText" && result.reason === null) lookup.pin = pin;
    return { ...result, ...current, pin };
  };
  const operations: Record<string, (args: any) => Promise<unknown>> = {
    offer: ({ tab }) => offer(tab),
    binding: async ({ tab }) => {
      const before = await binding(tab), after = await binding(tab);
      if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error("The Tron page changed while checking its binding");
      return after;
    },
    tabs: async () => {
      const tron = await group();
      return tron ? (await chrome.tabs.query({ groupId: tron.id })).map(view) : [];
    },
    open: async (args) => {
      const url = web(args.url);
      let id: number, done: Promise<void>;
      if (args.tab !== undefined) {
        id = (await owned(args.tab)).id; done = loaded(id);
        await chrome.tabs.update(id, { url, active: true });
      } else {
        const tron = await group();
        if (tron) {
          const tab = await chrome.tabs.create({ windowId: tron.windowId, url, active: true });
          id = tab.id; done = loaded(id);
          await chrome.tabs.group({ tabIds: [id], groupId: tron.id });
        } else {
          const window = await chrome.windows.create({ url, focused: false, width: 1280, height: 900 });
          id = window.tabs[0].id; done = loaded(id);
          const created = await chrome.tabs.group({ tabIds: [id], createProperties: { windowId: window.id } });
          await chrome.tabGroups.update(created, { title: GROUP, color: "purple" });
        }
      }
      await done;
      return view(await chrome.tabs.get(id));
    },
    read: async (args) => run(await owned(args.tab), "read", args),
    snapshot: async (args) => {
      const lookup = { generation: crypto.randomUUID() };
      snapshot = lookup;
      return run(await owned(args.tab), "snapshot", args, undefined, lookup);
    },
    wait: async (args) => run(await owned(args.tab), "wait", args),
    selected: async (args) => run(await owned(args.tab), "selected", args),
    value: async (args) => run(await owned(args.tab), "value", args),
    scrollPlan: async ({ tab, ref, direction }) => {
      const pin = await binding(tab);
      if (!snapshot || pin.documentId !== snapshot.pin) throw new Error("Scroll needs a snapshot of this document");
      delete snapshot.pin;
      const plan = await run(await ready(tab), "scrollPlan", { ref, text: direction }, pin);
      return { ...plan, pin: JSON.stringify(pin), url: pin.url };
    },
    scroll: async ({ tab, ref, direction, pin }) => {
      const current = await binding(tab);
      if (pin !== JSON.stringify(current)) throw new Error("The approved scroll viewport changed; nothing sent");
      const result = await run(await ready(tab), "scroll", { ref, text: direction }, current);
      const after = await binding(tab).catch(() => undefined);
      if (pin !== JSON.stringify(after)) throw new Error("Page changed after scroll; effect unknown. Do not replay.");
      return result;
    },
    findText: ({ tab, text }) => findPoint(tab, text, "findText"),
    textPoint: ({ tab, text, arm }) => findPoint(tab, text, arm ? "armText" : "textPoint"),
    point: async (args) => {
      const tab = await owned(args.tab), where = await placement(tab);
      hits.delete(tab.id);
      return { ...where, ...(await run(tab, "point", args) as object) };
    },
    hit: async (args) => {
      const tab = await owned(args.tab);
      for (let attempt = 0; attempt < 10 && !hits.has(tab.id); attempt++) await new Promise((resolve) => setTimeout(resolve, 100));
      const hit = hits.get(tab.id) ?? null;
      hits.delete(tab.id);
      return { hit };
    },
    focus: async (args) => { const tab = await owned(args.tab), where = await placement(tab, true); return { ...where, ...(await run(tab, "focus", args) as object) }; },
    prepare: async (pin) => {
      const { tab: id, windowId } = pin;
      offered(pin, await offer(id));
      if ((await chrome.windows.get(windowId)).focused !== true) await chrome.windows.update(windowId, { focused: true });
      for (let attempt = 0; attempt < 20; attempt++) {
        const bound = await binding(id).catch(() => undefined);
        if (bound) {
          offered(pin, { ...bound, origin: new URL(bound.url).origin });
          return bound;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("The Tron window did not become focused; nothing was sent");
    },
    active: async (args) => { const tab = await owned(args.tab), where = await placement(tab, true); return { ...where, ...(await run(tab, args.verify ? "verifyActive" : "active", args) as object) }; },
    screenshot: async (args) => {
      const tab = await owned(args.tab);
      await placement(tab);
      const showing = async () => (await chrome.tabs.query({ windowId: tab.windowId, active: true }))[0]?.id === tab.id;
      if (!await showing()) throw new Error("Another tab became active before the screenshot; nothing was captured");
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 70 });
      if (!await showing()) throw new Error("Another tab became active during the screenshot; nothing is returned");
      return { dataUrl };
    },
    peek: async (pin) => {
      const { tab, windowId } = pin;
      offered(pin, await offer(tab));
      if ((await chrome.windows.get(windowId)).state === "minimized") throw new Error("The Tron tab is not showing alone; nothing was captured");
      const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: "jpeg", quality: 70 });
      const [active] = await chrome.tabs.query({ windowId, active: true });
      if (active?.id !== tab || active.splitViewId >= 0) throw new Error("Another tab became active during the capture; nothing is returned");
      offered(pin, await offer(tab));
      return { dataUrl };
    },
    close: async (args) => { await chrome.tabs.remove((await owned(args.tab)).id); return { closed: args.tab }; },
  };

  const handle = async (origin: any, message: any) => {
    if (port !== origin) return;
    if (message?.op === "reload") { chrome.runtime.reload(); return; }
    const id = message?.id;
    if (id === "version" && message.op === "version") {
      origin.postMessage({ id, ok: true, result: chrome.runtime.getManifest().version, build, worker, retired });
      return;
    }
    if (typeof id !== "string") return;
    let reply;
    try {
      const operation = operations[message.op];
      if (!operation) throw new Error("Unknown Chrome bridge operation");
      reply = { id, ok: true, result: await operation(message.args ?? {}) };
    } catch (error) {
      reply = { id, ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (message.track) retired = id;
    if (port === origin) origin.postMessage(reply);
    else if (message.track) port?.postMessage({ retired });
  };
  const connect = () => {
    if (port) return;
    const origin = chrome.runtime.connectNative("com.tron.chrome_bridge");
    port = origin;
    origin.onMessage.addListener((message: unknown) => { void handle(origin, message); });
    origin.onDisconnect.addListener(() => { void chrome.runtime.lastError; if (port === origin) { port = undefined; snapshot = undefined; textPin = undefined; } });
  };

  chrome.runtime.onMessage.addListener((message: any, sender: any) => {
    if (sender.id === chrome.runtime.id && sender.tab && message?.hit) hits.set(sender.tab.id, message.hit);
  });
  chrome.tabs.onUpdated.addListener((id: number, change: any) => { if (change.status === "complete") loads.get(id)?.(); });
  chrome.alarms.create("tron-reconnect", { periodInMinutes: 0.5 });
  chrome.alarms.onAlarm.addListener(connect);
  chrome.runtime.onStartup.addListener(connect);
  chrome.runtime.onInstalled.addListener(connect);
  connect();
}

export const CHROME_WORKER_BUILD = createHash("sha256").update(serviceWorker.toString()).update(page.toString()).digest("hex");
export const CHROME_VERSION = `1.${parseInt(CHROME_WORKER_BUILD.slice(0, 4), 16)}`;

export function chromeExtensionFiles(): Record<string, string> {
  return {
    "service-worker.js": `(${serviceWorker.toString()})(${page.toString()}, "${CHROME_WORKER_BUILD}");\n`,
    "manifest.json": `${JSON.stringify({
      manifest_version: 3, name: "Tron", version: CHROME_VERSION, key: CHROME_EXTENSION_KEY, minimum_chrome_version: "120",
      description: "Lets Tron read and operate only the tabs in its own Tron tab group, through the Tron app on this Mac.",
      permissions: ["nativeMessaging", "tabs", "tabGroups", "scripting", "alarms"], host_permissions: ["<all_urls>"],
      background: { service_worker: "service-worker.js" },
    }, null, 2)}\n`,
  };
}
