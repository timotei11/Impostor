"use strict";
/* Browserul nu cunoaște niciodată cuvintele dinainte. Le cere serverului unul
   câte unul, abia după ce jucătorul curent apasă butonul de dezvăluire. */

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const root = document.documentElement;
const readJson = (id) => { const el = document.getElementById(id); return el ? JSON.parse(el.textContent) : null; };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const translations = readJson("translations") || {};
const t = (text, values = {}) =>
  (translations[text] || text).replace(/\{(\w+)\}/g, (match, key) => (key in values ? values[key] : match));

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key in el) el[key] = value; else el.setAttribute(key, value);
  }
  el.append(...children.filter((child) => child !== null && child !== undefined));
  return el;
}
function icon(name, cls = "") {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", `icon ${cls}`);
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `${root.dataset.icons}#${name}`);
  svg.append(use);
  return svg;
}

/* Micșorează textul până când încape cel mai lung cuvânt din el și, dacă se dă
   `box`, până când tot conținutul încape pe înălțime. */
function fit(el, max, min = 24, box = null) {
  el.style.overflowWrap = "normal";
  let size = max;
  el.style.fontSize = `${size}px`;
  const tooBig = () => el.scrollWidth > el.clientWidth + 1 || (box && box.scrollHeight > box.clientHeight + 1);
  while (size > min && tooBig()) el.style.fontSize = `${(size -= 2)}px`;
  if (el.scrollWidth > el.clientWidth + 1) el.style.overflowWrap = "anywhere";
}
const nameSize = () => (innerHeight < 620 ? 52 : 68);

/* --- Schimbarea ecranelor, fără reîncărcarea paginii ---
   Serverul trimite pagini obișnuite; de aici se înlocuiește doar conținutul, ca
   muzica să continue. Tot ce ține de un ecran se oprește când se schimbă. */
let page = new AbortController();
let going = null;
const on = (target, type, handler) => target.addEventListener(type, handler, { signal: page.signal });
function every(ms, task) {
  const id = setInterval(task, ms);
  page.signal.addEventListener("abort", () => clearInterval(id));
}
async function go(url, { push = false } = {}) {
  const target = new URL(url, location.href).href;
  if (going === target) return;
  going = target;
  try {
    const response = await fetch(target, { cache: "no-store" });
    const next = new DOMParser().parseFromString(await response.text(), "text/html");
    if (going !== target) return; // între timp s-a cerut alt ecran
    const app = next.querySelector(".app");
    if (!app) throw new Error("pagină necunoscută");
    page.abort();
    page = new AbortController();
    busy = false;
    history[push ? "pushState" : "replaceState"](null, "", response.url + new URL(target).hash);
    document.title = next.title;
    document.body.dataset.page = next.body.dataset.page;
    $(".app").replaceWith(document.adoptNode(app));
    scrollTo(0, 0);
    startPage();
  } catch {
    location.href = target; // fără conexiune sau răspuns neașteptat: încărcare obișnuită
  } finally {
    if (going === target) going = null;
  }
}

/* --- Preferințe de pe telefon --- */
const device = {
  get(key) { try { return localStorage.getItem(`impostor.${key}`) !== "off"; } catch { return true; } },
  set(key, on) { try { localStorage.setItem(`impostor.${key}`, on ? "on" : "off"); } catch { /* mod privat */ } },
};

