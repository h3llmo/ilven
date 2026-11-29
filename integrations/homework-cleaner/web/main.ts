import { initAuth, type IlvenAuth } from "@ilven/web-auth";

/** A zone in page fractions; see src/zones.ts. */
type Zone = { x: number; y: number; w: number; h: number; mode: "clear" | "color"; review?: boolean; source?: "ai" | "local" | "user" };
type Pt = [number, number];
type Status = "queued" | "processing" | "review" | "cleaned" | "error";
interface Page { id: string; status: Status; message?: string; corners?: Pt[]; zones: Zone[]; zonesSource?: string; vaultItem?: string; bytes: Record<string, number> }
interface Project { id: string; title: string; updatedAt: string; pages: Page[] }
interface Summary { id: string; title: string; updatedAt: string; pages: number; cleaned: number; busy: number; cover: string | null; expiresAt: string }

const A = "/apps/homework-cleaner/api";
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const auth: IlvenAuth = await initAuth({ requireLogin: true }).catch((e: unknown) => {
  // Never leave a page that looks alive but does nothing.
  const s = $("status");
  s.hidden = false;
  s.classList.add("error");
  s.textContent = `Sign-in failed (${e instanceof Error ? e.message : String(e)}). Reload the page.`;
  throw e;
});
$("who").textContent = auth.name ?? "";
$("logout").onclick = () => void auth.logout();

// ---------- helpers ----------
const status = (msg: string, error = false) => {
  const s = $("status");
  s.hidden = !msg;
  s.textContent = msg;
  s.classList.toggle("error", error);
};
async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const r = await auth.fetch(`${A}${path}`, init);
  if (!r.ok) {
    const d = (await r.json().catch(() => null)) as { message?: string } | null;
    throw new Error(d?.message ?? `HTTP ${r.status}`);
  }
  return r;
}
const json = <T>(path: string, method = "GET", body?: unknown) =>
  call(path, body === undefined ? { method } : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => (r.status === 204 ? null : r.json())) as Promise<T>;
async function busy<T>(btn: HTMLButtonElement | null, msg: string, fn: () => Promise<T>): Promise<T | undefined> {
  if (btn) btn.disabled = true;
  status(msg);
  try {
    const r = await fn();
    status("");
    return r;
  } catch (e) {
    status(e instanceof Error ? e.message : String(e), true);
    return undefined;
  } finally {
    if (btn) btn.disabled = false;
  }
}
const isBusy = (p: Page) => p.status === "queued" || p.status === "processing";
const LABEL: Record<Status, string> = { queued: "Waiting…", processing: "Processing…", review: "To check", cleaned: "Cleaned", error: "Problem" };
const date = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
function download(b: Blob, name: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(b);
  a.download = `${name.replace(/[^\p{L}\p{N} _-]+/gu, "").trim() || "homework"}.pdf`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}
/** An image of ours as an object URL (auth header needed, so no plain <img src>). Cached by a version key. */
const imgCache = new Map<string, string>();
async function imageUrl(path: string, key: string) {
  const hit = imgCache.get(path);
  if (hit && hit.startsWith(`${key} `)) return hit.slice(key.length + 1);
  const r = await call(path);
  const url = URL.createObjectURL(await r.blob());
  if (hit) URL.revokeObjectURL(hit.slice(hit.indexOf(" ") + 1));
  imgCache.set(path, `${key} ${url}`);
  return url;
}
const pageKey = (p: Page) => `${p.status}:${p.bytes.scan ?? 0}:${p.bytes.result ?? 0}`;

// ---------- routing: #/ · #/p/<project> · #/p/<project>/<page>[/zones|result|corners] ----------
let project: Project | null = null;
let poll: ReturnType<typeof setTimeout> | null = null;
function views(id: "homeView" | "projectView" | "pageView") {
  for (const v of ["homeView", "projectView", "pageView"]) $(v).hidden = v !== id;
}
async function route() {
  await flushZones();
  if (poll) { clearTimeout(poll); poll = null; }
  status("");
  const [, kind, pid, pageId, step] = location.hash.split("/");
  if (kind === "p" && pid) {
    const p = await busy(null, "Opening…", () => json<Project>(`/projects/${pid}`));
    if (!p) { views("homeView"); return; }
    project = p;
    if (pageId) return openPage(pageId, step as Step | undefined);
    return showProject();
  }
  project = null;
  return showHome();
}
window.addEventListener("hashchange", () => void route());
const go = (hash: string) => { if (location.hash === hash) void route(); else location.hash = hash; };

