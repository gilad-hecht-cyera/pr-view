const ITEMS = ".card[data-pr], .row[data-pr]";
export const GROUPS = ".board, .row-cards, .deferred-cards, .rows";
const CURSOR = "kb-cursor";
const CURSOR_KEY = "pr-view:cursor";
const CHORD_MS = 900;

const overlapX = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left);
const gapX = (a, b) => Math.round(Math.abs((a.left + a.right) / 2 - (b.left + b.right) / 2));

function compare(a, b) {
  const i = a.findIndex((v, j) => v !== b[j]);
  return i < 0 ? 0 : a[i] - b[i];
}

function best(candidates, score) {
  let winner;
  for (const candidate of candidates) {
    candidate.score = score(candidate.box);
    if (!winner || compare(candidate.score, winner.score) < 0) winner = candidate;
  }
  return winner?.index;
}

/**
 * Picks the item to move to from `from` in direction `dir` ("up", "down", "left", "right").
 * Up and down stay in the column of the current group, then jump to the nearest column of the
 * previous or next group. Left and right stay in the current group.
 * Returns `from` when there is nowhere to go.
 */
export function move(boxes, from, dir) {
  const cur = boxes[from];
  const others = boxes.map((box, index) => ({ box, index })).filter(({ index }) => index !== from);
  const inGroup = others.filter(({ box }) => box.group === cur.group);
  let target;
  if (dir === "down" || dir === "up") {
    const down = dir === "down";
    const column = inGroup.filter(({ box }) => overlapX(box, cur) > 0 && (down ? box.top >= cur.bottom - 1 : box.bottom <= cur.top + 1));
    target = best(column, (box) => [down ? box.top : -box.top]);
    if (target === undefined) {
      const groups = others.map(({ box }) => box.group).filter((g) => (down ? g > cur.group : g < cur.group));
      if (groups.length) {
        const next = down ? Math.min(...groups) : Math.max(...groups);
        const there = others.filter(({ box }) => box.group === next);
        target = best(there, (box) => [gapX(box, cur), down ? box.top : -box.top]);
      }
    }
  } else {
    const right = dir === "right";
    const side = inGroup.filter(({ box }) => (right ? box.left >= cur.right - 1 : box.right <= cur.left + 1));
    target = best(side, (box) => [right ? Math.round(box.left) : -Math.round(box.right), Math.abs(box.top - cur.top)]);
  }
  return target ?? from;
}

export function firstInView(boxes, top, height) {
  const index = boxes.findIndex((box) => box.bottom > top && box.top < height);
  return index < 0 ? 0 : index;
}

const MOVES = {
  j: "down", ArrowDown: "down",
  k: "up", ArrowUp: "up",
  h: "left", ArrowLeft: "left",
  l: "right", ArrowRight: "right",
};

function isTyping(target) {
  return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || target?.isContentEditable;
}

function shown(element) {
  return !element.closest("details:not([open])") && element.getClientRects().length > 0;
}

/**
 * Wires the board's keys. `actions` holds what board.js owns: `refresh` and `toast`.
 * With `keyboard` off (no help dialog on the page) only `r` refreshes.
 */
