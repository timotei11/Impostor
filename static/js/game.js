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

/* --- Preferințe de pe telefon --- */
const device = {
  get(key) { try { return localStorage.getItem(`impostor.${key}`) !== "off"; } catch { return true; } },
  set(key, on) { try { localStorage.setItem(`impostor.${key}`, on ? "on" : "off"); } catch { /* mod privat */ } },
};

/* --- Sunete sintetizate, fără fișiere audio --- */
let audio;
function note(frequency, start, length, type = "sine", volume = 0.12, slideTo = null) {
  const at = audio.currentTime + start;
  const osc = audio.createOscillator();
  const gain = audio.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(frequency, at);
  if (slideTo) osc.frequency.exponentialRampToValueAtTime(slideTo, at + length);
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(volume, at + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + length);
  osc.connect(gain).connect(audio.destination);
  osc.start(at);
  osc.stop(at + length + 0.05);
}
const SOUNDS = {
  tap: () => note(520, 0, 0.07, "triangle", 0.07),
  reveal: () => { note(196, 0, 0.35, "triangle", 0.12, 392); note(587, 0.16, 0.4); },
  hide: () => note(392, 0, 0.22, "triangle", 0.1, 165),
  tick: () => note(980, 0, 0.05, "square", 0.025),
  timeout: () => { note(220, 0, 0.3, "sawtooth", 0.07); note(165, 0.25, 0.5, "sawtooth", 0.07); },
  group: () => [523, 659, 784, 1047].forEach((f, i) => note(f, i * 0.11, 0.4, "triangle")),
  impostors: () => [330, 311, 233, 156].forEach((f, i) => note(f, i * 0.16, 0.5, "sawtooth", 0.06)),
};
function play(name) {
  if (!device.get("sound")) return;
  try {
    audio ??= new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state === "suspended") audio.resume();
    SOUNDS[name]();
  } catch { /* fără suport audio */ }
}
const buzz = (pattern) => { if (device.get("vibrate")) navigator.vibrate?.(pattern); };

function setupSoundButtons() {
  const paint = () => $$("[data-sound]").forEach((button) => {
    const on = device.get("sound");
    button.replaceChildren(icon(on ? "volume-2" : "volume-x"));
    button.setAttribute("aria-label", on ? t("Oprește sunetul") : t("Pornește sunetul"));
  });
  $$("[data-sound]").forEach((button) => button.addEventListener("click", () => {
    device.set("sound", !device.get("sound"));
    paint();
    play("tap");
  }));
  paint();
}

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
    });
  } catch {
    throw { error: t("Nu există conexiune la internet. Verifică și încearcă din nou.") };
  }
  const body = await response.json().catch(() => null);
  if (!response.ok || !body) throw body || { error: t("Serverul nu a răspuns. Încearcă din nou.") };
  return body;
}

/* --- Starea partidei --- */
let state = readJson("state");
let render = () => {};  // desenează un pas nou
let refresh = () => {}; // actualizează ce s-a schimbat la ceilalți, fără să strice ce faci tu
let busy = false;
let epoch = 0;          // răspunsurile cerute înainte de ultima acțiune se ignoră

function update(next) {
  const fresh = next.step !== state.step || next.phase !== state.phase;
  state = next;
  if (next.page !== document.body.dataset.page) location.replace(next.url);
  else if (fresh) render();
  else refresh();
}
async function act(name, data = {}) {
  if (busy) return null;
  busy = true;
  try {
    return await post(`action/${name}`, { ...data, step: state.step });
  } catch (problem) {
    if (problem.url) location.replace(problem.url);
    else if (problem.state) update(problem.state);
    else toast(problem.error);
    return null;
  } finally {
    busy = false;
    epoch += 1;
  }
}
async function step(name, data) {
  const body = await act(name, data);
  if (body) { play("tap"); update(body.state); }
  return Boolean(body);
}

/* În camere, fiecare telefon întreabă serverul ce s-a mai schimbat. */
function follow() {
  let timer;
  let failures = 0;
  const ask = async () => {
    clearTimeout(timer);
    if (document.hidden) return;
    const asked = epoch;
    try {
      const response = await fetch(`${root.dataset.root}/api/room?v=${encodeURIComponent(state.v)}`, { cache: "no-store" });
      const body = await response.json();
      if (body.gone) { location.replace(body.url); return; }
      if (body.state && !busy && asked === epoch) update(body.state);
      failures = 0;
    } catch {
      failures += 1;
      if (failures === 3) toast(t("Conexiunea e slabă. Încerc din nou."));
    }
    timer = setTimeout(ask, failures ? 4000 : 1500);
  };
  document.addEventListener("visibilitychange", ask);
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
    try { location.replace((await post("quit")).url); } catch (problem) { toast(problem.error); }
  });
  // Ecranul rămâne aprins cât timp grupul discută.
  const keepAwake = () => { if (!document.hidden) navigator.wakeLock?.request("screen").catch(() => {}); };
  keepAwake();
  document.addEventListener("visibilitychange", keepAwake);
  if (state.multi) { setupPeek(); follow(); }
}

/* Dezvăluie ceva doar cât timp degetul stă apăsat. Cuvântul se cere la apăsare
   și dispare din pagină la ridicare, la blocarea telefonului sau la ieșire. */