// ---------- home ----------
let aiOptIn = false;
async function showHome() {
  views("homeView");
  const r = await busy(null, "", () => json<{ projects: Summary[]; usage: number; quota: number; draftDays: number }>("/projects"));
  const list = $("projects");
  list.textContent = "";
  if (!r) return;
  if (!r.projects.length) list.textContent = "No project yet.";
  for (const p of r.projects) {
    const a = document.createElement("a");
    a.className = "project";
    a.href = `#/p/${p.id}`;
    const img = document.createElement("img");
    img.className = "thumb";
    img.alt = "";
    if (p.cover) void imageUrl(`/projects/${p.id}/pages/${p.cover}/thumb`, p.updatedAt).then((u) => (img.src = u)).catch(() => {});
    const t = document.createElement("span");
    t.className = "ptitle";
    t.textContent = p.title;
    const m = document.createElement("span");
    m.className = "muted";
    m.textContent = `${p.pages} page${p.pages === 1 ? "" : "s"} · ${p.cleaned} cleaned${p.busy ? ` · ${p.busy} in progress` : ""} · kept until ${date(p.expiresAt)}`;
    const text = document.createElement("span");
    text.append(t, m);
    a.append(img, text);
    list.append(a);
  }
  $("usage").textContent = `Drafts use ${(r.usage / 1048576).toFixed(0)} MB of ${(r.quota / 1048576).toFixed(0)} MB. A project is deleted ${r.draftDays} days after its last change, and once finished (its pages are then in the vault).`;
  if (r.projects.some((p) => p.busy)) poll = setTimeout(() => void showHome(), 4000);
}
void (async () => {
  try { aiOptIn = ((await (await call("/me")).json()) as { aiOptIn: boolean }).aiOptIn; } catch { /* stays off */ }
  $<HTMLInputElement>("aiOptIn").checked = aiOptIn;
})();
$<HTMLInputElement>("aiOptIn").onchange = async (e) => {
  const on = (e.target as HTMLInputElement).checked;
  const r = await busy(null, "Saving…", () => json<{ aiOptIn: boolean }>("/settings", "PUT", { aiOptIn: on }));
  aiOptIn = r ? r.aiOptIn : !on;
  $<HTMLInputElement>("aiOptIn").checked = aiOptIn;
};

/** Upload photos one after the other; each becomes a page and is processed on the server meanwhile. */
async function upload(pid: string, files: File[]) {
  for (const [i, f] of files.entries()) {
    status(files.length > 1 ? `Sending photo ${i + 1} of ${files.length}…` : "Sending the photo…");
    const r = await auth.fetch(`${A}/projects/${pid}/pages`, { method: "POST", headers: { "content-type": f.type || "image/jpeg" }, body: f });
    if (!r.ok) {
      const d = (await r.json().catch(() => null)) as { message?: string } | null;
      status(d?.message ?? `HTTP ${r.status}`, true);
      return false;
    }
  }
  status(files.length > 1 ? "Photos added: they're being processed. You can add more, or come back later." : "Photo added: it's being processed. You can add more, or come back later.");
  return true;
}
function pick(id: string, fn: (files: File[]) => void) {
  $<HTMLInputElement>(id).onchange = (e) => {
    const input = e.target as HTMLInputElement;
    const files = [...(input.files ?? [])];
    input.value = "";
    if (files.length) fn(files);
  };
}
for (const id of ["newCamera", "newFiles"]) {
  pick(id, async (files) => {
    const p = await busy(null, "Starting a project…", () => json<Project>("/projects", "POST", {}));
    if (!p) return;
    location.hash = `#/p/${p.id}`;
    const msgAfter = await upload(p.id, files);
    if (project?.id === p.id) await refreshProject(msgAfter);
  });
}