/* --- Mesaje și server --- */
let toastTimer;
function toast(message) {
  const el = $("#toast");
  el.textContent = message;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 3200);
}
async function post(path, data = {}) {
  let response;
  try {
    response = await fetch(`${root.dataset.root}/api/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
      cache: "no-store",
      signal: AbortSignal.timeout?.(15000), // o cerere pierdută nu blochează butoanele
    });
  } catch {
    throw { error: t("Nu există conexiune la internet. Verifică și încearcă din nou.") };
  }
  const body = await response.json().catch(() => null);
  if (!response.ok || !body) throw body || { error: t("Serverul nu a răspuns. Încearcă din nou.") };
  return body;
}

/* --- Starea partidei --- */
let state = null;
let render = () => {};  // desenează un pas nou
let refresh = () => {}; // actualizează ce s-a schimbat la ceilalți, fără să strice ce faci tu
let busy = false;
let epoch = 0;          // răspunsurile cerute înainte de ultima acțiune se ignoră

function update(next) {
  const fresh = next.step !== state.step || next.phase !== state.phase;
  if (next.multi && next.isHost !== state.isHost) sound.scene(1, next.isHost);
  state = next;
  if (next.page !== document.body.dataset.page) go(next.url);
  else if (fresh) render();
  else refresh();
}
async function act(name, data = {}) {
  if (busy) return null;
  busy = true;
  const { signal } = page;
  try {
    const body = await post(`action/${name}`, { ...data, step: state.step });
    return signal.aborted ? null : body;
  } catch (problem) {
    if (signal.aborted) return null;
    if (problem.url) go(problem.url);
    else if (problem.state) update(problem.state);
    else toast(problem.error);
    return null;
  } finally {
    if (!signal.aborted) busy = false;
    epoch += 1;
  }
}
async function step(name, data) {
  const body = await act(name, data);
  if (body) update(body.state);
  return Boolean(body);
}

/* În camere, fiecare telefon întreabă serverul ce s-a mai schimbat. */
function follow() {
  let timer;
  let failures = 0;
  const { signal } = page;
  const ask = async () => {
    clearTimeout(timer);
    if (document.hidden || signal.aborted) return;
    const asked = epoch;
    const start = performance.now();
    try {
      const response = await fetch(`${root.dataset.root}/api/room?v=${encodeURIComponent(state.v)}`, { cache: "no-store" });
      const body = await response.json();
      if (signal.aborted) return;
      if (body.gone) { go(body.url); return; }
      if (body.state && !busy && asked === epoch) update(body.state);
      failures = 0;
    } catch {
      if (signal.aborted) return;
      failures += 1;
      if (failures === 3) toast(t("Conexiunea e slabă. Încerc din nou."));
    }
    // Dacă serverul răspunde greu, telefoanele întreabă mai rar, ca să își revină.
    const delay = Math.min(5000, Math.max(1500, (performance.now() - start) * 6));
    timer = setTimeout(ask, failures ? 4000 : delay);
  };
  on(document, "visibilitychange", ask);
  signal.addEventListener("abort", () => clearTimeout(timer));
  timer = setTimeout(ask, 1500);
}

const nameOf = (index) => state.players[index];
const hostName = () => state.members[state.host].name;
const leads = () => !state.multi || state.isHost;
const show = (id) => $$(".phase").forEach((el) => { el.hidden = el.id !== id; });
const pips = (done, total) => $("#pips").replaceChildren(
  ...Array.from({ length: total }, (_, i) => h("i", { className: i < done ? "done" : i === done ? "now" : "" })));
const paintCategory = () => $$("[data-category]").forEach((el) => {
  el.textContent = state.category ? t("Categoria: {name}", { name: state.category }) : "";
});
/* Arată butoanele celui care conduce sau, celorlalți, pe cine așteaptă. */
function lead(buttons, text, waiting = $("#waiting")) {
  buttons.forEach((id) => { $(id).hidden = !leads(); });
  waiting.hidden = leads();
  waiting.textContent = leads() ? "" : text;
}

function setupGameChrome() {
  const dialog = $("#quit-dialog");
  $("#quit").addEventListener("click", () => dialog.showModal());
  $("#quit-no").addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", (event) => { if (event.target === dialog) dialog.close(); });
  $("#quit-yes").addEventListener("click", async () => {
    try { go((await post("quit")).url); } catch (problem) { toast(problem.error); }
  });
  // Ecranul rămâne aprins cât timp grupul discută.
  const keepAwake = () => { if (!document.hidden) navigator.wakeLock?.request("screen").catch(() => {}); };
  keepAwake();
  on(document, "visibilitychange", keepAwake);
  if (state.multi) { setupPeek(); follow(); }
}

/* Dezvăluie ceva doar cât timp degetul stă apăsat. Cuvântul se cere la prima
   apăsare și dispare de pe ecran la ridicare, la blocarea telefonului sau la ieșire. */
function holdable(el, { enabled = () => true, reveal, cover, ready = () => {} }) {
  let held = false;
  let loaded = null;  // { key, secret }: valabil doar pentru jucătorul și runda curentă
  let loading = null;
  const keyNow = () => (state.multi ? `r${state.round}` : `s${state.step}`);
  const showing = () => held && loaded?.key === keyNow() && !document.hidden;

  /* O singură cerere pentru fiecare jucător. Dacă ridici degetul înainte să vină
     răspunsul, cuvântul e deja aici la următoarea apăsare. */
  const load = async () => {
    const key = keyNow();
    if (loading === key) return;
    loading = key;
    el.classList.add("loading");
    try {
      const secret = await post("action/reveal", { step: state.step });
      if (key !== keyNow()) return; // între timp a venit rândul altcuiva
      loaded = { key, secret };
      if (showing()) reveal(secret); else ready();
    } catch (problem) {
      if (problem.state) update(problem.state); else if (problem.error) toast(problem.error);
    } finally {
      if (loading === key) { loading = null; el.classList.remove("loading"); }
    }
  };
  const press = () => {
    if (held || !enabled()) return;
    held = true;
    el.classList.add("pressing");
    if (loaded?.key !== keyNow()) loaded = null; // cuvântul altui jucător nu se păstrează
    if (showing()) reveal(loaded.secret); else load();
  };
  const release = () => {
    if (!held) return;
    held = false;
    el.classList.remove("pressing");
    cover();
  };
  el.addEventListener("pointerdown", (event) => {
    if (event.button) return;
    try { el.setPointerCapture(event.pointerId); } catch { /* degetul s-a ridicat deja */ }
    press();
  });
  for (const name of ["pointerup", "pointercancel", "lostpointercapture", "blur"]) el.addEventListener(name, release);
  // Altfel iPhone-ul ia a doua apăsare lungă drept selectare de text și o întrerupe.
  el.addEventListener("touchstart", (event) => event.preventDefault(), { passive: false });
  el.addEventListener("contextmenu", (event) => event.preventDefault());
  el.addEventListener("keydown", (event) => {
    if (event.key === " " || event.key === "Enter") { event.preventDefault(); press(); }
  });
  el.addEventListener("keyup", release);
  on(document, "visibilitychange", () => { if (document.hidden) release(); });
  on(window, "pagehide", release);
  page.signal.addEventListener("abort", () => { release(); loaded = null; });
}

function setupPeek() {
  const peek = $("#peek");
  const text = $("#peek-text");
  const label = text.textContent;
  holdable(peek, {
    reveal(secret) {
      peek.classList.toggle("odd", Boolean(secret.impostor));
      text.textContent = secret.word === null ? t("Tu ești impostorul")
        : secret.impostor ? t("Impostor: {word}", { word: secret.word }) : secret.word;
    },
    cover() { text.textContent = label; peek.classList.remove("odd"); },
  });
}
const paintPeek = () => {
  if ($("#peek")) $("#peek").hidden = !["clues", "discuss", "vote", "vote_ready"].includes(state.phase);
};

/* --- Pagini --- */
const PAGES = {
  home() {
    const letters = $$("#logo b");
    let odd = -1;
    const swap = () => {
      let next;
      do next = Math.floor(Math.random() * letters.length); while (next === odd);
      letters.forEach((letter, i) => letter.classList.toggle("odd", i === next));
      odd = next;
    };
    setTimeout(swap, 500);
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) every(4200, swap);
  },

  setup() {
    const { prefs, rules, multi, editing, lobby } = readJson("setup-data");
    const names = [...prefs.players];
    const list = $("#players");
    const chosen = (name) => $(`input[name=${name}]:checked`)?.value;
    const most = () => (multi ? 3 : rules.maxImpostors[names.length]);
    let impostors = prefs.impostors;
    let rounds = prefs.rounds;
    let saveTimer = null;
    const save = () => { saveTimer = null; post("prefs", collect()).catch(() => {}); };
    page.signal.addEventListener("abort", () => { // ultima schimbare nu se pierde la ieșire
      if (saveTimer !== null) { clearTimeout(saveTimer); save(); }
    });

    const defaultName = () => {
      const taken = new Set(names.map((name) => name.trim().toLowerCase()));
      for (let n = 1; ; n++) {
        const name = t("Jucător {n}", { n });
        if (!taken.has(name.toLowerCase())) return name;
      }
    };
    const collect = () => ({
      mode: chosen("mode"), rounds, categories: picked(),
      impostors: chosen("mode") === "classic" ? 1 : impostors,
      show_role: $("#show-role").checked, hints: $("#hints").checked, final_guess: $("#final-guess").checked,
      ...(multi ? { laps: Number(chosen("laps")), timer: Number(chosen("timer")) } : { players: names }),
    });
    const cleanNames = () => names.map((name) => name.trim().toLowerCase());
    const problem = () => {
      if (!picked().length) return t("Alege cel puțin o categorie.");
      if (multi) {
        if (editing) return "";
        if (!$("#my-name").value.trim()) return t("Scrie-ți numele.");
        return $("#password").value.trim().length < 3 ? t("Alege o parolă de cel puțin 3 caractere.") : "";
      }
      const clean = cleanNames();
      return clean.every((name, i) => name && clean.indexOf(name) === i) ? "" : t("Două nume sunt la fel. Schimbă unul.");
    };
    const changed = () => {
      paint();
      clearTimeout(saveTimer);
      saveTimer = !multi && !problem() ? setTimeout(save, 500) : null;
    };

    function drawPlayers() {
      list.replaceChildren(...names.map((name, i) => {
        const input = h("input", {
          value: name, maxLength: rules.maxName, enterKeyHint: "next", autocomplete: "off",
          "aria-label": t("Numele jucătorului {n}", { n: i + 1 }),
        });
        input.addEventListener("focus", () => input.select());
        input.addEventListener("input", () => { names[i] = input.value; changed(); });
        input.addEventListener("blur", () => {
          if (!input.value.trim()) { names[i] = ""; input.value = names[i] = defaultName(); changed(); }
        });
        input.addEventListener("keydown", (event) => {
          if (event.key !== "Enter") return;
          const next = $$("input", list)[i + 1];
          if (next) next.focus(); else input.blur();
        });
        const remove = h("button", {
          type: "button", disabled: names.length <= rules.min, "aria-label": t("Scoate jucătorul {name}", { name }),
        }, icon("x"));
        remove.addEventListener("click", () => { names.splice(i, 1); drawPlayers(); changed(); });
        return h("li", {}, input, remove);
      }));
    }
    function paint() {
      const mode = chosen("mode");
      impostors = Math.max(1, Math.min(most(), impostors));
      const count = mode === "classic" ? 1 : impostors;
      $("#impostor-row").hidden = mode === "classic";
      $("#role-row").hidden = mode === "mystery"; // acolo știe oricum
      setStepper("#impostor-count", impostors, 1, most());
      setStepper("#round-count", rounds, 1, rules.maxRounds);
      $("#impostor-note").textContent = multi
        ? t("2 impostori: de la 5 jucători. 3 impostori: de la 7.")
        : most() === 1 ? t("Pentru 2 impostori vă trebuie 5 jucători.")
          : most() === 2 ? t("Pentru 3 impostori vă trebuie 7 jucători.") : t("De la 1 la 3.");
      if (!multi) {
        setStepper("#player-count", names.length, rules.min, rules.max);
        const clean = cleanNames();
        $$("input", list).forEach((input, i) => input.classList.toggle("bad", clean.indexOf(clean[i]) !== i));
      }
      const categories = picked().length;
      $("#summary").textContent = problem() || [
        multi ? "" : t("{n} jucători", { n: names.length }),
        count === 1 ? t("un impostor") : t("{n} impostori", { n: count }),
        categories === 1 ? t("o categorie") : t("{n} categorii", { n: categories }),
      ].filter(Boolean).join(", ");
      $("#start").disabled = Boolean(problem());
    }

    const picked = setupCategories(changed);
    if (!multi) {
      onStep("#player-count", (delta) => {
        if (delta > 0) names.push(defaultName()); else names.pop();
        drawPlayers();
        changed();
      });
      drawPlayers();
    } else if (!editing) {
      ["#my-name", "#password"].forEach((id) => $(id).addEventListener("input", paint));
    }
    onStep("#impostor-count", (delta) => { impostors += delta; changed(); });
    onStep("#round-count", (delta) => { rounds += delta; changed(); });
    $$("input[type=radio], .switch").forEach((el) => el.addEventListener("change", changed));
    $("#start").addEventListener("click", async (event) => {
      const button = event.currentTarget;
      clearTimeout(saveTimer);
      saveTimer = null;
      button.disabled = true;
      try {
        if (editing) { await post("prefs", collect()); go(lobby); }
        else if (multi) {
          go((await post("room/create", { ...collect(), name: $("#my-name").value, password: $("#password").value })).url);
        } else go((await post("start", collect())).state.url);
      } catch (error) { toast(error.error); button.disabled = false; }
    });
    paint();
  },

  join() {
    const box = $("#rooms");
    const button = $("#join-form .btn");
    let { rooms, chosen, invite } = readJson("rooms-data");
    let sending = false;
    const draw = () => {
      if (invite) { button.disabled = sending; return; } // vine din link: camera e deja aleasă
      const open = rooms.filter((room) => !room.playing);
      if (!open.some((room) => room.code === chosen)) chosen = open.length === 1 ? open[0].code : "";
      button.disabled = sending || !chosen;
      button.textContent = chosen || !open.length ? t("Intră") : t("Alege o cameră");
      box.replaceChildren(...(rooms.length ? rooms.map((room) => {
        const card = h("button", { type: "button", className: "room", disabled: room.playing, "aria-pressed": String(chosen === room.code) },
          h("strong", { textContent: t("Camera lui {name}", { name: room.owner }) }),
          h("span", { textContent: room.playing ? t("Joacă acum") : room.players === 1 ? t("1 jucător") : t("{n} jucători", { n: room.players }) }));
        card.addEventListener("click", () => {
          chosen = room.code;
          draw();
          ($("#my-name").value ? $("#password") : $("#my-name")).focus();
        });
        return card;
      }) : [h("p", { className: "muted", textContent: t("Nicio cameră deschisă acum. Când cineva creează una, apare aici.") })]));
    };
    draw();
    every(3000, async () => {
      if (document.hidden || invite) return;
      try {
        const next = (await (await fetch(`${root.dataset.root}/api/rooms`, { cache: "no-store" })).json()).rooms;
        // Lista nu se redesenează degeaba, ca să nu dispară butonul de sub deget.
        if (JSON.stringify(next) !== JSON.stringify(rooms)) { rooms = next; draw(); }
      } catch { /* încercăm data viitoare */ }
    });
    $("#join-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      sending = true;
      draw();
      try {
        go((await post("room/join", { code: chosen, invite, name: $("#my-name").value, password: $("#password")?.value })).url);
      } catch (problem) { toast(problem.error); sending = false; draw(); }
    });
  },

  lobby() {
    const start = $("#start");
    const eye = $("#show-password");
    let visible = false;
    const paintPassword = () => {
      $("#room-password").textContent = visible ? state.password : "•".repeat(6);
      eye.replaceChildren(icon(visible ? "eye-off" : "eye"));
      eye.setAttribute("aria-label", visible ? t("Ascunde parola") : t("Arată parola"));
    };
    eye.addEventListener("click", () => { visible = !visible; paintPassword(); });
    refresh = () => {
      const { members, prefs, me } = state;
      const count = members.length;
      $("#lobby-owner").textContent = hostName();
      fit($("#lobby-owner"), nameSize());
      paintPassword();
      $("#member-count").textContent = count === 1 ? t("Un jucător") : t("{n} jucători", { n: count });
      $("#members").replaceChildren(...members.map((member, i) => {
        const kick = state.isHost && i !== me
          ? h("button", { type: "button", "aria-label": t("Scoate jucătorul {name}", { name: member.name }) }, icon("x")) : null;
        kick?.addEventListener("click", async () => {
          try { update((await post("room/kick", { name: member.name })).state); } catch (problem) { toast(problem.error); }
        });
        return h("li", { className: member.online ? "" : "away" }, h("i", {}),
          h("span", { textContent: i === me ? t("{name} (tu)", { name: member.name }) : member.name }),
          i === state.host ? icon("crown") : null,
          member.online ? null : h("small", { textContent: t("inactiv") }), kick);
      }));
      const mode = { classic: "Classic", custom: "Custom", mystery: "Mystery" }[prefs.mode];
      $("#room-rules").textContent = [mode,
        prefs.impostors === 1 ? t("un impostor") : t("{n} impostori", { n: prefs.impostors }),
        prefs.rounds === 1 ? t("o rundă") : t("{n} runde", { n: prefs.rounds }),
        prefs.categories === 1 ? t("o categorie") : t("{n} categorii", { n: prefs.categories }),
        prefs.timer ? t("{n} s pe indiciu", { n: prefs.timer }) : ""].filter(Boolean).join(", ");
      const missing = state.needed - count;
      start.hidden = $("#edit").hidden = !state.isHost;
      start.disabled = missing > 0;
      const waiting = missing === 1 ? t("Mai trebuie un jucător.") : missing > 1 ? t("Mai trebuie {n} jucători.", { n: missing })
        : state.isHost ? "" : t("Așteptăm ca {name} să înceapă jocul.", { name: hostName() });
      $("#waiting").textContent = waiting;
      $("#waiting").hidden = !waiting;
    };
    render = refresh;
    start.addEventListener("click", () => step("start"));
    $("#share").addEventListener("click", async () => {
      const url = location.origin + state.invite;
      try {
        if (navigator.share) await navigator.share({ title: "IMPOSTOR", text: t("Intră în camera lui {name}", { name: hostName() }), url });
        else { await copy(url); toast(t("Link copiat. Cine îl deschide intră fără parolă.")); }
      } catch { /* s-a răzgândit */ }
    });
    render();
  },

  categories() {
    const save = $("#save");
    const picked = setupCategories(paint);
    function paint() {
      const chosen = picked().length;
      save.disabled = !chosen;
      $("#summary").textContent = !chosen ? t("Alege cel puțin o categorie.")
        : chosen === 1 ? t("O categorie aleasă") : t("{n} categorii alese", { n: chosen });
    }
    save.addEventListener("click", async () => {
      save.disabled = true;
      try { await post("prefs", { categories: picked() }); go(save.dataset.back); }
      catch (problem) { toast(problem.error); save.disabled = false; }
    });
    paint();
  },

  settings() {
    for (const key of ["music", "effects", "vibrate"]) {
      const toggle = $(`#set-${key}`);
      const slider = $(`#level-${key}`);
      const paint = () => {
        slider.disabled = !toggle.checked;
        slider.style.setProperty("--fill", `${slider.value}%`);
      };
      const sample = () => {
        if (key === "effects") sound.play("turn");
        if (key === "vibrate") sound.buzz([60, 60, 60]);
      };
      toggle.checked = sound.enabled[key];
      slider.value = sound.levels[key];
      toggle.addEventListener("change", () => { sound.set(key, { on: toggle.checked }); paint(); sample(); });
      slider.addEventListener("input", () => { sound.set(key, { level: Number(slider.value) }); paint(); });
      slider.addEventListener("change", sample);
      paint();
    }
    // Pe iPhone, puterea vibrației este fixă.
    $("#level-vibrate").hidden = $("#vibrate-android").hidden = !sound.canVibrate;
    $("#vibrate-iphone").hidden = sound.canVibrate;
    const motion = $("#set-motion");
    motion.checked = device.get("motion");
    motion.addEventListener("change", () => { device.set("motion", motion.checked); crowd(); });
  },

  stats() {
    const dialog = $("#reset-dialog");
    if (!dialog) return;
    $("#reset-stats").addEventListener("click", () => dialog.showModal());
    $("#reset-no").addEventListener("click", () => dialog.close());
    $("#reset-yes").addEventListener("click", async () => {
      try { await post("stats/reset"); go(location.href); } catch (problem) { toast(problem.error); }
    });
  },

  reveal() {
    const card = $("#card");
    const front = $("#card-front");
    const button = $("#main-action");
    const turn = $("#turn");
    const hint = $(".card-press span:not(.card-loading)");
    const hintText = hint.textContent;
    let moving = false;
    const { signal } = page;

    const odd = Math.floor(Math.random() * 25);
    $("#card-grid").append(...Array.from({ length: 25 }, (_, i) => h("i", { className: i === odd ? "odd" : "" })));

    holdable(card, {
      enabled: () => !moving,
      reveal(secret) {
        const impostor = secret.impostor === true;
        const big = h("div", { className: "secret", textContent: impostor ? t("Tu ești impostorul") : secret.word });
        const category = state.category ? t("Categoria: {name}", { name: state.category }) : "";
        front.replaceChildren(big);
        if (impostor) {
          front.append(h("p", { className: "own-word", textContent: secret.word === null
            ? t("Nu ai niciun cuvânt. Improvizează.") : t("Cuvântul tău: {word}", { word: secret.word }) }));
        }
        if (category) front.append(h("p", { textContent: category }));
        card.classList.toggle("odd", impostor);
        fit(big, impostor ? 72 : 92, 24, front);
        card.classList.add("open");
        button.disabled = false;
        sound.play("reveal"); // la fel pentru toți, ca să nu se audă cine e impostorul
        sound.buzz(25);
      },
      cover() { front.replaceChildren(); card.classList.remove("open"); },
      ready() { hint.textContent = t("Cuvântul e gata. Ține apăsat din nou."); },
    });

    refresh = () => {
      if (!state.multi) return;
      const ready = state.ready.includes(state.me);
      const missing = state.players.map((_, i) => i).filter((i) => !state.ready.includes(i) && !state.gone.includes(i));
      pips(state.ready.length, state.players.length);
      button.hidden = ready;
      $("#waiting").hidden = !ready;
      $("#waiting").textContent = t("Așteptăm: {names}", { names: missing.map(nameOf).join(", ") });
      $("#force").hidden = !(ready && state.isHost && missing.length);
    };
    render = () => {
      const player = state.multi ? state.me : state.current;
      button.disabled = true;
      hint.textContent = hintText;
      button.textContent = state.multi ? t("Am văzut, sunt gata")
        : state.current + 1 < state.players.length ? t("Am văzut, dau mai departe") : t("Am văzut, gata");
      $("#pass-text").textContent = state.multi ? t("Cuvântul tău,") : t("Pasează telefonul către");
      $("#name").textContent = nameOf(player);
      fit($("#name"), nameSize());
      if (!state.multi) pips(state.current, state.players.length);
      refresh();
    };

    button.addEventListener("click", async () => {
      if (moving) return;
      if (state.multi) { await step("ready"); return; }
      moving = true;
      const body = await act("hide");
      if (body) {
        sound.play("hide");
        turn.classList.add("out");
        await wait(260);
        if (signal.aborted) return;
        update(body.state);
        if (body.state.page !== "reveal") return;
        turn.classList.replace("out", "in");
        await wait(460);
        turn.classList.remove("in");
      }
      moving = false;
    });
    $("#force").addEventListener("click", () => step("force"));
    render();
  },

  game() {
    const clock = $("#clock");
    const ring = $("#clock-ring");
    let ticker;
    page.signal.addEventListener("abort", () => clearInterval(ticker));

    function startClock() {
      clearInterval(ticker);
      clock.hidden = !state.timer;
      if (!state.timer) return;
      const end = performance.now() + state.left * 1000;
      const total = state.timer;
      let shown = null;
      const paint = () => {
        const left = Math.max(0, (end - performance.now()) / 1000);
        const seconds = Math.ceil(left);
        ring.style.strokeDashoffset = 339.3 * (1 - left / total);
        if (seconds === shown) return;
        clock.classList.toggle("low", seconds <= 3);
        $("#clock-text").textContent = seconds;
        $("#clock-note").textContent = seconds ? t("secunde") : t("Timpul a expirat");
        if (shown !== null && seconds <= 3 && seconds > 0) sound.play("tick");
        if (!seconds) {
          clearInterval(ticker);
          if (shown !== null) { sound.play("timeout"); sound.buzz([120, 80, 120]); }
          
        }
        shown = seconds;
      };
      ticker = setInterval(paint, 100);
      paint();
    }

    refresh = () => {
      paintPeek();
      if (state.phase === "clues") {
        const current = state.order[state.turn];
        const following = state.order.slice(state.turn + 1).find((i) => !state.gone.includes(i));
        const mine = current === state.me;
        const lastLap = state.lap >= (state.laps || state.lap);
        $("#next").hidden = !mine;
        $("#next").textContent = following !== undefined ? t("Mai departe, spre {name}", { name: nameOf(following) })
          : lastLap ? t("Gata, la discuții") : t("Gata, turul următor");
        $("#skip").hidden = mine || !state.isHost;
        $("#skip").textContent = t("Treci peste {name}", { name: nameOf(current) });
        $("#queue").replaceChildren(...state.order.map((player, i) => h("li", {
          textContent: nameOf(player),
          className: state.gone.includes(player) ? "out" : i < state.turn ? "done" : i === state.turn ? "now" : "",
        })));
      } else {
        lead(["#start-vote"], t("{name} pornește votul când sunteți gata.", { name: state.multi ? hostName() : "" }));
        $("#more-clues").hidden = !(state.moreClues && leads());
      }
    };
    render = () => {
      clearInterval(ticker);
      paintCategory();
      if (state.phase === "clues") {
        const current = state.order[state.turn];
        const mine = current === state.me;
        show("clues");
        $("#clues").classList.toggle("mine", mine);
        $("#turn-lead").textContent = state.laps > 1 ? t("Turul {a} din {b}", { a: state.lap, b: state.laps })
          : state.lap > 1 ? t("Turul {a}", { a: state.lap }) : "";
        $("#name").textContent = mine ? t("E rândul tău") : nameOf(current);
        $("#ask").textContent = mine ? t("Spune un indiciu") : t("spune un indiciu");
        fit($("#name"), nameSize());
        if (mine) { sound.play("turn"); sound.buzz([40, 60, 40]); }
        
        startClock();
      } else {
        const remaining = state.impostorCount - state.caught.length;
        show("discuss");
        $("#discuss-title").textContent = state.caught.length ? t("Mai e cineva printre voi")
          : state.impostorCount > 1 ? t("Cine sunt impostorii?") : t("Cine e impostorul?");
        fit($("#discuss-title"), nameSize());
        $("#discuss-text").textContent = state.caught.length
          ? (remaining === 1 ? t("A mai rămas un impostor. Discutați din nou, fără cei prinși.")
            : t("Au mai rămas {n} impostori. Discutați din nou, fără cei prinși.", { n: remaining }))
          : state.multi ? t("Comparați indiciile. Cine a fost prea vag? Cine a ezitat?")
            : t("Spuneți-vă indiciile și discutați între voi. Când sunteți gata, începeți votul.");
        $("#discuss-players").replaceChildren(...state.players.map((name, i) =>
          h("li", { textContent: name, className: state.caught.includes(i) || state.gone.includes(i) ? "out" : "" })));
      }
      refresh();
      scrollTo(0, 0);
    };
    $("#next").addEventListener("click", () => step("next"));
    $("#skip").addEventListener("click", () => step("next"));
    $("#start-vote").addEventListener("click", () => step("start-vote"));
    $("#more-clues").addEventListener("click", () => step("more-clues"));
    render();
  },

  voting() {
    let choice = null;
    let counting = 0;
    const cast = $("#cast");
    const next = $("#continue");

    const voted = () => state.multi && state.vote.voted.includes(state.me);
    const canVote = () => !state.multi || state.vote.voters.includes(state.me);

    function drawBallot() {
      const { voter, candidates, runoff } = state.vote;
      const self = state.multi ? state.me : voter;
      choice = null;
      show("vote");
      $("#voter").textContent = state.multi ? "" : t("Votează {name}", { name: nameOf(voter) });
      $("#vote-ask").textContent = state.impostorCount > 1 ? t("Cine crezi că este impostor?") : t("Cine crezi că este impostorul?");
      $("#vote-note").textContent = runoff ? t("A fost egalitate. Alege doar dintre ei.") : "";
      cast.disabled = true;
      cast.textContent = t("Alege un suspect");
      $("#ballot").replaceChildren(...candidates.filter((c) => c !== self).map((candidate) => {
        const button = h("button", { type: "button", textContent: nameOf(candidate), "aria-pressed": "false" });
        button.addEventListener("click", () => {
          choice = candidate;
          $$("#ballot button").forEach((b) => b.setAttribute("aria-pressed", String(b === button)));
          cast.disabled = false;
          cast.textContent = t("Votez {name}", { name: nameOf(candidate) });
        });
        return button;
      }));
    }

    async function drawOutcome() {
      const { tally, ballots, outcome, target, leaders, left } = state.voteResult;
      const verdict = $("#verdict");
      const run = ++counting;
      const { signal } = page;
      show("outcome");
      next.disabled = true;
      next.textContent = t("Se numără voturile");
      verdict.className = "verdict";
      verdict.replaceChildren();
      const most = Math.max(...tally.map(([, votes]) => votes));
      $("#tally").replaceChildren(...tally.filter(([, votes]) => votes).map(([player, votes], i) => {
        const bar = h("i");
        bar.style.width = `${(votes / most) * 100}%`;
        bar.style.animationDelay = `${i * 120}ms`;
        const voters = ballots.filter(([, to]) => to === player).map(([from]) => nameOf(from));
        return h("li", { className: votes === most ? "top" : "" },
          h("strong", { textContent: nameOf(player) }), h("b", { textContent: votes }),
          h("div", { className: "track" }, bar),
          h("small", { textContent: t("Votat de {names}", { names: voters.join(", ") }) }));
      }));
      await wait(1500);
      if (signal.aborted || run !== counting || state.phase !== "vote_result") return;
      const name = target === null ? "" : nameOf(target);
      const [title, text, label] = {
        tie: [t("Egalitate"), t("Mai votați o dată, doar între {names}.", { names: leaders.map(nameOf).join(", ") }), t("Votați din nou")],
        deadlock: [t("Tot egalitate"), t("Nu v-ați pus de acord, iar impostorul scapă."), t("Vezi cine era")],
        innocent: [t("{name} e nevinovat", { name }), t("Ați ales omul greșit."), t("Vezi cine era")],
        caught: [t("{name} e impostor", { name }),
          left === 0 ? t("L-ați prins.") : left === 1 ? t("Dar mai este unul printre voi.") : t("Dar mai sunt {n} printre voi.", { n: left }),
          t("Continuă")],
      }[outcome];
      verdict.replaceChildren(h("p", { textContent: title }), h("p", { textContent: text }));
      verdict.classList.add("show");
      verdict.classList.toggle("odd", outcome === "caught");
      if (leads()) sound.play(outcome === "caught" ? "reveal" : "hide");
      sound.buzz(40);
      next.textContent = label;
      next.disabled = false;
      $("#outcome .actions").scrollIntoView({ block: "end", behavior: "smooth" });
    }

    refresh = () => {
      paintPeek();
      if (state.phase === "vote") {
        const { done, total, voters } = state.vote;
        pips(done, total);
        if (!state.multi) return;
        const waiting = voted() || !canVote();
        const missing = voters.filter((i) => !state.vote.voted.includes(i));
        $("#ballot").hidden = cast.hidden = waiting;
        $("#missing").hidden = !waiting;
        $("#missing").replaceChildren(...missing.map((i) => h("li", { textContent: nameOf(i) })));
        if (waiting) {
          $("#vote-ask").textContent = voted() ? t("Ai votat") : t("Se votează");
          $("#vote-note").textContent = voted() ? t("Mai au de votat:") : t("Ai fost prins, deci nu mai votezi. Mai au de votat:");
        }
        $("#force").hidden = !(waiting && state.isHost && done && missing.length);
      } else if (state.phase === "vote_ready") {
        $("#show-votes").hidden = !leads();
        $("#ready-text").textContent = !state.multi ? t("Puneți telefonul în mijlocul mesei, să vadă toată lumea.")
          : state.isHost ? t("Dezvăluie voturile când sunteți pregătiți.") : t("{name} dezvăluie voturile.", { name: hostName() });
      } else {
        lead(["#continue"], t("{name} merge mai departe.", { name: state.multi ? hostName() : "" }));
      }
    };
    render = () => {
      if (state.phase === "vote") drawBallot();
      else if (state.phase === "vote_ready") show("ready");
      else drawOutcome();
      refresh();
      scrollTo(0, 0);
    };
    cast.addEventListener("click", () => { if (choice !== null) step("vote", { target: choice }); });
    $("#force").addEventListener("click", () => step("force"));
    $("#show-votes").addEventListener("click", () => step("show-votes"));
    next.addEventListener("click", () => step("continue"));
    render();
  },

  results() {
    const names = (indexes) => indexes.map(nameOf).join(", ").replace(/, (?=[^,]*$)/, ` ${t("și")} `);

    function drawGuess() {
      const many = state.impostors.length > 1;
      const guesser = !state.multi || state.impostors.includes(state.me);
      show("guess");
      $("#guess-lead").textContent = !guesser ? t(many ? "{names} încă pot câștiga." : "{names} încă poate câștiga.", { names: names(state.impostors) })
        : many ? t("{names}, mai aveți o șansă.", { names: names(state.impostors) })
          : t("{name}, încă poți câștiga.", { name: names(state.impostors) });
      $("#guess-own").textContent = state.ownWord ? t("Cuvântul impostorului a fost {word}.", { word: state.ownWord })
        : state.category ? t("Categoria: {name}", { name: state.category }) : "";
      $("#guess-form").hidden = !guesser;
      $("#guess-wait").hidden = guesser;
      $("#guess-wait").textContent = t("Încearcă să ghicească cuvântul vostru. Nu îl ajutați.");
    }

    function drawResult() {
      const { winner, reason, guess, points } = state.result;
      const many = state.impostors.length > 1;
      const who = names(state.impostors);
      show("result");
      $("#winner").className = winner === "impostors" ? "winner odd" : "winner";
      const title = winner === "group" ? t("Grupul câștigă") : many ? t("Impostorii câștigă") : t("Impostorul câștigă");
      const identity = many ? t("Impostorii au fost {names}.", { names: who }) : t("Impostorul a fost {name}.", { name: who });
      const why = {
        innocent: t("Grupul a votat un nevinovat."),
        deadlock: t("Două voturi la egalitate."),
        guessed: t("A ghicit cuvântul grupului: „{guess}”.", { guess }),
        wrong_guess: t("A încercat „{guess}” și a greșit.", { guess }),
        caught: "",
      }[reason];
      $("#winner").replaceChildren(h("p", { textContent: title }), h("p", { textContent: `${identity} ${why}`.trim() }));
      $("#words").replaceChildren(
        h("div", {}, h("dt", { textContent: t("Cuvântul grupului") }), h("dd", { textContent: state.word })),
        h("div", { className: "odd" }, h("dt", { textContent: many ? t("Cuvântul impostorilor") : t("Cuvântul impostorului") }),
          h("dd", { textContent: state.impostorWord ?? t("niciunul") })));
      $$("#words dd").forEach((el) => fit(el, 34, 18));

      const ranking = state.players.map((name, i) => ({ name, i, score: state.scores[i] })).sort((a, b) => b.score - a.score);
      const top = ranking[0].score;
      $("#scores-title").textContent = state.last ? t("Clasament final") : t("Scor");
      $("#scores").replaceChildren(...ranking.map(({ name, i, score }) => h("li", {},
        h("span", { className: "name" }, name,
          state.last && top > 0 && score === top ? icon("crown", "crown") : null,
          state.impostors.includes(i) ? icon("venetian-mask") : null),
        h("em", { textContent: points[i] ? `+${points[i]}` : "" }),
        h("b", { textContent: score }))));
      $("#again").textContent = state.last ? t("Joacă din nou") : t("Runda {n}", { n: state.round + 1 });
      if (leads()) sound.play(winner); // într-o cameră, un singur telefon anunță
      sound.buzz([40, 60, 40]);
    }

    refresh = () => {
      if (state.phase === "guess") {
        $("#skip-guess-host").hidden = !(state.multi && state.isHost && !state.impostors.includes(state.me));
      } else {
        lead(["#again", "#result-more"], state.last ? t("{name} poate porni altă partidă.", { name: state.multi ? hostName() : "" })
          : t("{name} pornește runda următoare.", { name: state.multi ? hostName() : "" }));
      }
    };
    render = () => { if (state.phase === "guess") drawGuess(); else drawResult(); refresh(); scrollTo(0, 0); };
    $("#guess-form").addEventListener("submit", (event) => {
      event.preventDefault();
      step("guess", { text: $("#guess-input").value });
    });
    $("#skip-guess").addEventListener("click", () => step("skip-guess"));
    $("#skip-guess-host").addEventListener("click", () => step("skip-guess"));
    $("#to-lobby")?.addEventListener("click", () => step("lobby"));
    $("#again").addEventListener("click", async (event) => {
      const button = event.currentTarget;
      if (!state.last) { step("next-round"); return; }
      if (state.multi) { step("start"); return; }
      button.disabled = true;
      try { go((await post("start")).state.url); }
      catch (problem) { toast(problem.error); button.disabled = false; }
    });
    render();
  },
};