function holdable(el, { enabled = () => true, reveal, cover }) {
  let held = false;
  const press = async () => {
    if (held || !enabled()) return;
    held = true;
    el.classList.add("pressing");
    let secret = null;
    try { secret = await post("action/reveal", { step: state.step }); }
    catch (problem) {
      if (problem.state) update(problem.state); else if (problem.error) toast(problem.error);
    }
    if (held && secret && !document.hidden) reveal(secret);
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
  el.addEventListener("contextmenu", (event) => event.preventDefault());
  el.addEventListener("keydown", (event) => {
    if (event.key === " " || event.key === "Enter") { event.preventDefault(); press(); }
  });
  el.addEventListener("keyup", release);
  document.addEventListener("visibilitychange", () => { if (document.hidden) release(); });
  addEventListener("pagehide", release);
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
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) setInterval(swap, 4200);
  },

  setup() {
    const { prefs, rules, multi, editing, lobby } = readJson("setup-data");
    const names = [...prefs.players];
    const list = $("#players");
    const chosen = (name) => $(`input[name=${name}]:checked`)?.value;
    const most = () => (multi ? 3 : rules.maxImpostors[names.length]);
    let impostors = prefs.impostors;
    let rounds = prefs.rounds;
    let saveTimer;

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
      if (!multi && !problem()) saveTimer = setTimeout(() => post("prefs", collect()).catch(() => {}), 500);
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
      button.disabled = true;
      play("tap");
      try {
        if (editing) { await post("prefs", collect()); location.replace(lobby); }
        else if (multi) {
          location.replace((await post("room/create", { ...collect(), name: $("#my-name").value, password: $("#password").value })).url);
        } else location.replace((await post("start", collect())).state.url);
      } catch (error) { toast(error.error); button.disabled = false; }
    });
    paint();
  },

  join() {
    const box = $("#rooms");
    const button = $("#join-form .btn");
    let { rooms, chosen } = readJson("rooms-data");
    let sending = false;
    const draw = () => {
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
          play("tap");
          ($("#my-name").value ? $("#password") : $("#my-name")).focus();
        });
        return card;
      }) : [h("p", { className: "muted", textContent: t("Nicio cameră deschisă acum. Când cineva creează una, apare aici.") })]));
    };
    draw();
    setInterval(async () => {
      if (document.hidden) return;
      try {
        const next = (await (await fetch(`${root.dataset.root}/api/rooms`, { cache: "no-store" })).json()).rooms;
        // Lista nu se redesenează degeaba, ca să nu dispară butonul de sub deget.
        if (JSON.stringify(next) !== JSON.stringify(rooms)) { rooms = next; draw(); }
      } catch { /* încercăm data viitoare */ }
    }, 3000);
    $("#join-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      sending = true;
      draw();
      try {
        location.replace((await post("room/join", { code: chosen, name: $("#my-name").value, password: $("#password").value })).url);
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
      const url = `${location.origin}${root.dataset.root}/join/${state.code}`;
      try {
        if (navigator.share) await navigator.share({ title: "IMPOSTOR", text: t("Intră în camera lui {name}", { name: hostName() }), url });
        else if (navigator.clipboard) { await navigator.clipboard.writeText(url); toast(t("Link copiat")); }
        else toast(url);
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
      try { await post("prefs", { categories: picked() }); location.href = save.dataset.back; }
      catch (problem) { toast(problem.error); save.disabled = false; }
    });
    paint();
  },

  settings() {
    for (const key of ["sound", "vibrate", "motion"]) {
      const input = $(`#set-${key}`);
      input.checked = device.get(key);
      input.addEventListener("change", () => {
        device.set(key, input.checked);
        if (key === "sound") play("reveal");
        if (key === "vibrate") buzz(40);
        if (key === "motion") crowd();
      });
    }
    $("#vibrate-row").hidden = !navigator.vibrate;
  },

  stats() {
    const dialog = $("#reset-dialog");
    if (!dialog) return;
    $("#reset-stats").addEventListener("click", () => dialog.showModal());
    $("#reset-no").addEventListener("click", () => dialog.close());
    $("#reset-yes").addEventListener("click", async () => {
      try { await post("stats/reset"); location.reload(); } catch (problem) { toast(problem.error); }
    });
  },

  reveal() {
    const card = $("#card");
    const front = $("#card-front");
    const button = $("#main-action");
    const turn = $("#turn");
    let moving = false;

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
        play("reveal");
        buzz(25);
      },
      cover() { front.replaceChildren(); card.classList.remove("open"); },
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
        play("hide");
        turn.classList.add("out");
        await wait(260);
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
        if (shown !== null && seconds <= 3 && seconds > 0) play("tick");
        if (!seconds) {
          clearInterval(ticker);
          if (shown !== null) { play("timeout"); buzz([120, 80, 120]); }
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
        if (mine) { play("reveal"); buzz([40, 60, 40]); }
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
          play("tap");
        });
        return button;
      }));
    }

    async function drawOutcome() {
      const { tally, ballots, outcome, target, leaders, left } = state.voteResult;
      const verdict = $("#verdict");
      const run = ++counting;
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
      if (run !== counting || state.phase !== "vote_result") return;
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
      buzz(40);
      play(outcome === "caught" ? "reveal" : "hide");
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
      play(winner);
      buzz([40, 60, 40]);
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
      try { location.replace((await post("start")).state.url); }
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
    button.addEventListener("click", () => { play("tap"); change(Number(button.dataset.step)); }));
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
addEventListener("pageshow", (event) => { if (event.persisted) location.reload(); });
crowd();
setupSoundButtons();
setupEyes();
if (state) setupGameChrome();
// Mărimea textului se calculează după ce s-au încărcat fonturile.
Promise.race([Promise.all([document.fonts.load('900 60px "Sofia Condensed"', "Aăș"), document.fonts.ready]), wait(1500)])
  .catch(() => {})
  .then(() => PAGES[document.body.dataset.page]?.());