// ---------- project ----------
async function refreshProject(keepStatus = false) {
  if (!project) return;
  const p = await json<Project>(`/projects/${project.id}`).catch(() => null);
  if (p && project?.id === p.id) { project = p; if (!$("projectView").hidden) renderProject(keepStatus); }
}
function showProject() {
  views("projectView");
  renderProject();
}
function renderProject(_keepStatus = false) {
  const p = project!;
  const title = $<HTMLInputElement>("projectTitle");
  if (document.activeElement !== title) title.value = p.title;
  const grid = $("pages");
  grid.textContent = "";
  p.pages.forEach((pg, i) => {
    const a = document.createElement("a");
    a.className = `tile page-${pg.status}`;
    a.href = `#/p/${p.id}/${pg.id}`;
    const img = document.createElement("img");
    img.className = "thumb";
    img.alt = "";
    void imageUrl(`/projects/${p.id}/pages/${pg.id}/thumb`, pageKey(pg)).then((u) => (img.src = u)).catch(() => {});
    const s = document.createElement("span");
    s.className = `chip ${pg.status}`;
    s.textContent = `${i + 1}. ${pg.status === "processing" ? pg.message ?? LABEL.processing : LABEL[pg.status]}`;
    a.append(img, s);
    grid.append(a);
  });
  if (!p.pages.length) grid.textContent = "No page yet: take a photo or choose some.";
  const cleaned = p.pages.filter((x) => x.status === "cleaned").length;
  const busyN = p.pages.filter(isBusy).length;
  $("projectNote").textContent = p.pages.length ? `${cleaned} of ${p.pages.length} cleaned${busyN ? `, ${busyN} being processed` : ""}.` : "";
  $<HTMLButtonElement>("projectPdf").disabled = !cleaned;
  $<HTMLButtonElement>("finish").disabled = !p.pages.length || cleaned < p.pages.length;
  $("finish").title = cleaned < p.pages.length ? "Clean (or delete) every page first" : "";
  if (busyN) poll = setTimeout(() => { poll = null; void refreshProject(); }, 3000);
}
for (const id of ["addCamera", "addFiles"]) {
  pick(id, async (files) => {
    if (!project) return;
    const ok = await upload(project.id, files);
    await refreshProject(ok);
  });
}
$<HTMLInputElement>("projectTitle").onchange = async (e) => {
  if (!project) return;
  const title = (e.target as HTMLInputElement).value.trim();
  if (!title) { (e.target as HTMLInputElement).value = project.title; return; }
  const p = await busy(null, "Saving…", () => json<Project>(`/projects/${project!.id}`, "PATCH", { title }));
  if (p) project = p;
};
$("deleteProject").onclick = async () => {
  if (!project || !confirm(`Delete "${project.title}" and its ${project.pages.length} page(s)? Pages already in the vault stay there.`)) return;
  if ((await busy(null, "Deleting…", () => json(`/projects/${project!.id}`, "DELETE"))) !== undefined) go("#/");
};
$("projectPdf").onclick = async (e) => {
  if (!project) return;
  const b = await busy(e.currentTarget as HTMLButtonElement, "Making the PDF…", async () => (await call(`/projects/${project!.id}/pdf`)).blob());
  if (b) download(b, project.title);
};
$("finish").onclick = async (e) => {
  if (!project) return;
  const n = project.pages.length;
  const r = await busy(e.currentTarget as HTMLButtonElement, "Saving to the vault…", () => json<{ saved: number }>(`/projects/${project!.id}/finish`, "POST", {}));
  if (!r) return;
  go("#/");
  status(`${r.saved} page${n === 1 ? "" : "s"} saved to your vault (each: the photo, then the cleaned page as its latest version). The draft is deleted.`);
};

