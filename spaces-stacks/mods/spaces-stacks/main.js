// Workspace spaces: stable colored avatars, worktrees under their checkout —
// a worktree whose PR targets another worktree's branch nests under that one,
// so a stacked PR reads as one tree. Grouped by machine when more than one is
// known. After a space's name, the repo it is in and its branch (clickable on a
// main checkout: switch branch or jump to the worktree already on it), plus
// ahead/behind. PR marks, comment badges and the budget-hold tooltip come from
// the github-spaces mod through shared state; the fetch arrow and ahead/behind
// are this mod's own git reads. This mod never asks GitHub. Agent state lives in
// the agents list, not here. Click to switch, right-click for its menu, drag to
// reorder.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle, InputState, Input } from "gpui-base";
import { spaces, machines, panes, run, openOverlay, closeOverlay, exec, hc, theme, shared, setShared, watchFolder, window, layout, notify, props, nextCommand } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// Where a space is now: its first terminal's live folder, else where it was made.
// `ps`: panes(), read once by the caller (each read copies every pane).
function place(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}
const RAIL_CELL = 32;
// Rows are drawn this far past each edge of the viewport (about a screen), so a
// fast flick lands on rows, not spacers, before the next redraw; the viewport
// is re-read once the list has moved SCROLL_STEP.
const ROW_BUFFER = 600;
const SCROLL_STEP = 150;
// A space's name and its git tail never shrink below this, so a short one ("api")
// stays readable instead of turning into an ellipsis next to a long branch.
const SIDE_MIN = 48;
const railCell = (el) => h_flex().flex_none().justify_center().child(el);
const where = (s, ps) => JSON.stringify([s.machine ?? null, place(s, ps)]);
const base = (path) => path.replace(/\/+$/, "").split("/").pop();
// A repo's name from its git folder: the folder holding .git, a bare repo's own
// name, or the folder holding a hidden bare repo (<project>/.bare).
const repoName = (common) => {
  if (common.endsWith("/.git")) return base(common.slice(0, -5));
  const own = base(common);
  return own === ".bare" ? base(common.slice(0, -own.length - 1)) : own.replace(/\.git$/, "");
};
// "git@github.com:owner/name.git" or "https://github.com/owner/name" → "owner/name".
const slugOf = (url) => {
  const m = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?[^/:]+[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url ?? "");
  return m ? `${m[1]}/${m[2]}` : null;
};
const samePath = (a, b) => {
  if (!a || !b) return false;
  const p = a.replace(/\/+$/, ""), q = b.replace(/\/+$/, "");
  return p === q || p.startsWith(`${q}/`);
};
// Changes made outside Herdr (an editor's save, a commit in another app): looked
// for this often, in repos the list shows, while the window is in front.
const FALLBACK = 60000;
// Places looked at together (two git runs each). All at once, a few hundred spaces
// run out of the app's open files (256 when started from the Dock on macOS) or
// past a machine core's 16 running execs, and those spaces wait for FALLBACK.
const AT_ONCE = 6;

// Both runs, finished: a place isn't done while one of its runs still holds a slot.
async function both(a, b) {
  const done = await Promise.allSettled([a, b]);
  const failed = done.find((d) => d.status === "rejected");
  if (failed) throw failed.reason;
  return done.map((d) => d.value);
}

// What a stored color name looks like on an avatar (the same in every mod
// that draws space avatars): one strong color per hue, light and dark alike.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };

