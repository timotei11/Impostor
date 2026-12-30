"use strict";
/* Muzică, efecte și vibrații. Totul este sintetizat în browser, fără fișiere audio.

   iPhone: sunetul poate porni doar dintr-o atingere și s-ar opri la fiecare
   pagină nouă. De aceea game.js schimbă ecranele fără să reîncarce pagina, iar
   aici sunetul pornește la prima atingere și rămâne pornit. */

const sound = (() => {
  const DEFAULTS = { music: 55, effects: 70, vibrate: 60 };
  const read = (key) => { try { return localStorage.getItem(`impostor.${key}`); } catch { return null; } };
  const write = (key, value) => { try { localStorage.setItem(`impostor.${key}`, value); } catch { /* mod privat */ } };

  const levels = {};
  const enabled = {};
  for (const [key, level] of Object.entries(DEFAULTS)) {
    const saved = Number.parseInt(read(`${key}.level`), 10);
    levels[key] = saved >= 1 && saved <= 100 ? saved : level;
    enabled[key] = read(`${key}.on`) !== "off";
  }

  let context = null;
  let musicBus, effectBus, echo;
  let allowed = true; // în camere cântă doar telefonul gazdei
  let tension = 0;    // 0 meniu, 1 joc, 2 vot
  // Urechea aude logaritmic: pătratul face cursorul să se simtă uniform.
  const loudness = (key) => (enabled[key] ? (levels[key] / 100) ** 2 : 0);

  function build() {
    const Context = window.AudioContext || window.webkitAudioContext;
    if (!Context) return;
    context = new Context();
    const limiter = context.createDynamicsCompressor();
    limiter.threshold.value = -10;
    limiter.connect(context.destination);
    musicBus = context.createGain();
    effectBus = context.createGain();
    musicBus.gain.value = 0;
    effectBus.gain.value = loudness("effects");
    musicBus.connect(limiter);
    effectBus.connect(limiter);
    // Ecoul dă senzația de cameră mare și goală.
    echo = context.createDelay(1);
    echo.delayTime.value = 0.42;
    const feedback = context.createGain();
    feedback.gain.value = 0.42;
    const dark = context.createBiquadFilter();
    dark.type = "lowpass";
    dark.frequency.value = 1500;
    echo.connect(dark).connect(feedback).connect(echo);
    dark.connect(musicBus);
  }

  /* O notă cu atac și stingere. */
  function tone(bus, frequency, at, length, { type = "sine", volume = 0.2, attack = 0.012, slide = 0, cutoff = 0, send = 0 } = {}) {
    const osc = context.createOscillator();
    const gain = context.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(frequency, at);
    if (slide) osc.frequency.exponentialRampToValueAtTime(slide, at + length);
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(volume, at + attack);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + length);
    let out = osc;
    if (cutoff) {
      const filter = context.createBiquadFilter();
      filter.type = "lowpass";
      filter.frequency.value = cutoff;
      out = osc.connect(filter);
    }
    out.connect(gain).connect(bus);
    if (send) {
      const wet = context.createGain();
      wet.gain.value = send;
      gain.connect(wet).connect(echo);
    }
    osc.start(at);
    osc.stop(at + length + 0.05);
  }

  /* --- Muzica: pizzicato pe vârfuri, în re minor, cu un clopoțel rar --- */
  const BEAT = 60 / 88;
  const STEP = BEAT / 2;
  const hz = (midi) => 440 * 2 ** ((midi - 69) / 12);
  const CHORDS = [[50, 57, 62, 65], [50, 57, 62, 65], [46, 53, 58, 62], [46, 53, 58, 62], [43, 50, 58, 62], [43, 50, 58, 62], [45, 52, 61, 64], [45, 52, 61, 67]];
  // Pașii basului în fiecare măsură: intervale față de fundamentală, null = pauză.
  const WALK = [[0, null, null, 7, null, 6, 5, null], [0, null, 3, null, null, 2, 1, null]];
  const SCALE = [74, 76, 77, 79, 81, 82, 85, 86];
  let step = 0;
  let nextAt = 0;
  let scheduler = null;

  function playStep(index, at) {
    const bar = Math.floor(index / 8) % CHORDS.length;
    const position = index % 8;
    const chord = CHORDS[bar];
    if (position === 0) {
      for (const [i, note] of chord.slice(1).entries()) {
        tone(musicBus, hz(note) * (1 + (i - 1) * 0.003), at, BEAT * 4.4, { type: "triangle", volume: 0.055, attack: 1.1, cutoff: 900 });
      }
    }
    const walk = WALK[bar % 2][position];
    if (walk !== null) tone(musicBus, hz(chord[0] + walk), at, 0.34, { type: "triangle", volume: 0.26, attack: 0.006, cutoff: 1100, send: 0.12 });
    if (Math.random() < [0.16, 0.2, 0.26][tension] && position % 2 === 1) {
      const note = hz(SCALE[Math.floor(Math.random() * SCALE.length)]);
      tone(musicBus, note, at, 1.5, { volume: 0.075, send: 0.55 });
      tone(musicBus, note * 2.76, at, 0.35, { volume: 0.018, send: 0.3 });
    }
    // Bătăi de inimă din ce în ce mai prezente.
    if (tension && (position === 0 || (position === 1 && tension === 2))) {
      tone(musicBus, 130, at, 0.2, { volume: position ? 0.2 : 0.3, attack: 0.005, slide: 52 });
    }
    if (tension === 2) tone(musicBus, 5200, at, 0.03, { type: "square", volume: position % 2 ? 0.006 : 0.012, attack: 0.002 });
  }

  const musicWanted = () => enabled.music && allowed && !document.hidden;

  function refresh() {
    if (!context) return;
    const now = context.currentTime;
    effectBus.gain.setTargetAtTime(loudness("effects"), now, 0.03);
    musicBus.gain.setTargetAtTime(musicWanted() ? loudness("music") * 1.6 : 0, now, 0.25);
    if (musicWanted() && !scheduler) {
      nextAt = now + 0.1;
      scheduler = setInterval(() => {
        if (context.state !== "running") return;
        if (nextAt < context.currentTime) nextAt = context.currentTime + 0.05; // după o pauză
        while (nextAt < context.currentTime + 0.5) { playStep(step++, nextAt); nextAt += STEP; }
      }, 120);
    } else if (!musicWanted() && scheduler) {
      clearInterval(scheduler);
      scheduler = null;
    }
  }

  /* Se cheamă din orice atingere: pe iPhone doar așa poate porni sau reveni sunetul. */
  function unlock() {
    if (!enabled.music && !enabled.effects) return;
    if (!context) {
      // Fără asta, iPhone-ul tace când butonul lateral este pe silențios.
      try { if (navigator.audioSession) navigator.audioSession.type = "playback"; } catch { /* iOS mai vechi */ }
      build();
      if (!context) return;
    }
    if (context.state !== "running") context.resume().catch(() => {});
    refresh();
  }

  const EFFECTS = {
    tap: (at) => tone(effectBus, 520, at, 0.07, { type: "triangle", volume: 0.16 }),
    reveal: (at) => { tone(effectBus, 196, at, 0.35, { type: "triangle", volume: 0.3, slide: 392 }); tone(effectBus, 587, at + 0.16, 0.4, { volume: 0.25 }); },
    hide: (at) => tone(effectBus, 392, at, 0.22, { type: "triangle", volume: 0.25, slide: 165 }),
    turn: (at) => { tone(effectBus, 587, at, 0.25, { volume: 0.3 }); tone(effectBus, 880, at + 0.14, 0.45, { volume: 0.3 }); },
    tick: (at) => tone(effectBus, 980, at, 0.05, { type: "square", volume: 0.07 }),
    timeout: (at) => { tone(effectBus, 220, at, 0.3, { type: "sawtooth", volume: 0.18 }); tone(effectBus, 165, at + 0.25, 0.5, { type: "sawtooth", volume: 0.18 }); },
    group: (at) => [523, 659, 784, 1047].forEach((f, i) => tone(effectBus, f, at + i * 0.11, 0.45, { type: "triangle", volume: 0.3 })),
    impostors: (at) => [330, 311, 233, 156].forEach((f, i) => tone(effectBus, f, at + i * 0.16, 0.5, { type: "sawtooth", volume: 0.16, cutoff: 1800 })),
  };
  function play(name) {
    if (context?.state === "running" && enabled.effects) EFFECTS[name](context.currentTime + 0.01);
  }

  /* Android vibrează prin navigator.vibrate, unde „mai tare” înseamnă mai lung.
     Safari nu are această funcție. Pe iPhone, un comutator nativ schimbat din cod
     dă un impuls scurt, dar numai pe unele versiuni de iOS și cu putere fixă. */
  let pulse = null;
  function buzz(pattern) {
    if (!enabled.vibrate) return;
    const scale = levels.vibrate / 50;
    const list = [pattern].flat().map((ms, i) => (i % 2 ? ms : Math.max(8, Math.round(ms * scale))));
    if (navigator.vibrate) { navigator.vibrate(list); return; }
    if (!pulse) {
      if (!("switch" in HTMLInputElement.prototype)) return;
      pulse = document.createElement("label");
      pulse.style.cssText = "position:fixed;left:-99px;opacity:0;pointer-events:none";
      pulse.ariaHidden = "true";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.setAttribute("switch", "");
      input.tabIndex = -1;
      pulse.append(input);
      document.body.append(pulse);
    }
    pulse.click();
  }

  for (const type of ["pointerup", "touchend", "click", "keydown"]) document.addEventListener(type, unlock, { capture: true, passive: true });
  document.addEventListener("visibilitychange", () => {
    refresh();
    if (!document.hidden && context && context.state !== "running") context.resume().catch(() => {});
  });

  return {
    levels, enabled, play, buzz,
    canVibrate: Boolean(navigator.vibrate),
    get running() { return context?.state === "running"; },
    set(key, { on = enabled[key], level = levels[key] }) {
      enabled[key] = on;
      levels[key] = level;
      write(`${key}.on`, on ? "on" : "off");
      write(`${key}.level`, level);
      if (on) unlock();
      refresh();
    },
    scene(level, mayPlay) { tension = level; allowed = mayPlay; refresh(); },
  };
})();