// vault picker: a photo from the vault becomes a page (the cleaned page is added to that vault item)
let vaultCursor: string | null = null;
async function loadVault(more: boolean) {
  const grid = $("vaultItems");
  if (!more) { grid.textContent = ""; vaultCursor = null; }
  const r = await busy(null, "Loading the vault…", () =>
    json<{ items: { id: string; title: string; cleaned: boolean }[]; cursor: string | null }>(`/vault/items${vaultCursor ? `?cursor=${encodeURIComponent(vaultCursor)}` : ""}`));
  if (!r) return;
  vaultCursor = r.cursor;
  $("vaultMore").hidden = !r.cursor;
  if (!r.items.length && !more) grid.textContent = "No photos in your vault.";
  for (const it of r.items) {
    const b = document.createElement("button");
    b.className = "tile";
    b.type = "button";
    const img = document.createElement("img");
    img.className = "thumb";
    img.alt = "";
    void imageUrl(`/vault/items/${it.id}/thumb`, "v").then((u) => (img.src = u)).catch(() => {});
    const name = document.createElement("span");
    name.textContent = it.title;
    b.append(img, name);
    if (it.cleaned) { const d = document.createElement("span"); d.className = "done"; d.textContent = "Cleaned before"; b.append(d); }
    b.onclick = async () => {
      ($("vaultDialog") as HTMLDialogElement).close();
      if (!project) return;
      if ((await busy(null, "Adding the photo…", () => json(`/projects/${project!.id}/pages/from-vault`, "POST", { item: it.id }))) !== undefined) await refreshProject();
    };
    grid.append(b);
  }
}
$("fromVault").onclick = () => { ($("vaultDialog") as HTMLDialogElement).showModal(); void loadVault(false); };
$("vaultMore").onclick = () => void loadVault(true);

// ---------- page ----------
type Step = "corners" | "zones" | "result";
let pg: Page | null = null;
let step: Step = "zones";
let corners: Pt[] = [];
let zones: Zone[] = [];
let selected = -1;
let scanUrl = "";
let resultUrl = "";