/* --- Controale comune --- */
function setStepper(id, value, min, max) {
  $(`${id} output`).textContent = value;
  $(`${id} [data-step="-1"]`).disabled = value <= min;
  $(`${id} [data-step="1"]`).disabled = value >= max;
}
function onStep(id, change) {
  $$(`${id} button`).forEach((button) =>
    button.addEventListener("click", () => change(Number(button.dataset.step))));
}
async function copy(text) {
  if (navigator.clipboard) { await navigator.clipboard.writeText(text); return; }
  // Pe http (joc pornit local), browserul nu oferă navigator.clipboard.
  const area = h("textarea", { value: text, readOnly: true });
  area.style.cssText = "position:fixed;top:0;opacity:0;user-select:text;-webkit-user-select:text";
  document.body.append(area);
  area.select();
  document.execCommand("copy");
  area.remove();
}
/* Butonul din colț oprește sau repornește tot sunetul. */
function setupSoundButtons() {
  const audible = () => sound.enabled.music || sound.enabled.effects;
  const paint = () => $$("[data-sound]").forEach((button) => {
    button.replaceChildren(icon(audible() ? "volume-2" : "volume-x"));
    button.setAttribute("aria-label", audible() ? t("Oprește sunetul") : t("Pornește sunetul"));
  });
  $$("[data-sound]").forEach((button) => button.addEventListener("click", () => {
    const next = !audible();
    sound.set("music", { on: next });
    sound.set("effects", { on: next });
    paint();
  }));
  paint();
}
function setupEyes() {
  $$("[data-eye]").forEach((button) => button.addEventListener("click", () => {
    const input = document.getElementById(button.dataset.eye);
    const visible = input.type === "password";
    input.type = visible ? "text" : "password";
    button.replaceChildren(icon(visible ? "eye-off" : "eye"));
    button.setAttribute("aria-label", visible ? t("Ascunde parola") : t("Arată parola"));
  }));
}
function setupCategories(changed) {
  const boxes = $$("#categories input");
  const all = $("#toggle-all");
  const picked = () => boxes.filter((box) => box.checked).map((box) => box.value);
  const paint = () => { all.textContent = picked().length === boxes.length ? t("Deselectează tot") : t("Alege toate"); };
  boxes.forEach((box) => box.addEventListener("change", () => { paint(); changed(); }));
  all.addEventListener("click", () => {
    const on = picked().length !== boxes.length;
    boxes.forEach((box) => { box.checked = on; });
    paint();
    changed();
  });
  paint();
  return picked;
}

