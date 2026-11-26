import { initAuth, type IlvenAuth } from "@ilven/web-auth";

/** A zone in page fractions; see src/zones.ts. */
type Zone = { x: number; y: number; w: number; h: number; mode: "clear" | "color"; review?: boolean; source?: string };
type Pt = [number, number];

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

// ---------- state ----------
let photo: Blob | null = null;
let photoUrl = "";
let vaultItem: string | null = null;       // the vault item the photo came from (the cleaned page becomes a version of it)
let corners: Pt[] = [];
let page: Blob | null = null;
let pageUrl = "";
let zones: Zone[] = [];
let selected = -1;
let result: Blob | null = null;
let resultUrl = "";
let aiOptIn = false;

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
const post = (path: string, body: Blob) => call(path, { method: "POST", headers: { "content-type": body.type || "image/jpeg" }, body });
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
const swapUrl = (old: string, b: Blob) => { if (old) URL.revokeObjectURL(old); return URL.createObjectURL(b); };
function show(step: 1 | 2 | 3 | 4) {
  ["start", "cornersStep", "zonesStep", "resultStep"].forEach((id, i) => ($(id).hidden = i + 1 !== step));
  ["s1", "s2", "s3", "s4"].forEach((id, i) => (i + 1 === step ? $(id).setAttribute("aria-current", "step") : $(id).removeAttribute("aria-current")));
  window.scrollTo(0, 0);
}
/** Pointer position in fractions of an element's box, clamped to it. */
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

// ---------- step 1: photo ----------
(async () => {
  try { aiOptIn = ((await (await call("/me")).json()) as { aiOptIn: boolean }).aiOptIn; } catch { /* stays off */ }
  $<HTMLInputElement>("aiOptIn").checked = aiOptIn;
})();
$<HTMLInputElement>("aiOptIn").onchange = async (e) => {
  const on = (e.target as HTMLInputElement).checked;
  const r = await busy(null, "Saving…", async () => (await call("/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ aiOptIn: on }) })).json() as Promise<{ aiOptIn: boolean }>);
  aiOptIn = r ? r.aiOptIn : !on;
  $<HTMLInputElement>("aiOptIn").checked = aiOptIn;
};

async function usePhoto(b: Blob, fromVault: string | null, title: string) {
  photo = b;
  vaultItem = fromVault;
  photoUrl = swapUrl(photoUrl, b);
  $<HTMLInputElement>("title").value = title;
  const guess = await busy(null, "Looking for the page…", async () => (await post("/corners", b)).json() as Promise<{ corners: Pt[] }>);
  corners = guess?.corners ?? [[0.02, 0.02], [0.98, 0.02], [0.98, 0.98], [0.02, 0.98]];
  $<HTMLImageElement>("photo").src = photoUrl;
  drawCorners();
  show(2);
}
const today = () => new Date().toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
for (const id of ["camera", "file"]) {
  $<HTMLInputElement>(id).onchange = (e) => {
    const input = e.target as HTMLInputElement;
    const f = input.files?.[0];
    input.value = "";
    if (f) void usePhoto(f, null, `Homework ${today()}`);
  };
}

// vault picker
let vaultCursor: string | null = null;
async function loadVault(more: boolean) {
  const grid = $("vaultItems");
  if (!more) { grid.textContent = ""; vaultCursor = null; }
  const r = await busy(null, "Loading the vault…", async () =>
    (await call(`/vault/items${vaultCursor ? `?cursor=${encodeURIComponent(vaultCursor)}` : ""}`)).json() as Promise<{ items: { id: string; title: string; cleaned: boolean }[]; cursor: string | null }>);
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
    void auth.fetch(`${A}/vault/items/${it.id}/thumb`).then(async (x) => { if (x.ok) img.src = URL.createObjectURL(await x.blob()); });
    const name = document.createElement("span");
    name.textContent = it.title;
    b.append(img, name);
    if (it.cleaned) { const d = document.createElement("span"); d.className = "done"; d.textContent = "Cleaned before"; b.append(d); }
    b.onclick = async () => {
      ($("vaultDialog") as HTMLDialogElement).close();
      const blob = await busy(null, "Opening…", async () => (await call(`/vault/items/${it.id}/photo`)).blob());
      if (blob) await usePhoto(blob, it.id, it.title);
    };
    grid.append(b);
  }
}
$("fromVault").onclick = () => { ($("vaultDialog") as HTMLDialogElement).showModal(); void loadVault(false); };
$("vaultMore").onclick = () => void loadVault(true);

// ---------- step 2: corners ----------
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
$("cornersBack").onclick = () => show(1);
$("wholePhoto").onclick = () => { corners = [[0, 0], [1, 0], [1, 1], [0, 1]]; drawCorners(); };
$("straighten").onclick = async (e) => {
  if (!photo) return;
  const b = await busy(e.currentTarget as HTMLButtonElement, "Straightening the page…", async () =>
    (await post(`/scan?corners=${encodeURIComponent(JSON.stringify(corners.map(([x, y]) => [+x.toFixed(4), +y.toFixed(4)])))}`, photo!)).blob());
  if (!b) return;
  page = b;
  pageUrl = swapUrl(pageUrl, b);
  $<HTMLImageElement>("page").src = pageUrl;
  zones = [];
  selected = -1;
  $("askAi").hidden = !aiOptIn;
  renderZones();
  show(3);
  await detect(null);
};

// ---------- step 3: zones ----------
const layer = $("zoneLayer");
function renderZones() {
  layer.textContent = "";
  zones.forEach((z, i) => {
    const d = document.createElement("div");
    d.className = `zone ${z.mode === "color" ? "color" : ""} ${z.review ? "review" : ""} ${i === selected ? "selected" : ""}`;
    Object.assign(d.style, { left: `${z.x * 100}%`, top: `${z.y * 100}%`, width: `${z.w * 100}%`, height: `${z.h * 100}%` });
    d.title = z.review ? "Check this zone: it may cover printed text" : "";
    // move
    let start: Pt | null = null;
    let orig = { ...z };
    drag(d, (e) => {
      // A first tap selects (the overlay is redrawn with the resize grips); a selected zone moves with the pointer.
      if (i !== selected) { select(i); return; }
      const p = frac(e, layer);
      if (!start) { start = p; orig = { ...zones[i]! }; return; }
      const nz = zones[i]!;
      nz.x = Math.min(1 - nz.w, Math.max(0, orig.x + p[0] - start[0]));
      nz.y = Math.min(1 - nz.h, Math.max(0, orig.y + p[1] - start[1]));
      place(d, nz);
    }, () => { start = null; });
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
        });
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

// draw a new zone (or deselect with a tap on the page)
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
  };
  layer.addEventListener("pointermove", move);
  layer.addEventListener("pointerup", up);
});
$("modeClear").onclick = () => { if (selected >= 0) { zones[selected]!.mode = "clear"; renderZones(); } };
$("modeColor").onclick = () => { if (selected >= 0) { zones[selected]!.mode = "color"; delete zones[selected]!.review; renderZones(); } };
$("deleteZone").onclick = () => { if (selected >= 0) { zones.splice(selected, 1); selected = -1; renderZones(); } };
document.addEventListener("keydown", (e) => {
  if ($("zonesStep").hidden || selected < 0 || (e.target as HTMLElement).tagName === "INPUT") return;
  if (e.key === "Delete" || e.key === "Backspace") { zones.splice(selected, 1); selected = -1; renderZones(); }
});
$("clearZones").onclick = () => { zones = []; selected = -1; renderZones(); };