const pageIndex = () => project!.pages.findIndex((x) => x.id === pg?.id);
async function openPage(id: string, want?: Step) {
  const p = project!.pages.find((x) => x.id === id);
  if (!p) { go(`#/p/${project!.id}`); return; }
  views("pageView");
  pg = p;
  const i = pageIndex();
  $("pageLabel").textContent = `Page ${i + 1} of ${project!.pages.length}`;
  $<HTMLAnchorElement>("toProject").href = `#/p/${project!.id}`;
  $<HTMLButtonElement>("prevPage").disabled = i === 0;
  $<HTMLButtonElement>("nextPage").disabled = i === project!.pages.length - 1;
  zones = p.zones.map((z) => ({ ...z }));
  selected = -1;
  corners = p.corners ? p.corners.map(([x, y]) => [x, y] as Pt) : [[0.02, 0.02], [0.98, 0.02], [0.98, 0.98], [0.02, 0.98]];
  $("askAi").hidden = !aiOptIn;
  $("saved").textContent = "";
  await showStep(want ?? (p.status === "cleaned" ? "result" : p.status === "error" ? "corners" : "zones"));
}
async function showStep(s: Step) {
  const p = pg!;
  if (s === "result" && p.status !== "cleaned") s = "zones";
  step = s;
  const working = isBusy(p);
  $("busyStep").hidden = !working;
  $("busyText").textContent = p.message ?? LABEL[p.status];
  $("errorStep").hidden = p.status !== "error" || s !== "corners";
  $("errorText").textContent = p.message ?? "This page couldn't be processed.";
  $("pageMessage").textContent = !working && p.status !== "error" && p.message ? p.message : "";
  $("cornersStep").hidden = working || s !== "corners";
  $("zonesStep").hidden = working || s !== "zones" || p.status === "error";
  $("resultStep").hidden = working || s !== "result";
  for (const [t, k] of [["tabCorners", "corners"], ["tabZones", "zones"], ["tabResult", "result"]] as const) {
    const b = $<HTMLButtonElement>(t);
    b.setAttribute("aria-current", String(k === s));
    b.disabled = working || (k === "zones" && p.status === "error") || (k === "result" && p.status !== "cleaned");
  }
  if (working) {
    poll = setTimeout(async () => {
      poll = null;
      await refreshProject();
      const np = project?.pages.find((x) => x.id === p.id);
      if (!np || $("pageView").hidden || pg?.id !== p.id) return;
      pg = np;
      zones = np.zones.map((z) => ({ ...z }));
      if (np.corners) corners = np.corners.map(([x, y]) => [x, y] as Pt);
      await showStep(isBusy(np) ? step : np.status === "error" ? "corners" : "zones");
    }, 2500);
    return;
  }
  try {
    if (s === "corners") {
      $<HTMLImageElement>("photo").src = await imageUrl(`/projects/${project!.id}/pages/${p.id}/photo`, "photo");
      drawCorners();
    } else if (s === "zones") {
      scanUrl = await imageUrl(`/projects/${project!.id}/pages/${p.id}/scan`, String(p.bytes.scan));
      $<HTMLImageElement>("page").src = scanUrl;
      renderZones();
    } else {
      scanUrl = await imageUrl(`/projects/${project!.id}/pages/${p.id}/scan`, String(p.bytes.scan));
      resultUrl = await imageUrl(`/projects/${project!.id}/pages/${p.id}/result`, String(p.bytes.result));
      $<HTMLImageElement>("result").src = resultUrl;
      const last = pageIndex() === project!.pages.length - 1;
      $("nextAfterClean").textContent = last ? "Back to the pages" : "Next page";
    }
  } catch (e) {
    status(e instanceof Error ? e.message : String(e), true);
  }
}
const setPage = (np: Page) => {
  pg = np;
  if (project) project.pages = project.pages.map((x) => (x.id === np.id ? np : x));
};
const pageHash = (id: string, s?: Step) => `#/p/${project!.id}/${id}${s ? `/${s}` : ""}`;
$("tabCorners").onclick = () => void showStep("corners");
$("tabZones").onclick = () => void showStep("zones");
$("tabResult").onclick = () => void showStep("result");
$("prevPage").onclick = () => { const i = pageIndex(); if (i > 0) go(pageHash(project!.pages[i - 1]!.id)); };
$("nextPage").onclick = () => { const i = pageIndex(); if (i < project!.pages.length - 1) go(pageHash(project!.pages[i + 1]!.id)); };
$("nextAfterClean").onclick = () => {
  const i = pageIndex();
  const next = project!.pages.slice(i + 1).find((x) => x.status !== "cleaned") ?? project!.pages[i + 1];
  go(next ? pageHash(next.id) : `#/p/${project!.id}`);
};
$("deletePage").onclick = async () => {
  if (!pg || !confirm("Delete this page from the project?")) return;
  const id = pg.id;
  pendingZones = false;
  if ((await busy(null, "Deleting…", () => json(`/projects/${project!.id}/pages/${id}`, "DELETE"))) !== undefined) go(`#/p/${project!.id}`);
};
$("retry").onclick = async (e) => {
  if (!pg) return;
  const np = await busy(e.currentTarget as HTMLButtonElement, "", () => json<Page>(`/projects/${project!.id}/pages/${pg!.id}/retry`, "POST", {}));
  if (np) { setPage(np); await showStep("zones"); }
};

// pointer helpers
const frac = (e: PointerEvent, el: HTMLElement): Pt => {
  const r = el.getBoundingClientRect();
  return [Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (e.clientY - r.top) / r.height))];
};
function drag(el: HTMLElement, onMove: (e: PointerEvent) => void, onEnd?: () => void) {
  el.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    el.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => onMove(ev);
    const up = () => { el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", up); el.removeEventListener("pointercancel", up); onEnd?.(); };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
    onMove(e);
  });
}

// corners
const handles: HTMLDivElement[] = [];
function drawCorners() {
  const stage = $("cornerStage");
  if (!handles.length) {
    for (let i = 0; i < 4; i++) {
      const h = document.createElement("div");
      h.className = "handle";
      h.setAttribute("role", "slider");
      h.setAttribute("aria-label", ["Top left", "Top right", "Bottom right", "Bottom left"][i]! + " corner");
      drag(h, (e) => { corners[i] = frac(e, $("photo")); drawCorners(); });
      stage.append(h);
      handles.push(h);
    }
  }
  corners.forEach(([x, y], i) => { handles[i]!.style.left = `${x * 100}%`; handles[i]!.style.top = `${y * 100}%`; });
  $("quad").setAttribute("points", corners.map(([x, y]) => `${x * 1000},${y * 1000}`).join(" "));
}
$("wholePhoto").onclick = () => { corners = [[0, 0], [1, 0], [1, 1], [0, 1]]; drawCorners(); };
$("straighten").onclick = async (e) => {
  if (!pg) return;
  const body = { corners: corners.map(([x, y]) => [+x.toFixed(4), +y.toFixed(4)]) };
  const np = await busy(e.currentTarget as HTMLButtonElement, "", () => json<Page>(`/projects/${project!.id}/pages/${pg!.id}/corners`, "PUT", body));
  if (np) { setPage(np); await showStep("zones"); }
};