// Keep the whole leading emoji in the avatar (same rule in spaces and picker).
// Newer pictographs such as 🖥 may be drawn as emoji without VS16. A trailing
// selector, modifier or joiner can signal that we matched only part of a glyph.
const EMOJI = /^(?:[#*0-9]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|(?=[\u{1F000}-\u{1FFFF}])\p{Extended_Pictographic}|\p{Extended_Pictographic}(?=\uFE0F)|\p{Emoji_Modifier_Base}(?=\uFE0F))\uFE0F?[\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)(?![\p{Grapheme_Extend}\p{Emoji_Modifier}\u200D])/u;
function spaceAvatar(name) {
  return EMOJI.exec(name)?.[0] ?? ([...name][0]?.toUpperCase() ?? "?");
}

// A space speaks up only when something in it needs you.
export function glyph(status) {
  return status === "blocked" || status === "done" ? "●" : "·";
}

export function tone(t, status) {
  return t[status] ?? t.unknown;
}

export default class Spaces extends View {
  init(_props, cx) {
    if (props()?.role === "branches") return this.initBranches(cx);
    this.git = {}; // where() -> { name, branch, ahead, behind, repo, linked }, null: not a repo
    this.checked = {}; // where() -> when it was last looked at
    this.unsure = new Set(); // where()s git couldn't answer for (a machine away)
    this.pending = new Set(); // where()s to look at next
    this.busy = {}; // pane -> an agent working or a program in front of its shell
    this.ready = {}; // machine -> its layout was readable at the last look
    this.at = {}; // space -> its where() at the last look
    this.watching = new Map(); // local repos' pending folder watches
    // Spaces made while this runs wait (at most a moment) for their git, so a
    // worktree appears under its repo instead of jumping there.
    this.shown = new Set(spaces().map((s) => s.id));
    this.born = {};
    this.pressed = null;
    this.over = null;
    this.scroll = ScrollHandle.new(); // the list's position: the active space is brought into view through it
    this.activeAt = -1; // the active space's place among the list's children (headers and rows), -1 when not drawn
    this.machines = [];
    this.published = null; // the checkouts handed to github-spaces, as last written
    this.repoBusy = null; // { repo, at }: a per-repo PR refresh just asked for
    this.rebasing = {}; // space id -> a fetch/rebase in flight
    try {
      this.reconnecting = JSON.parse(localStorage.getItem("machines.reconnecting") ?? "{}");
      if (!this.reconnecting || typeof this.reconnecting !== "object" || Array.isArray(this.reconnecting)) this.reconnecting = {};
      for (const state of Object.values(this.reconnecting)) state.busy = false;
    } catch { this.reconnecting = {}; }
    try { this.folded = new Set(JSON.parse(localStorage.getItem("machines.folded") ?? "[]")); } catch { this.folded = new Set(); }
    this.loadFolds();
    this.colorize();
    this.refreshMachines(cx);
    // The handle reports the laid-out offset for wheel, scrollbar and programmatic scrolls.
    cx.timer.every(32, cx => {
      const top = this.scroll.offset().y;
      const height = this.scroll.viewport_size().height;
      if (!height || (height === this.viewport?.height && Math.abs(top - this.viewport.top) < SCROLL_STEP)) return;
      this.viewport = { top, height };
      this.scrolled = true; // the next render only moves the drawn window
      cx.notify();
    });
    cx.timer.every(15000, cx => this.refreshMachines(cx));
    // Refresh only when the refs could have changed (see `due`).
    cx.timer.every(250, (cx) => this.checkNew(cx));
    // The branch picker asks this copy to re-read git after a switch:
    // run("spaces-stacks.refresh") delivers "refresh" here.
    cx.spawn(async (cx) => {
      for (;;) if ((await nextCommand()) === "refresh") this.refreshGit(new Set(Object.keys(this.git)), cx);
    });
  }

  checkNew(cx) {
    const now = Date.now();
    const sp = spaces();
    this.pruneFolds();
    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    const due = this.due(now, sp, panes());
    if (due.size) this.refreshGit(due, cx);
    // A space added or closed changes what the info mod answers for. Order alone
    // does not: renders reorder rows, and publishing on that would feed itself.
    const ids = sp.map(s => s.id).sort().join(",");
    if (ids !== this.publishedSpaces) { this.publishedSpaces = ids; this.colorize(); this.publish(); }
    if (sp.some((s) => !this.shown.has(s.id)) || this.orderingDue(now)) cx.notify();
  }

  // Places whose git could have changed: new ones (a new space, a cd), where a
  // command or an agent's turn just ended (a checkout, a commit, edits), those on
  // a machine that is back, and repos in view whose fallback is due.
  due(now, sp, ps) {
    // Moved there: what it knew of that place may be old.
    const at = {};
    for (const s of sp) at[s.id] = where(s, ps);
    const keys = new Set(Object.values(at).filter((k) => JSON.parse(k)[1]));
    for (const k of Object.keys(this.git)) if (!keys.has(k)) {
      delete this.git[k];
      delete this.checked[k];
      this.unsure.delete(k);
    }
    const repos = new Set(Object.values(this.git).filter(Boolean).map((g) => g.repo));
    for (const [repo, pending] of this.watching) if (!repos.has(JSON.stringify([null, repo]))) {
      this.watching.delete(repo);
      pending.cancel();
    }
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const spaceOf = {};
    for (const s of sp) for (const t of s.tabs ?? []) spaceOf[t.id] = s;
    const busy = {};
    for (const p of ps) {
      if (!p.terminal || !spaceOf[p.tab]) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[spaceOf[p.tab].id], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    for (const m of machines()) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) for (const k of keys) if (JSON.parse(k)[0] === m.name) due.add(k);
      this.ready[m.name] = ready;
    }
    if (window().active) {
      for (const k of keys) {
        const asks = this.git[k] || this.unsure.has(k);
        if (asks && !this.folded.has(JSON.parse(k)[0]) && now - (this.checked[k] ?? 0) > FALLBACK) due.add(k);
      }
    }
    return due;
  }

  // `key` and the other places in its repo (a commit there moves their ahead/behind).
  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  refreshMachines(cx) {
    cx.spawn(async cx => {
      try { const r = await hc(["machine", "ls", "--json"]); if (r.code === 0) this.machines = (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary); } catch {}
      cx.notify();
    });
  }

  rebuilt(machine) {
    return machine?.state === "unreachable" && /^a different core answers there \("[^"]+"\)$/.test(machine.why ?? "");
  }

  reconnect(machine, cx) {
    const name = machine.name;
    if (this.reconnecting[name]?.busy) return;
    const state = this.reconnecting[name] ??= { machine, removed: false };
    state.busy = true;
    state.error = null;
    localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
    cx.notify();
    cx.spawn(async cx => {
      try {
        const ask = async args => {
          const r = await hc([...args, "--json"]);
          if (r.code !== 0) {
            let error;
            try { error = JSON.parse(r.stdout || r.stderr).error?.message; } catch {}
            throw new Error(error || r.stderr || r.stdout || "Couldn't connect.");
          }
        };
        if (!state.removed) {
          await ask(["machine", "rm", name]);
          state.removed = true;
          localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
        }
        const args = ["machine", "add"];
        if (machine.via) args.push("--via", machine.target);
        else args.push(machine.target);
        args.push("--name", name);
        if (machine.session) args.push("--session", machine.session);
        if (machine.temporary) args.push("--temp");
        await ask(args);
        this.folded.delete(name);
        localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
        delete this.reconnecting[name];
      } catch (e) {
        state.error = String(e.message ?? e);
        state.busy = false;
      }
      localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
      this.refreshMachines(cx);
      cx.notify();
    });
  }

  // One look at a time, each place once however often it was asked for meanwhile.
  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(AT_ONCE, keys.length) }, async () => {
          while (next < keys.length) await this.check(keys[next++], cx);
        }));
      }
      this.refreshing = false;
      this.publish();
      cx.notify();
    });
  }

  // One place's git: branch, ahead/behind, its repo.
  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      // Ref-only reads avoid scanning the worktree or waking its index watch.
      // Two reads: a folder name may itself contain a newline.
      const [r, common] = await both(
        exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd, on }),
        exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on }),
      );
      if (r.code !== 0 || common.code !== 0) {
        // Only git's own "no" is remembered as no repo; anything else is asked again.
        if (!/not a git repository/i.test(r.code !== 0 ? r.stderr : common.stderr)) {
          this.unsure.add(key);
          this.git[key] ??= null;
        } else this.git[key] = null;
        return;
      }
      // The repo's own .git folder names it; a worktree's top differs from it.
      const top = r.stdout.replace(/\n$/, ""), repo = common.stdout.replace(/\n$/, "");
      const [branch, counts] = await both(
        exec("git", ["symbolic-ref", "-q", "HEAD"], { cwd, on }),
        exec("git", ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], { cwd, on }),
      );
      let origin = null;
      try { origin = await exec("git", ["remote", "get-url", "origin"], { cwd, on }); } catch {}
      const name = repoName(repo);
      const [ahead, behind] = counts.code === 0 ? counts.stdout.trim().split(/\s+/).map(Number) : [0, 0];
      const info = { name, branch: branch.code === 0 ? branch.stdout.trim().replace(/^refs\/heads\//, "") : "(detached)", ahead, behind, repo: JSON.stringify([on, repo]), linked: repo !== `${top}/.git`, slug: origin?.code === 0 ? slugOf(origin.stdout.trim()) : null };
      this.git[key] = info;
      if (!on) this.watch(repo, cx);
    } catch {
      // Couldn't ask (the machine is away): keep what it showed, look again later.
      this.git[key] ??= null;
      this.unsure.add(key);
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    const pending = watchFolder(repo);
    this.watching.set(repo, pending);
    cx.spawn(async (cx) => {
      let current = pending;
      try {
        for (;;) {
          await current;
          if (this.watching.get(repo) !== current) return;
          const mine = JSON.stringify([null, repo]);
          const keys = Object.keys(this.git).filter((k) => this.git[k]?.repo === mine);
          if (!keys.length) break;
          this.refreshGit(keys, cx);
          current = watchFolder(repo);
          this.watching.set(repo, current);
        }
      } catch {}
      if (this.watching.get(repo) === current) this.watching.delete(repo);
    });
  }

  menu(w) {
    // A popup is as tall as its items; height is only the most.
    openOverlay({ mod: "menu", kind: "popup", width: 200, height: 260, props: { tab: "space", target: { id: w.id } } });
  }

  // The checkouts github-spaces answers for, keyed by where(). Called from the
  // git refresh, never from render: a write re-renders every mod, and render
  // already reorders spaces, so writing here would loop. Sorting keeps the JSON
  // stable when only the space order changed.
  publish() {
    const ps = panes();
    const map = {};
    for (const w of spaces()) {
      const k = where(w, ps);
      const g = this.git[k];
      if (!g?.branch || g.branch === "(detached)") continue;
      const entry = map[k] ??= { on: w.machine ?? null, repo: g.repo, branch: g.branch, linked: g.linked, slug: g.slug ?? null, spaces: [] };
      entry.spaces.push({ id: w.id, name: w.name });
    }
    for (const entry of Object.values(map)) entry.spaces.sort((a, b) => a.id.localeCompare(b.id));
    const sorted = {};
    for (const k of Object.keys(map).sort()) sorted[k] = map[k];
    const json = JSON.stringify(sorted);
    if (json === this.published) return;
    this.published = json;
    setShared("spaces.git", sorted);
  }

  // What github-spaces last said about this checkout's branch.
  prFor(g) {
    if (!g?.branch) return null;
    const prs = this.prsView ??= shared("github-spaces.prs") ?? {};
    return prs[`${g.repo}|${g.branch}`] ?? null;
  }

  orderingDue(now) {
    return this.ordering && now - this.ordering.at >= 1000
      && this.ordering.machines.every(name => machines().some(m => m.name === name && m.layout === "ready"));
  }

  // Spaces in order: each main checkout, then its worktrees, depth-first. A
  // worktree whose PR targets another worktree's branch nests under it, so a
  // stacked PR reads as the stack it is. No PR (or a base with no space here)
  // leaves a worktree a direct child of its main checkout.
  ordered() {
    const sp = spaces(), ps = panes();
    // Read shared state once per list build: every row's mark and badge comes
    // from here, and each read copies the whole store.
    this.prsView = shared("github-spaces.prs") ?? {};
    this.cardsView = shared("github-spaces.comments") ?? {};
    this.colorsView = shared("space.colors") ?? {};
    const ready = (w) => this.shown.has(w.id) || where(w, ps) in this.git || Date.now() - (this.born[w.id] ??= Date.now()) > 1500;
    for (const w of sp) if (!this.shown.has(w.id) && ready(w)) this.shown.add(w.id);
    const list = sp.map((w, i) => { const k = where(w, ps); return { w, i, k, g: this.git[k] ?? null }; });
    const mains = new Map(); // repo -> the row that is the repo's own checkout
    for (const r of list) if (r.g && !r.g.linked && !mains.has(r.g.repo)) mains.set(r.g.repo, r);
    const first = new Map(); // repo -> its first row, for repos with no main checkout space
    for (const r of list) if (r.g && !first.has(r.g.repo)) first.set(r.g.repo, r);
    const rootOf = (r) => r.g ? (mains.get(r.g.repo) ?? first.get(r.g.repo)) : null;
    const parent = new Map();
    for (const r of list) {
      if (!r.g) continue;
      const main = mains.get(r.g.repo);
      const upstream = this.prFor(r.g)?.base;
      const up = upstream ? list.find((x) => x !== r && x.g?.repo === r.g.repo && x.g?.branch === upstream) : null;
      // A PR based on the default branch sits directly under the main checkout.
      if (up) parent.set(r, up);
      else if (r.g.linked && main && main !== r) parent.set(r, main);
    }
    const out = [];
    const seen = new Set();
    const visit = (r, depth) => {
      if (seen.has(r)) return; // a retargeted pair pointing at each other
      seen.add(r);
      out.push({ ...r, depth, root: rootOf(r) === r });
      for (const c of list) if (parent.get(c) === r) visit(c, depth + 1);
    };
    for (const r of list) if (!parent.get(r)) visit(r, 0);
    for (const r of list) if (!seen.has(r)) visit(r, 0);
    // Depth-first order nests, so a row has children when the next one is deeper.
    // Its subtree size comes with that: the fold chevron shows what it hides.
    for (let i = 0; i < out.length; i++) {
      let sub = 0;
      while (i + sub + 1 < out.length && out[i + sub + 1].depth > out[i].depth) sub++;
      out[i].kids = sub > 0;
      out[i].sub = sub;
    }
    // Simulate the batch so later indexes include earlier moves. An attempted
    // write can lose a sync conflict: allow the echo to settle before retrying.
    const order = sp.map(w => w.id);
    const target = out.map(r => r.w.id);
    const key = JSON.stringify([order, target, machines()]);
    if (order.every((id, i) => id === target[i])) {
      this.ordering = null;
    } else if (this.ordering?.key !== key || this.orderingDue(Date.now())) {
      const moved = new Set();
      this.ordering = { key, at: Date.now(), machines: [] };
      for (let i = 0; i < out.length; i++) {
        const from = order.indexOf(out[i].w.id);
        if (from === i) continue;
        run("space.move", { id: out[i].w.id, index: i + 1 });
        moved.add(out[i].w.machine ?? null);
        order.splice(i, 0, order.splice(from, 1)[0]);
      }
      this.ordering.machines = [...moved];
    }
    return out.filter(r => this.shown.has(r.w.id));
  }

  // Folded stack subtrees, per space id rather than per tree position: a
  // retarget that moves a row keeps its fold, and a fold with no children
  // today is inert until the next poll gives it some.
  loadFolds() {
    try { this.foldedSpaces = new Set(JSON.parse(localStorage.getItem("spaces-stacks.folded") ?? "[]")); } catch { this.foldedSpaces = new Set(); }
  }

  saveFolds() {
    localStorage.setItem("spaces-stacks.folded", JSON.stringify([...this.foldedSpaces]));
  }

  toggleFold(id, cx) {
    this.foldedSpaces.has(id) ? this.foldedSpaces.delete(id) : this.foldedSpaces.add(id);
    this.saveFolds();
    cx.notify();
  }

  // Forget folds for spaces that are gone, once every machine's layout is in:
  // an offline machine's spaces are missing from spaces(), not deleted.
  pruneFolds() {
    if (!this.foldedSpaces?.size || !machines().every(m => m.layout === "ready")) return;
    const ids = new Set(spaces().map(s => s.id));
    let changed = false;
    for (const id of [...this.foldedSpaces]) if (!ids.has(id)) { this.foldedSpaces.delete(id); changed = true; }
    if (changed) this.saveFolds();
  }

  // What the list draws: a folded row keeps its line and its deeper rows go.
  // Only the drawn list is shorter; ordering and the compact rail see every row.
  opened(rows) {
    let cut = Infinity;
    return rows.filter(r => {
      if (r.depth > cut) return false;
      cut = r.kids && this.foldedSpaces?.has(r.w.id) ? r.depth : Infinity;
      return true;
    });
  }

  // The rows, under a header per machine once one isn't this computer.
  grouped(t, collapsed) {
    const rows = collapsed ? this.ordered() : this.opened(this.ordered());
    const draw = (r, i, group) => {
      if (collapsed) return { height: 26, draw: () => this.compact(r, t) };
      const style = this.rowStyle(r);
      return { height: style.height + style.margin, draw: () => this.row(r, t, !(group[i + 1]?.depth > 0), style) };
    };
    // Built on draw: an element is single-use, and these items outlive a render.
    const fixed = (build, height) => ({ height, draw: build });
    // Where the active space's row lands among the children this returns: the list scrolls by its direct
    // children, and machine headers, login notes and loading rows count too.
    this.activeAt = -1;
    let before = 0;
    const remote = [...new Set([...rows.map(r => r.w.machine).filter(Boolean), ...this.machines.map(m => m.name), ...Object.keys(this.reconnecting)])].sort();
    const loading = m => {
      const layout = machines().find(k => k.name === m)?.layout;
      return layout === "loading" || (!layout && this.machines.some(k => k.name === m && k.state === "connected"))
        || spaces().some(s => (s.machine ?? null) === m && !this.shown.has(s.id));
    };
    const loadingRow = m => fixed(() => h_flex().id(`machine-loading-${m ?? "local"}`).h(28).flex_none().px(collapsed ? 0 : 8).items_center().when(collapsed, el => el.justify_center()).text_size(12).text_color(t.dim).child(collapsed ? "…" : "Loading…"), 28);
    if (!remote.length) {
      if (loading(null) && !rows.length) return [loadingRow(null)];
      this.activeAt = rows.findIndex(r => r.w.active);
      return rows.map(draw);
    }
    const machineNames = [null, ...remote];
    return machineNames.flatMap((m) => {
      const mine = rows.filter((r) => (r.w.machine ?? null) === m);
      const repair = this.reconnecting[m];
      const machine = this.machines.find(k => k.name === m) ?? repair?.machine;
      const connected = !m || machine?.state === "connected";
      const rebuilt = this.rebuilt(machine) || !!repair;
      const login = machine?.state === "needs_login" ? `hc machine login ${m}` : null;
      const folded = this.folded.has(m);
      const icon = () => svg(`mods/workspace-chrome/${m ? "server" : "monitor"}.svg`).size(13).flex_none();
      const badge = () => div().absolute().right(-3).bottom(-2).size(6).rounded(3).border_1().border_color(t.chrome).bg(connected ? t.ansi2 : t.dim);
      const head = () => h_flex().id(`machine-${m ?? "local"}`).h(26).flex_none().px(collapsed ? 0 : 8).gap(7).items_center().text_size(11).text_color(t.dim)
        .when(collapsed, el => el.mt(4).w(RAIL_CELL).justify_center().rounded(6).tooltip(login ? `${m} needs a login: run ${login}. Click for Copy.` : m ? `${m} · ${connected ? "connected" : (machine?.state ?? "asleep").replace(/_/g, " ")}` : "This computer"))
        .cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => {
          if (collapsed && login) { run("app.settings", { section: "machines" }); return; }
          folded ? this.folded.delete(m) : this.folded.add(m);
          localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
          cx.notify();
        })
        .when(machine?.keeps_running_after_logout === false, el => el.child(div().id(`machine-logout-${m}`)
          .flex_none().text_color(t.blocked).tooltip("Agents stop when you disconnect. Click for the fix.")
          .on_click((_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "machine-add", kind: "dialog", width: 560 }); }).child("⚠")))
        .when(!collapsed, el => el.child(icon()))
        .when(collapsed, el => el.child(div().relative().flex_none().child(icon()).when(Boolean(m), el => el.child(badge()))))
        .when(!collapsed, el => el.child(div().flex_1().truncate().child(m ?? "This computer"))
          .when(!connected && !rebuilt && !login, el => el.child(div().flex_none().child((machine?.state ?? "asleep").replace(/_/g, " "))))
          .when(rebuilt, el => el.child(h_flex().flex_none().gap(3).items_center()
            .child(div().max_w(140).truncate().child(repair?.error || "rebuilt ·"))
            .child(div().id(`machine-connect-${m}`).text_color(repair?.error ? t.blocked : t.muted)
              .hover(s => s.text_color(t.foreground))
              .tooltip(repair?.error || "This machine was rebuilt or replaced. Click to connect to the new one.")
              .on_click((_e, cx) => { cx.stop_propagation(); this.reconnect(machine, cx); })
              .child(repair?.busy ? "Connecting…" : "Connect"))))
          .when(connected, el => el.child(div().id(`machine-add-${m ?? "local"}`).flex_none().px(4).rounded(4).hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => { cx.stop_propagation(); run("space.new", { machine: m ?? "" }); }).child("+")))
          .child(div().size(6).rounded(3).flex_none().bg(connected ? t.ansi2 : t.dim))
          .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none()));
      const empty = () => h_flex().id(`machine-new-${m ?? "local"}`).h(28).flex_none().px(collapsed ? 0 : 8).gap(7).items_center().rounded(7)
        .text_size(12).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => run("space.new", { machine: m ?? "" }))
        .when(collapsed, el => el.w(RAIL_CELL).rounded(6).justify_center().tooltip(`New space on ${m ?? "this computer"}`)
          .child(h_flex().size(18).rounded(5).border_1().border_color(t.dim).items_center().justify_center()
            .child(svg("mods/workspace-chrome/plus.svg").size(10))))
        .when(!collapsed, el => el.child(svg("mods/workspace-chrome/plus.svg").size(12)).child("New space there"));
      const cell = collapsed ? railCell : (el) => el;
      const header = fixed(() => cell(head()), collapsed ? 30 : 26);
      if (!collapsed && rebuilt) { before += 1; return [header]; }
      const guidance = !collapsed && login ? [fixed(() => v_flex().h(48).px(8).pb(6).gap(3).flex_none()
        .child(div().text_size(11).text_color(t.blocked).child("needs a login: run"))
        .child(h_flex().gap(5).items_center()
          .child(div().flex_1().min_w(0).truncate().tooltip(login).text_size(11).text_color(t.muted).child(login))
          .child(div().id(`machine-login-copy-${m}`).flex_none().px(5).py(2).rounded(4)
            .text_size(11).text_color(t.foreground).bg(t.raised).cursor_pointer().hover(s => s.bg(t.hover))
            .on_click((_e, cx) => { cx.stop_propagation(); cx.write_to_clipboard(login); this.copiedLogin = login; cx.notify(); })
            .child(this.copiedLogin === login ? "Copied" : "Copy"))), 48)] : [];
      const items = [header, ...guidance, ...(folded ? [] : mine.length ? mine.map(draw) : [loading(m) ? loadingRow(m) : fixed(() => cell(empty()), 28)])];
      const first = folded ? -1 : mine.findIndex(r => r.w.active);
      if (first >= 0) this.activeAt = before + 1 + guidance.length + first;
      before += items.length;
      return items;
    });
  }

  visibleChildren(items) {
    // Until the first measure, draw a screenful around the top instead of blank spacers.
    const { top, height } = this.viewport ?? { top: 0, height: 1200 };
    const active = this.activeAt;
    const children = [];
    let y = 0;
    let skipped = 0;
    const flush = () => {
      if (skipped) children.push(div().h(skipped).flex_none());
      skipped = 0;
    };
    for (const [i, item] of items.entries()) {
      // Keep the active child mounted so the native scroll handle can reveal it.
      if (i === active || (y + item.height > top - ROW_BUFFER && y < top + height + ROW_BUFFER)) {
        flush();
        if (i === active) this.activeAt = children.length;
        children.push(item.draw());
      } else {
        skipped += item.height;
      }
      y += item.height;
    }
    flush();
    return children;
  }

  branchLabel(w, g, t, tint) {
    const branch = g.branch || "(detached)";
    return h_flex().id(`branch-${w.id}`).min_w(0).gap(4).items_center().text_size(11)
      .text_color(tint).tooltip(g.linked ? branch : `Switch checkout branch · ${branch}`)
      .when(!g.linked, el => el.cursor_pointer().hover(s => s.text_color(t.accent))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); this.openBranches(w); }))
      .when(!g.linked, el => el.child(svg("mods/workspace-chrome/branch.svg").size(11).flex_none()))
      .child(div().min_w(0).truncate().child(branch));
  }

  rowStyle({ g, depth }) {
    const pr = this.prFor(g);
    const mark = pr && (g?.linked || pr.state === "OPEN");
    const details = g && (g.linked || mark);
    return { pr, mark, details, height: details ? (depth ? 42 : 46) : 34, margin: depth ? 3 : 5 };
  }

  row(r, t, endsGroup = true, style = this.rowStyle(r)) {
    const { w, i, g, depth, kids, sub } = r;
    const { pr, mark, details, height, margin } = style;
    const on = w.active;
    const fromIndex = this.pressed === null ? -1 : spaces().findIndex(s => s.id === this.pressed);
    const colors = this.colorsView ?? {};
    const color = colors[w.id] ?? "ansi6";
    const fill = color.startsWith("#") ? color : (MARK[color] ?? t[color]);
    const indent = depth * 14;
    return v_flex()
      .relative()
      .id(`space-${w.id}`)
      .px(8)
      .h(height)
      .flex_none()
      .justify_center()
      .mt(margin)
      .when(!depth, el => el.rounded_t(7))
      .when(depth > 0, el => el.ml(indent).rounded(8)
        .border_1().border_color(on ? fill : "#90a8c428"))
      .when(!depth && endsGroup, el => el.rounded_b(7))
      .when(on, (el) => el.bg(t.selected))
      .when(!on, (el) => el.bg(depth ? "#91abc412" : t.raised).hover((s) => s.bg(t.hover)))
      .when(this.pressed === w.id && this.over !== w.id, (el) => el.opacity(0.5))
      .when(this.pressed !== null && this.over === w.id && this.pressed !== w.id, (el) => el.child(
        div().absolute().left(0).right(0).h(2).bg(t.accent)
          .when(fromIndex < i, line => line.bottom(0))
          .when(fromIndex > i, line => line.top(0)),
      ))
      .on_mouse_down("left", () => {
        this.pressed = w.id;
        this.over = w.id;
      })
      .on_mouse_move((_e, cx) => {
        const source = spaces().find(s => s.id === this.pressed);
        const over = source && (source.machine ?? null) === (w.machine ?? null) ? w.id : null;
        if (this.pressed !== null && this.over !== over) {
          this.over = over;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        const from = this.pressed;
        const over = this.over;
        this.pressed = null;
        this.over = null;
        if (from !== null && over === w.id && from !== w.id) {
          const index = spaces().findIndex(s => s.id === w.id);
          if (index !== -1) run("space.move", { id: from, index: index + 1 });
        } else if (from === w.id) {
          run("space.select", { id: w.id });
        }
        cx.notify();
      })
      .on_mouse_down("right", () => this.menu(w))
      .child(
        h_flex()
          .gap(5)
          .items_center()
          .when(!(depth > 0), el => el.child(h_flex().size(18).flex_none().rounded(5).bg(fill).items_center().justify_center().text_size(10.5).font_bold().text_color("#ffffff").child(spaceAvatar(w.name))))
          // Folding belongs to the name only; the rest of the row selects,
          // drags and opens its menu without touching the subtree.
          .child(div().id(`name-${w.id}`).flex_initial().min_w(SIDE_MIN).truncate().text_color(t.foreground)
            .when(on, el => el.font_bold()).tooltip(w.name).child(w.name)
            .when(Boolean(kids), el => el.on_click((_e, cx) => { cx.stop_propagation(); this.toggleFold(w.id, cx); })))
          // Folded, the row still says how many worktrees it is hiding: a
          // worktree mark and the count, in the space's own color.
          .when(Boolean(kids) && this.foldedSpaces?.has(w.id), el => el.child(h_flex().id(`sub-${w.id}`).flex_none().gap(3).px(4).rounded(7).items_center().bg(t.raised)
            .child(svg("mods/workspace-chrome/branch.svg").size(10).flex_none().text_color(fill))
            .child(div().text_size(10).font_bold().text_color(fill).child(String(sub)))))
          .when(Boolean(kids), el => el.child(this.foldButton(w, t, sub)))
          .when(g && !g.linked, el => el.child(div().flex_1()).child(this.branchLabel(w, g, t, fill))
            .child(this.refreshButton(w, g, t)))
          .when(g && !g.linked, el => el.child(this.fetchButton(w, g, t))),
      )
      .when(details, el => el.child(h_flex().h(19).pl(depth ? 0 : 23).gap(6).items_center()
        .when(g.linked, line => line.child(this.branchLabel(w, g, t, t.muted)))
        .when(mark, line => line.child(this.prMark(pr, t, w.id)))
        .when(g.linked, line => line.child(div().flex_1()).child(this.refreshButton(w, g, t))
          .child(this.fetchButton(w, g, t)))))
      .when(depth > 0, el => el.child(div().absolute().left(8).right(8).top(0).h(1).bg("#ffffff1c")))
      .when(depth > 1, el => el.child(div().absolute().left(0).top(6).bottom(6).w(2).rounded(1).bg(fill).opacity(0.6)));
  }

  // The stack chevron folds the tree without switching spaces.
  // Its mouse-down is stopped, or the row would start a drag or select instead.
  // The count of hidden rows rides beside the name, where the eye already is.
  foldButton(w, t, sub) {
    const folded = this.foldedSpaces?.has(w.id);
    return h_flex().id(`fold-${w.id}`).flex_none().items_center().justify_center().size(16).rounded(4).cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); this.toggleFold(w.id, cx); })
      .hover(s => s.bg(t.hover))
      .tooltip(folded ? `Show ${sub} stacked worktree${sub === 1 ? "" : "s"}` : "Hide stacked worktrees")
      .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none().text_color(t.dim));
  }

  compact({ w, i }, t) {
    return railCell(h_flex()
      .id(`space-${w.id}`)
      .relative()
      .w(RAIL_CELL)
      .h(26)
      .rounded(6)
      .justify_center()
      .items_center()
      .when(w.active, (el) => el.bg(t.selected))
      .when(!w.active, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click(() => run("space.select", { id: w.id }))
      .child(div().text_color(w.active ? t.foreground : t.muted).child(String(i + 1)))
      .child(div().absolute().right(5).text_color(tone(t, w.status)).child(glyph(w.status))));
  }

  // The PR mark: ✗ failed, spinner running, ✓ passing, ● merged (purple), ○
  // closed, orange conflict. The bubble counts pending human comments:
  // resolution and closing a card, or a newer commit, drop them. Marks use
  // explicit colors, not theme ansi: graphite's ansi1 is pink, and the marks
  // must read at a glance.
  prMark(pr, t, sid) {
    if (!pr) return null;
    const status = pr.state === "MERGED" ? "merged" : pr.state === "CLOSED" ? "closed" : pr.conflict ? "conflict" : pr.ci;
    const look = {
      conflict: ["conflict", "#f97316", "merge conflicts with base branch"],
      fail: ["x", "#ef4444", "checks failed"],
      run: ["spinner", "#eab308", "checks running"],
      pass: ["circle-check", "#22c55e", "checks passing"],
      merged: ["circle-check", "#a78bfa", "merged"],
      closed: ["minus", t.dim, "closed"],
    }[status] ?? ["minus", t.dim, "status unknown"];
    const card = sid ? (this.cardsView ??= shared("github-spaces.comments") ?? {})[sid] : null;
    const closed = new Set(card ? (card.dismissedIds ?? (card.dismissed ? (card.comments ?? []).map(c => c.id) : [])) : []);
    const count = (pr.attentionIds ?? []).filter(i => !closed.has(i)).length;
    // Nothing pending but the PR has discussion: show the history dimmed. A
    // commit clears the count that needs you, not the fact that people talked.
    const history = Math.max(0, (pr.commentsTotal ?? 0) - closed.size);
    return h_flex().id(`pr-${pr.number}`).h(16).px(5).rounded(5).bg(t.raised).gap(4).items_center().flex_none()
      .tooltip(`PR #${pr.number} · ${look[2]}`)
      .when(pr.approved && pr.state === "OPEN", el => el.child(h_flex().id(`pr-approved-${pr.number}`).flex_none().items_center()
        .tooltip(`PR #${pr.number} · approved`)
        .child(svg("mods/spaces-stacks/approved.svg").size(13).flex_none().text_color("#38bdf8"))))
      .when(count > 0, el => el.child(h_flex().gap(2).items_center().flex_none().text_color(t.accent)
        .tooltip(`${count} human comments need attention`)
        .child(svg("mods/spaces-stacks/comment.svg").size(12).flex_none())
        .child(div().text_size(10).font_bold().child(String(count)))))
      .when(count === 0 && history > 0, el => el.child(h_flex().gap(2).items_center().flex_none().text_color(t.dim)
        .tooltip(`${history} human comments · none pending`)
        .child(svg("mods/spaces-stacks/comment.svg").size(12).flex_none())
        .child(div().text_size(10).child(String(history)))))
      .child(svg(status === "conflict" ? "mods/spaces-stacks/conflict.svg" : `mods/workspace-chrome/${look[0]}.svg`)
        .size(13).flex_none().text_color(look[1])
        .when(status === "run", el => el.spin(900)))
      .child(div().id(`pr-open-${pr.number}`).text_size(11).text_color(t.foreground).cursor_pointer()
        .hover(s => s.text_color(t.accent)).tooltip("Open PR on GitHub")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); if (pr.url) cx.open_url(pr.url); })
        .child(`#${pr.number}`));
  }

  refreshButton(w, g, t) {
    const busy = this.repoBusy?.repo === g.repo;
    return h_flex().id(`prr-${w.id}`).size(18).flex_none().items_center().justify_center().rounded(4)
      .cursor_pointer().text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .tooltip("Refresh repo PR status").on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); this.refreshPRs(g, cx); })
      .child(busy ? svg("mods/workspace-chrome/spinner.svg").size(12).spin(900) : "↻");
  }

  fetchButton(w, g, t) {
    const delta = [g.ahead > 0 && `↑${g.ahead}`, g.behind > 0 && `↓${g.behind}`].filter(Boolean).join(" ");
    const hint = g.ahead && g.behind ? `Diverged · ${g.ahead} ahead, ${g.behind} behind. ` : "";
    return h_flex().id(`fetch-${w.id}`).h(18).flex_none().gap(3).px(3).items_center().rounded(4)
      .cursor_pointer().text_color(delta ? t.muted : t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .tooltip(`${hint}Fetch and rebase onto upstream`).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); this.fetchRebase(w, cx); })
      .child(svg("mods/spaces-stacks/arrow-down.svg").size(12).when(this.rebasing[w.id], icon => icon.spin(900)))
      .when(Boolean(delta), el => el.child(div().text_size(10.5).child(delta)));
  }

  refreshPRs(g, cx) {
    this.repoBusy = { repo: g.repo, at: Date.now() };
    setShared("github-spaces.want", { repo: g.repo, at: Date.now() });
    cx.notify();
    cx.timer.after(2500, (cx) => { this.repoBusy = null; cx.notify(); });
  }

  // `git rebase` follows the branch's own upstream; a refusal (dirty tree,
  // conflicts, no upstream) shows git's words, and nothing is thrown away.
  fetchRebase(w, cx) {
    if (this.rebasing[w.id]) return;
    const at = place(w, panes());
    const on = w.machine ?? null;
    const key = JSON.stringify([on, at]);
    if (!this.git[key]) return;
    this.rebasing[w.id] = true;
    cx.notify();
    cx.spawn(async (cx) => {
      let err = "";
      try {
        const f = await exec("git", ["fetch"], { cwd: at, on });
        if (f.code !== 0) err = f.stderr || "git fetch failed.";
        else {
          const r = await exec("git", ["rebase"], { cwd: at, on });
          if (r.code !== 0) err = r.stderr || r.stdout || "git rebase failed.";
        }
      } catch (e) { err = String(e?.message ?? e); }
      delete this.rebasing[w.id];
      // What fetch brought in moves every checkout of the repo.
      this.refreshGit(this.sameRepo(key, Object.keys(this.git)), cx);
      if (err) notify({ title: `Fetch/rebase · ${w.name}`, body: err.trim().split("\n").slice(0, 2).join(" "), level: "error", timeout: 8000 });
      cx.notify();
    });
  }

  // The branch picker: a copy of this mod in a popup (props.role), so it has its
  // own init and render. It cannot reach the sidebar copy's git state, so a
  // switch asks the sidebar to look again with run("spaces-stacks.refresh").
  openBranches(w) {
    openOverlay({ mod: "spaces-stacks", kind: "popup", width: 270, height: 360, props: { role: "branches", space: w.id } });
  }

  close() {
    closeOverlay(props().overlay);
  }

  initBranches(cx) {
    const space = spaces().find(s => s.id === props()?.space);
    this.space = space;
    this.folder = space && place(space, panes());
    this.on = space?.machine ?? null;
    this.branches = undefined; // undefined: loading, null: not a repo
    this.current = null;
    this.at = 0;
    this.error = "";
    this.switching = false; // a git switch is in flight: a second Enter must not start another
    this.input = InputState.new({ placeholder: "Switch branch" });
    this.input.on("change", (_e, cx) => { this.at = 0; cx.notify(); });
    this.input.on("submit", (_e, cx) => this.pick(this.rows()[this.at]?.name, cx));
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.spawn(async (cx) => {
      try {
        if (!this.folder) throw new Error("This space has no folder yet.");
        const [list, head] = await Promise.all([
          exec("git", ["for-each-ref", "--format=%(refname:lstrip=2)%09%(worktreepath)", "refs/heads"], { cwd: this.folder, on: this.on }),
          exec("git", ["symbolic-ref", "-q", "--short", "HEAD"], { cwd: this.folder, on: this.on }),
        ]);
        if (list.code !== 0) throw new Error(list.stderr || "git for-each-ref failed");
        this.current = head.code === 0 ? head.stdout.trim() : null;
        this.branches = list.stdout.split("\n").filter(Boolean).map(line => {
          const tab = line.indexOf("\t");
          return { name: (tab < 0 ? line : line.slice(0, tab)).trim(), path: (tab < 0 ? "" : line.slice(tab + 1)).trim() };
        });
        this.at = Math.max(0, this.branches.findIndex(b => b.name === this.current));
      } catch (e) { this.branches = null; this.error = String(e?.message ?? e); }
      cx.notify();
      this.handle.focus();
      cx.timer.after(100, () => this.input.focus());
    });
  }

  // Exact name first, then prefixes, then other substring matches: typing
  // "main" must not put "chore/main-..." above the branch called main.
  rows() {
    const q = (this.input?.value() ?? "").toLowerCase();
    if (!q) return this.branches ?? [];
    const rank = (b) => {
      const name = b.name.toLowerCase();
      return name === q ? 0 : name.startsWith(q) ? 1 : 2;
    };
    return (this.branches ?? []).filter(b => b.name.toLowerCase().includes(q)).sort((a, b) => rank(a) - rank(b));
  }

  // The space already showing that branch, if any: jumping there is what
  // "switch" means when git would refuse (a branch is checked out once).
  spaceOn(path) {
    if (!path) return null;
    const ps = panes();
    return spaces().find(s => (s.machine ?? null) === this.on && s.id !== this.space?.id && samePath(place(s, ps), path)) ?? null;
  }

  busy() {
    const tabs = new Set((this.space?.tabs ?? []).map(t => t.id));
    return panes().some(p => tabs.has(p.tab) && p.status === "working");
  }

  pick(name, cx) {
    if (!name || this.switching) return;
    if (name === this.current) return this.close();
    const row = (this.branches ?? []).find(b => b.name === name);
    const there = this.spaceOn(row?.path);
    if (there) { this.close(); return run("space.select", { id: there.id }); }
    if (this.busy()) return notify({ title: "Branch not switched", body: "An agent is working in this space. Let it finish first.", level: "warning" });
    this.switching = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("git", ["switch", "--no-guess", name], { cwd: this.folder, on: this.on });
        if (r.code !== 0) return notify({ title: `Branch not switched · ${this.space?.name ?? "space"}`, body: (r.stderr || r.stdout || "git switch failed").trim().split("\n").slice(0, 2).join(" "), level: "error", timeout: 8000 });
        this.close();
        run("spaces-stacks.refresh");
      } catch (e) {
        notify({ title: "Branch not switched", body: String(e?.message ?? e), level: "error", timeout: 8000 });
      } finally {
        this.switching = false;
      }
    });
  }

  renderBranches() {
    const t = theme();
    const rows = this.rows();
    const list = rows.map((b, i) => h_flex().id(`branch-${b.name}`).h(26).flex_none().px(7).gap(6).items_center().rounded(5).text_color(t.foreground)
      .when(i === this.at, x => x.bg(t.selected)).hover(s => s.bg(t.hover))
      .on_click((_e, cx) => this.pick(b.name, cx))
      .child(div().flex_1().min_w(0).truncate().child(b.name))
      .when(b.path && b.name !== this.current, x => x.child(div().flex_none().text_size(10.5).text_color(t.dim).child("worktree")))
      .when(b.name === this.current, x => x.child(div().flex_none().text_size(10.5).text_color(t.accent).child("current"))));
    return v_flex().id("branches").track_focus(this.handle).size_full().p(8).gap(6).bg(t.popover).text_size(12.5)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.at = Math.min(this.at + 1, Math.max(rows.length - 1, 0));
        else if (e.key === "up") this.at = Math.max(this.at - 1, 0);
        else if (e.key === "enter") return this.pick(rows[this.at]?.name, cx);
        else if (e.key === "escape") return this.close();
        else return;
        cx.notify();
      })
      .child(Input.new(this.input).h(30).px(9).items_center().rounded(6).border(1).border_color(t.input).bg(t.background).text_color(t.foreground))
      .when(this.branches === undefined, el => el.child(div().p(6).text_color(t.dim).child("…")))
      .when(this.branches === null, el => el.child(div().p(6).text_color(t.muted).child(this.error || "This folder is not a git repository.")))
      .when(Array.isArray(this.branches) && !rows.length, el => el.child(div().p(6).text_color(t.dim).child("No matching branches.")))
      .when(Array.isArray(this.branches), el => el.child(v_flex().flex_1().min_h(0).overflow_y_scrollbar().mode("always").children(list)));
  }


  // One color per space, the theme color fewest spaces use. Written from a timer,
  // never from render: a write re-renders every mod, and doing that from inside a
  // render re-enters the host's renderer.
  colorize() {
    const palette = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
    const sp = spaces();
    const ids = new Set(sp.map(p => p.id));
    const all = shared("space.colors") ?? {};
    const kept = Object.fromEntries(Object.entries(all).filter(([id]) => ids.has(id)));
    let changed = Object.keys(kept).length !== Object.keys(all).length;
    for (const p of sp) {
      if (kept[p.id] || p.name === "~") continue;
      const uses = c => Object.values(kept).filter(v => v === c).length;
      kept[p.id] = palette.reduce((best, c) => uses(c) < uses(best) ? c : best);
      changed = true;
    }
    if (changed) setShared("space.colors", kept);
  }

  render() {
    if (props()?.role === "branches") return this.renderBranches();
    const t = theme();
    const collapsed = narrow();
    const sp = spaces();
    // A scroll-only render reuses the last built rows: ordering them is the costly part.
    const key = `${collapsed}|${sp.map(p => p.id + (p.active ? "*" : "")).join()}`;
    if (this.scrolled && this.items && this.itemsKey === key) this.activeAt = this.activeFull;
    else { this.items = this.grouped(t, collapsed); this.itemsKey = key; this.activeFull = this.activeAt; }
    this.scrolled = false;
    const list = this.visibleChildren(this.items);
    // Bring the active space into view when it changes — not when its index does:
    // a PR refresh re-nests rows above it, and following the index yanks the list
    // away from whatever the person scrolled up to.
    const active = sp.find(p => p.active)?.id;
    if (active !== this.revealed) {
      this.revealed = active;
      if (this.activeAt >= 0) this.scroll.scroll_to_item(this.activeAt);
    }
    return v_flex().size_full().min_h(0).bg(t.chrome).text_size(13)
      .child(h_flex().h(31).pl(16).pr(10).items_center().justify_between().text_size(11.5).text_color(t.dim)
        .when(collapsed, el => el.pl(0).pr(0).justify_center())
        .when(!collapsed, el => el.child(div()
          .when((shared("github-spaces.hold") ?? 0) > Date.now(), x => x.tooltip(`GitHub rate limit · polling resumes ${new Date(shared("github-spaces.hold")).toISOString().slice(11, 16)} UTC`))
          .child("Spaces")))
        .child(div().id("space-new").size(26).flex_none().flex().items_center().justify_center().rounded(6).hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => run("space.new")).child(svg("mods/workspace-chrome/plus.svg").size(14))))
      .child(v_flex().flex_1().min_h(0).pl(collapsed ? 0 : 8).pr(collapsed ? 0 : 11).pb(14).overflow_y_scrollbar().mode("always").track_scroll(this.scroll)
        // A block above (another mod's) growing, or the window resizing, shrinks this list and can push the active space out.
        // The host reports a size change on every re-layout, height unchanged; only a real resize may move the list.
        .on_size_change((size, cx) => {
          if (this.listHeight === size?.height) return;
          this.listHeight = size?.height;
          if (this.activeAt >= 0) { this.scroll.scroll_to_item(this.activeAt); cx.notify(); }
        })
        .on_mouse_up("left", (_e, cx) => { this.pressed = null; cx.notify(); })
        .children(list));
  }
}