async function detect(btn: HTMLButtonElement | null) {
  if (!page) return;
  const r = await busy(btn, "Finding the handwriting (about 10 seconds)…", async () => (await post("/propose", page!)).json() as Promise<{ zones: Zone[] }>);
  if (!r) return;
  zones = r.zones.map((z) => ({ ...z, mode: z.mode === "color" ? "color" : "clear", source: "local" }));
  selected = -1;
  renderZones();
  status(zones.length ? `${zones.length} zones proposed: check them, adjust, add the missing ones.` : "No handwriting found: draw the zones to clean.");
}
$("detect").onclick = (e) => void detect(e.currentTarget as HTMLButtonElement);
$("askAi").onclick = async (e) => {
  if (!page) return;
  const r = await busy(e.currentTarget as HTMLButtonElement, "Asking the AI…", async () => (await post("/propose-ai", page!)).json() as Promise<{ zones: Zone[] }>);
  if (!r) return;
  zones = r.zones;
  selected = -1;
  renderZones();
  const review = zones.filter((z) => z.review).length;
  status(`${zones.length} zones proposed by the AI${review ? `, ${review} to check (orange)` : ""}. Adjust them before cleaning.`);
};
$("zonesBack").onclick = () => show(2);
$("cleanBtn").onclick = async (e) => {
  if (!page) return;
  const body = zones.map(({ x, y, w, h, mode }) => ({ x: +x.toFixed(5), y: +y.toFixed(5), w: +w.toFixed(5), h: +h.toFixed(5), mode }));
  const b = await busy(e.currentTarget as HTMLButtonElement, "Cleaning…", async () => (await post(`/clean?zones=${encodeURIComponent(JSON.stringify(body))}`, page!)).blob());
  if (!b) return;
  result = b;
  resultUrl = swapUrl(resultUrl, b);
  $<HTMLImageElement>("result").src = resultUrl;
  show(4);
};

// ---------- step 4: result ----------
$("resultBack").onclick = () => show(3);
const compare = $("compare");
const before = (on: boolean) => { $<HTMLImageElement>("result").src = on ? pageUrl : resultUrl; };
compare.addEventListener("pointerdown", () => before(true));
for (const ev of ["pointerup", "pointerleave", "pointercancel"]) compare.addEventListener(ev, () => before(false));
$("pdf").onclick = async (e) => {
  if (!result) return;
  const b = await busy(e.currentTarget as HTMLButtonElement, "Making the PDF…", async () => (await post("/pdf", result!)).blob());
  if (!b) return;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(b);
  a.download = `${($<HTMLInputElement>("title").value || "homework").replace(/[^\p{L}\p{N} _-]+/gu, "").trim() || "homework"}.pdf`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
};
$("save").onclick = async (e) => {
  if (!result || !photo) return;
  const title = $<HTMLInputElement>("title").value.trim() || `Homework ${today()}`;
  const done = await busy(e.currentTarget as HTMLButtonElement, "Saving to the vault…", async () => {
    // The photo as taken stays the first version (to clean it again later); the cleaned page is the next one.
    if (!vaultItem) vaultItem = ((await (await post(`/vault/items?title=${encodeURIComponent(title)}`, photo!)).json()) as { id: string }).id;
    await post(`/vault/items/${vaultItem}/clean?zones=${zones.length}`, result!);
    return true;
  });
  if (done) status("Saved to your vault: the photo, then the cleaned page as its latest version.");
};