/* --- Fundalul: toți urcă încet, unul singur coboară --- */
let crowdFrame;
function crowd() {
  const canvas = $("#crowd");
  const context = canvas.getContext("2d");
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches || !device.get("motion");
  cancelAnimationFrame(crowdFrame);
  let width, height;
  const size = () => {
    const ratio = Math.min(devicePixelRatio || 1, 2);
    width = innerWidth; height = innerHeight;
    canvas.width = width * ratio; canvas.height = height * ratio;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
  };
  size();
  const dots = Array.from({ length: Math.min(46, Math.round(width / 11)) }, (_, i) => ({
    x: Math.random(), y: Math.random(), r: i ? 1 + Math.random() * 2.4 : 3.6, v: i ? 5 + Math.random() * 11 : -11,
  }));
  const draw = (seconds) => {
    context.clearRect(0, 0, width, height);
    dots.forEach((dot, i) => {
      dot.y = (((dot.y - (dot.v * seconds) / height) % 1) + 1) % 1;
      context.fillStyle = i ? `rgb(176 128 255 / ${0.12 + dot.r * 0.1})` : "rgb(255 79 123 / .9)";
      context.beginPath();
      context.arc(dot.x * width, dot.y * (height + 20) - 10, dot.r, 0, 7);
      context.fill();
    });
  };
  onresize = () => { size(); draw(0); };
  draw(0);
  if (still) return;
  let last = performance.now();
  const loop = (now) => { draw(Math.min(0.1, (now - last) / 1000)); last = now; crowdFrame = requestAnimationFrame(loop); };
  crowdFrame = requestAnimationFrame(loop);
}