export function setUpKeys(actions) {
  const help = document.getElementById("keys-dialog");
  const hint = document.getElementById("keys-hint");
  let cursor = null;
  let cursorIndex = 0;
  let chord = null;
  let chordTimer = null;

  const items = () => [...document.querySelectorAll(ITEMS)].filter(shown);
  const groupsOf = (list) => {
    const groups = [...new Set(list.map((item) => item.closest(GROUPS)))];
    return list.map((item) => groups.indexOf(item.closest(GROUPS)));
  };
  const boxes = (list) => {
    const groups = groupsOf(list);
    return list.map((item, i) => {
      const { left, right, top, bottom } = item.getBoundingClientRect();
      return { left, right, top, bottom, group: groups[i] };
    });
  };

  function paintHint() {
    if (!hint) return;
    const parts = [];
    if (cursor) {
      parts.push(["↵", "open"], ["y", "copy #"]);
      if (cursor.querySelector(".copy.jira")) parts.push(["Y", "copy key"]);
      if (cursor.querySelector(".copy.branch")) parts.push(["b", "copy branch"]);
      if (cursor.querySelector("[data-agent-pr]")) parts.push(["s", "agent"]);
      if (cursor.querySelector("[data-defer-pr]")) parts.push(["d", "defer"]);
      if (cursor.querySelector("[data-undefer-pr]")) parts.push(["u", "bring back"]);
    } else {
      parts.push(["j k h l", "move"]);
    }
    parts.push(["?", "keys"]);
    hint.replaceChildren(
      ...parts.flatMap(([key, what], i) => [
        ...(i ? [Object.assign(document.createElement("i"), { textContent: "·" })] : []),
        Object.assign(document.createElement("kbd"), { textContent: key }),
        " " + what,
      ]),
    );
  }

  function select(item, { scroll = true } = {}) {
    cursor?.classList.remove(CURSOR);
    cursor?.removeAttribute("aria-current");
    cursor = item;
    if (item) {
      item.classList.add(CURSOR);
      item.setAttribute("aria-current", "true");
      cursorIndex = Math.max(0, items().indexOf(item));
      sessionStorage.setItem(CURSOR_KEY, item.dataset.pr);
      if (scroll) item.scrollIntoView({ block: "nearest", inline: "nearest" });
    } else {
      sessionStorage.removeItem(CURSOR_KEY);
    }
    paintHint();
  }

  function go(dir) {
    const list = items();
    if (!list.length) return;
    const from = list.indexOf(cursor);
    if (from < 0) {
      const masthead = document.querySelector(".masthead")?.getBoundingClientRect().bottom ?? 0;
      return select(list[firstInView(boxes(list), masthead, window.innerHeight)]);
    }
    select(list[move(boxes(list), from, dir)]);
  }

  function jump(end) {
    const list = items();
    if (list.length) select(end === "first" ? list[0] : list.at(-1));
  }

  function press(selector, missing) {
    const target = cursor?.querySelector(selector);
    if (target) target.click();
    else if (cursor && missing) actions.toast(missing, { prefix: "", error: true, ms: 2000 });
  }

  function toggleGroup(selector) {
    const group = document.querySelector(selector);
    if (!group) return;
    group.open = !group.open;
    if (!group.open && cursor && group.contains(cursor)) select(null);
    else if (group.open) group.scrollIntoView({ block: "nearest" });
  }

  function restore() {
    const key = cursor?.dataset.pr ?? sessionStorage.getItem(CURSOR_KEY);
    const wasOn = cursor !== null;
    cursor = null;
    const list = items();
    const match = key && list.find((item) => item.dataset.pr === key);
    if (match) select(match, { scroll: false });
    else if (wasOn && list.length) select(list[Math.min(cursorIndex, list.length - 1)], { scroll: false });
    else paintHint();
  }

  function startChord(key) {
    chord = key;
    clearTimeout(chordTimer);
    chordTimer = setTimeout(() => (chord = null), CHORD_MS);
  }

  function onKey(e) {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
    if (isTyping(e.target)) {
      if (e.key === "Escape" && help && e.target.closest("#add-pr")) e.target.blur();
      return;
    }
    if (e.target.closest?.("#defer-menu:not([hidden])")) return;
    if (e.key === "Enter" && e.target.closest?.("a, button, summary")) return;
    if (document.querySelector("dialog[open]") && !help?.open) return;
    if (!help) {
      if (e.key === "r") actions.refresh();
      return;
    }
    if (help.open) {
      if (e.key === "?") help.close();
      return;
    }
    const pending = chord;
    chord = null;
    if (pending === "g" && e.key === "g") {
      e.preventDefault();
      return jump("first");
    }
    const action = {
      "?": () => help.showModal(),
      Escape: () => select(null),
      g: () => startChord("g"),
      G: () => jump("last"),
      Home: () => jump("first"),
      End: () => jump("last"),
      Enter: () => press("a.title"),
      o: () => press("a.title"),
      y: () => press(".copy.num"),
      Y: () => press(".copy.jira", "No Jira key on this PR"),
      b: () => press(".copy.branch", "No branch shown for this PR"),
      s: () => press("[data-agent-pr]", "Nothing to send to an agent on this PR"),
      d: () => press("[data-defer-pr]", "This PR can't be deferred here"),
      u: () => press("[data-undefer-pr]", "This PR isn't deferred"),
      r: () => actions.refresh(),
      a: () => document.querySelector("#add-pr input")?.focus(),
      t: () => toggleGroup("details.team"),
      D: () => toggleGroup("details.deferred"),
      ",": () => location.assign("/settings"),
    }[e.key];
    const dir = MOVES[e.key];
    if (!action && !dir) return;
    if (e.key === "Escape" && !cursor) return;
    e.preventDefault();
    if (dir) go(dir);
    else action();
  }

  function onDeferMenuKey(e) {
    const menu = document.getElementById("defer-menu");
    if (!menu || menu.hidden || !menu.contains(document.activeElement)) return;
    const choices = [...menu.querySelectorAll("[data-defer-days]")];
    const at = choices.indexOf(document.activeElement);
    const step = { j: 1, ArrowDown: 1, k: -1, ArrowUp: -1 }[e.key];
    const picked = e.key === "Enter" ? choices[at] : choices[Number(e.key) - 1];
    if (step) choices[(at + step + choices.length) % choices.length].focus();
    else if (e.key === "Escape") {
      e.preventDefault();
      return document.activeElement.blur();
    }
    else if (picked) {
      document.activeElement.blur();
      picked.click();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  }

  function onClick(e) {
    if (!help) return;
    const item = e.target.closest(ITEMS);
    if (item) select(item, { scroll: false });
  }

  document.addEventListener("keydown", onDeferMenuKey, true);
  document.addEventListener("keydown", onKey);
  document.addEventListener("click", onClick, true);
  help?.querySelector("[data-close]")?.addEventListener("click", () => help.close());
  help?.addEventListener("click", (e) => {
    if (e.target === help) help.close();
  });
  restore();
  return { restore };
}