// zones (saved as the user edits them)
let pendingZones = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
const plain = () => zones.map(({ x, y, w, h, mode, review, source }) => ({ x: +x.toFixed(5), y: +y.toFixed(5), w: +w.toFixed(5), h: +h.toFixed(5), mode, ...(review ? { review } : {}), ...(source ? { source } : {}) }));
function zonesChanged() {
  pendingZones = true;
  $("saved").textContent = "Saving…";
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void flushZones(), 800);
}
async function flushZones() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (!pendingZones || !pg || !project) return;
  pendingZones = false;
  try {
    setPage(await json<Page>(`/projects/${project.id}/pages/${pg.id}/zones`, "PUT", { zones: plain() }));
    if (!$("zonesStep").hidden) $("saved").textContent = "Saved";
  } catch (e) {
    $("saved").textContent = "";
    status(`Your zone changes couldn't be saved: ${e instanceof Error ? e.message : String(e)}`, true);
  }
}
window.addEventListener("pagehide", () => void flushZones());

const layer = $("zoneLayer");
function renderZones() {
  layer.textContent = "";
  zones.forEach((z, i) => {
    const d = document.createElement("div");
    d.className = `zone ${z.mode === "color" ? "color" : ""} ${z.review ? "review" : ""} ${i === selected ? "selected" : ""}`;
    place(d, z);
    d.title = z.review ? "Check this zone: it may cover printed text" : "";
    let start: Pt | null = null;
    let orig = { ...z };
    let moved = false;
    drag(d, (e) => {
      // A first tap selects (the overlay is redrawn with the resize grips); a selected zone moves with the pointer.
      if (i !== selected) { select(i); return; }
      const p = frac(e, layer);
      if (!start) { start = p; orig = { ...zones[i]! }; return; }
      const nz = zones[i]!;
      nz.x = Math.min(1 - nz.w, Math.max(0, orig.x + p[0] - start[0]));
      nz.y = Math.min(1 - nz.h, Math.max(0, orig.y + p[1] - start[1]));
      moved = true;
      place(d, nz);
    }, () => { start = null; if (moved) { moved = false; zonesChanged(); } });
    if (i === selected) {
      for (const corner of ["nw", "ne", "sw", "se"] as const) {
        const g = document.createElement("div");
        g.className = `grip ${corner}`;
        drag(g, (e) => {
          const [px, py] = frac(e, layer);
          const nz = zones[i]!;
          let x0 = nz.x, y0 = nz.y, x1 = nz.x + nz.w, y1 = nz.y + nz.h;
          if (corner.includes("w")) x0 = Math.min(px, x1 - 0.005); else x1 = Math.max(px, x0 + 0.005);
          if (corner.includes("n")) y0 = Math.min(py, y1 - 0.004); else y1 = Math.max(py, y0 + 0.004);
          Object.assign(nz, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
          place(d, nz);
        }, zonesChanged);
        d.append(g);
      }
    }
    layer.append(d);
  });
  $("zoneCount").textContent = `${zones.length} zone${zones.length === 1 ? "" : "s"}`;
  $("zoneTools").hidden = selected < 0;
  if (selected >= 0) {
    $("modeClear").setAttribute("aria-pressed", String(zones[selected]!.mode === "clear"));
    $("modeColor").setAttribute("aria-pressed", String(zones[selected]!.mode === "color"));
  }
}
const place = (d: HTMLElement, z: Zone) => Object.assign(d.style, { left: `${z.x * 100}%`, top: `${z.y * 100}%`, width: `${z.w * 100}%`, height: `${z.h * 100}%` });
function select(i: number) { if (selected !== i) { selected = i; renderZones(); } }

let drawing = false;
$("draw").onclick = () => { drawing = !drawing; $("draw").setAttribute("aria-pressed", String(drawing)); layer.classList.toggle("drawing", drawing); };
layer.addEventListener("pointerdown", (e) => {
  if (e.target !== layer) return;
  if (!drawing) { select(-1); return; }
  e.preventDefault();
  layer.setPointerCapture(e.pointerId);
  const a = frac(e, layer);
  const z: Zone = { x: a[0], y: a[1], w: 0.005, h: 0.004, mode: "clear", source: "user" };
  zones.push(z);
  selected = zones.length - 1;
  renderZones();
  const el = layer.lastElementChild as HTMLElement;
  const move = (ev: PointerEvent) => {
    const b = frac(ev, layer);
    Object.assign(z, { x: Math.min(a[0], b[0]), y: Math.min(a[1], b[1]), w: Math.max(0.005, Math.abs(b[0] - a[0])), h: Math.max(0.004, Math.abs(b[1] - a[1])) });
    place(el, z);
  };
  const up = () => {
    layer.removeEventListener("pointermove", move);
    layer.removeEventListener("pointerup", up);
    drawing = false;
    $("draw").setAttribute("aria-pressed", "false");
    layer.classList.remove("drawing");
    renderZones();
    zonesChanged();
  };
  layer.addEventListener("pointermove", move);
  layer.addEventListener("pointerup", up);
});
$("modeClear").onclick = () => { if (selected >= 0) { zones[selected]!.mode = "clear"; renderZones(); zonesChanged(); } };
$("modeColor").onclick = () => { if (selected >= 0) { zones[selected]!.mode = "color"; delete zones[selected]!.review; renderZones(); zonesChanged(); } };
const deleteSelected = () => { if (selected >= 0) { zones.splice(selected, 1); selected = -1; renderZones(); zonesChanged(); } };
$("deleteZone").onclick = deleteSelected;
document.addEventListener("keydown", (e) => {
  if ($("zonesStep").hidden || selected < 0 || (e.target as HTMLElement).tagName === "INPUT") return;
  if (e.key === "Delete" || e.key === "Backspace") deleteSelected();
});
$("clearZones").onclick = () => { zones = []; selected = -1; renderZones(); zonesChanged(); };

async function propose(btn: HTMLButtonElement, ai: boolean) {
  if (!pg) return;
  pendingZones = false;
  const np = await busy(btn, ai ? "Asking the AI…" : "Finding the handwriting (about 10 seconds)…", () => json<Page>(`/projects/${project!.id}/pages/${pg!.id}/propose`, "POST", { ai }));
  if (!np) return;
  setPage(np);
  zones = np.zones.map((z) => ({ ...z }));
  selected = -1;
  renderZones();
  const review = zones.filter((z) => z.review).length;
  status(zones.length ? `${zones.length} zones proposed${ai ? " by the AI" : ""}${review ? `, ${review} to check (orange)` : ""}. Adjust them before cleaning.` : "No handwriting found: draw the zones to clean.");
}
$("detect").onclick = (e) => void propose(e.currentTarget as HTMLButtonElement, false);
$("askAi").onclick = (e) => void propose(e.currentTarget as HTMLButtonElement, true);
$("cleanBtn").onclick = async (e) => {
  if (!pg) return;
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  pendingZones = false;
  const np = await busy(e.currentTarget as HTMLButtonElement, "Cleaning…", () => json<Page>(`/projects/${project!.id}/pages/${pg!.id}/clean`, "POST", { zones: plain() }));
  if (!np) return;
  setPage(np);
  await showStep("result");
};

// result
const compare = $("compare");
const before = (on: boolean) => { $<HTMLImageElement>("result").src = on ? scanUrl : resultUrl; };
compare.addEventListener("pointerdown", () => before(true));
for (const ev of ["pointerup", "pointerleave", "pointercancel"]) compare.addEventListener(ev, () => before(false));
$("pagePdf").onclick = async (e) => {
  if (!pg || !project) return;
  const b = await busy(e.currentTarget as HTMLButtonElement, "Making the PDF…", async () => (await call(`/projects/${project!.id}/pdf?page=${pg!.id}`)).blob());
  if (b) download(b, `${project.title} - page ${pageIndex() + 1}`);
};

void route();