/* --- Pornire --- */
function startPage() {
  const name = document.body.dataset.page;
  state = readJson("state");
  render = refresh = () => {};
  setupSoundButtons();
  setupEyes();
  if (state) setupGameChrome();
  const tension = name === "voting" ? 2 : ["reveal", "game", "results"].includes(name) ? 1 : 0;
  sound.scene(tension, !state?.multi || state.isHost);
  PAGES[name]?.();
}

document.addEventListener("click", (event) => {
  const pressed = event.target.closest("button, a, label.row, .mode, .category, .segments label");
  if (!pressed || pressed.id === "card") return;
  // Un clic pe o etichetă vine de două ori: și de la câmpul din ea.
  if (event.target.tagName !== "INPUT") {
    sound.play("tap");
    if (pressed.matches(".btn")) sound.buzz(10);
  }
  const link = pressed.closest("a[href]");
  if (!link || link.origin !== location.origin || link.target || event.button || event.metaKey || event.ctrlKey || event.shiftKey) return;
  event.preventDefault();
  go(link.href, { push: true });
});
addEventListener("popstate", () => go(location.href));
addEventListener("pageshow", (event) => { if (event.persisted) location.reload(); });
crowd();
// Mărimea textului se calculează după ce s-au încărcat fonturile.
Promise.race([Promise.all([document.fonts.load('900 60px "Sofia Condensed"', "Aăș"), document.fonts.ready]), wait(1500)])
  .catch(() => {})
  .then(startPage);
