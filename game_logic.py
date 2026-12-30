"""Regulile jocului. Modulul nu știe nimic despre Flask sau SQLite.

Starea unei partide este un dict serializabil JSON, păstrat doar pe server.
`public_state` este singura cale prin care ajunge ceva din ea în browser, iar
`reveal` este singura cale prin care iese un cuvânt înainte de final.

Pe un singur telefon (multi = False):
    reveal -> discuss -> vote -> vote_ready -> vote_result
Fiecare pe telefonul lui (multi = True):
    reveal -> clues -> discuss -> vote -> vote_ready -> vote_result

    vote_result -> vote     (egalitate: al doilea tur, între cei la egalitate)
                -> discuss  (un impostor prins, dar mai sunt)
                -> guess    (toți prinși, cu ultima șansă activă)
                -> result

`step` crește doar când se schimbă ceea ce are de făcut masa, ca voturile
trimise în același timp de pe mai multe telefoane să nu se anuleze între ele.
"""
import re
import secrets
import time
import unicodedata

MIN_PLAYERS, MAX_PLAYERS, DEFAULT_PLAYERS = 3, 15, 5
MAX_NAME = 16
MAX_ROUNDS = 10
TIMERS = (0, 5, 10, 15, 20, 25, 30)
CLUE_LAPS = (0, 1, 2, 3)  # 0: masa decide după fiecare tur
MODES = ("classic", "custom", "mystery")
MAX_IMPOSTORS = 3
RECENT_LIMIT = 400

rng = secrets.SystemRandom()


class GameError(Exception):
    """Acțiune nepermisă. Mesajul este un text din interfață."""

    def __init__(self, message, stale=False, **values):
        super().__init__(message)
        self.message, self.stale, self.values = message, stale, values


# --- Setări ----------------------------------------------------------------

def max_impostors(players):
    """Impostorii rămân mereu în minoritate: 2 de la 5 jucători, 3 de la 7."""
    return max(1, min(MAX_IMPOSTORS, (players - 1) // 2))


def players_needed(impostors):
    return max(MIN_PLAYERS, 2 * impostors + 1)


def impostor_range(mode, players):
    return (1, 1) if mode == "classic" else (1, max_impostors(players))


def default_prefs(categories, name_template):
    return {
        "players": [name_template.format(n=i + 1) for i in range(DEFAULT_PLAYERS)],
        "mode": "classic",
        "impostors": 1,
        "categories": list(categories),
        "show_role": True,
        "hints": True,
        "final_guess": True,
        "rounds": 3,
        "laps": 0,
        "timer": 0,
    }


def _integer(value, low, high, message):
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        raise GameError(message)
    return value


def clean_name(name):
    name = " ".join(name.split())[:MAX_NAME].strip() if isinstance(name, str) else ""
    if not name:
        raise GameError("Scrie-ți numele.")
    return name


def clean_prefs(raw, current, all_categories, multi=False):
    """Validează setările primite și le combină cu cele existente.

    Într-o cameră nu se știe de la început câți intră, deci numărul de impostori
    se verifică abia la pornire.
    """
    prefs = dict(current)
    if "players" in raw:
        names = raw["players"]
        if not isinstance(names, list) or not all(isinstance(n, str) for n in names):
            raise GameError("Lista de jucători nu este validă.")
        names = [" ".join(n.split())[:MAX_NAME].strip() for n in names]
        if not MIN_PLAYERS <= len(names) <= MAX_PLAYERS:
            raise GameError("Jocul are nevoie de 3 până la 15 jucători.")
        if not all(names):
            raise GameError("Fiecare jucător are nevoie de un nume.")
        seen = set()
        for name in names:
            if name.casefold() in seen:
                raise GameError("Numele „{name}” apare de două ori.", name=name)
            seen.add(name.casefold())
        prefs["players"] = names
    if "mode" in raw:
        if raw["mode"] not in MODES:
            raise GameError("Modul de joc nu există.")
        prefs["mode"] = raw["mode"]
    if "categories" in raw:
        chosen = raw["categories"]
        if not isinstance(chosen, list):
            raise GameError("Alege cel puțin o categorie.")
        prefs["categories"] = [c for c in all_categories if c in chosen]
    for key in ("show_role", "hints", "final_guess"):
        if key in raw:
            prefs[key] = raw[key] is True
    if "rounds" in raw:
        prefs["rounds"] = _integer(raw["rounds"], 1, MAX_ROUNDS, "Numărul de runde nu este valid.")
    if "timer" in raw:
        if raw["timer"] not in TIMERS:
            raise GameError("Timpul ales nu este valid.")
        prefs["timer"] = raw["timer"]
    if "laps" in raw:
        if raw["laps"] not in CLUE_LAPS:
            raise GameError("Numărul de tururi nu este valid.")
        prefs["laps"] = raw["laps"]
    if "impostors" in raw:
        prefs["impostors"] = _integer(raw["impostors"], 1, MAX_IMPOSTORS, "Numărul de impostori nu este valid.")

    if not prefs["categories"]:
        raise GameError("Alege cel puțin o categorie.")
    low, high = impostor_range(prefs["mode"], MAX_PLAYERS if multi else len(prefs["players"]))
    prefs["impostors"] = max(low, min(high, prefs["impostors"]))
    return prefs


# --- Pornirea partidei și a rundelor ----------------------------------------

def pick_pair(pairs, recent):
    """Alege o pereche nefolosită recent. `recent` se actualizează pe loc."""
    fresh = [p for p in pairs if p[1]["id"] not in recent]
    if not fresh:
        # S-au epuizat toate: uităm jumătatea mai veche din cele disponibile.
        available = {p[1]["id"] for p in pairs}
        used = [i for i in recent if i in available]
        forget = set(used[: max(1, len(used) // 2)])
        recent[:] = [i for i in recent if i not in forget]
        fresh = [p for p in pairs if p[1]["id"] not in recent]
    chosen = rng.choice(fresh)
    recent.append(chosen[1]["id"])
    del recent[:-RECENT_LIMIT]
    return chosen


def new_game(prefs, pairs, recent, players=None):
    """`players` se dă doar pentru camere: numele celor intrați, în ordine."""
    multi = players is not None
    players = list(players if multi else prefs["players"])
    if len(players) < MIN_PLAYERS:
        raise GameError("Jocul are nevoie de cel puțin 3 jucători.")
    if prefs["impostors"] > max_impostors(len(players)):
        raise GameError(
            "Pentru {n} impostori aveți nevoie de cel puțin {players} jucători.",
            n=prefs["impostors"], players=players_needed(prefs["impostors"]),
        )
    game = {
        "multi": multi,
        "step": 0,
        "round": 0,
        "rounds": prefs["rounds"],
        "players": players,
        "gone": [],  # au părăsit camera în timpul partidei
        "scores": [0] * len(players),
        "mode": prefs["mode"],
        "impostor_count": prefs["impostors"],
        "show_role": prefs["show_role"] or prefs["mode"] == "mystery",
        "hints": prefs["hints"],
        "laps": prefs["laps"],
        "final_guess": prefs["final_guess"],
        "timer": prefs["timer"],
    }
    start_round(game, pairs, recent)
    return game


def start_round(game, pairs, recent):
    category, pair = pick_pair(pairs, recent)
    words = [pair["regular"], pair["impostor"]]
    rng.shuffle(words)  # oricare dintre cuvinte poate fi al grupului
    count = len(game["players"])
    game.update(
        round=game["round"] + 1,
        phase="reveal",
        category=category,
        word=words[0],
        impostor_word=None if game["mode"] == "mystery" else words[1],
        impostors=sorted(rng.sample(range(count), game["impostor_count"])),
        caught=[],
        reveal_index=0,
        seen=False,
        ready=[],
        turn_at=None,
        order=[],
        turn=0,
        lap=0,
        vote=None,
        vote_result=None,
        result=None,
    )
    game["step"] += 1


# --- Acțiuni ----------------------------------------------------------------

def _require(game, *phases):
    if game["phase"] not in phases:
        raise GameError("Jocul a trecut deja mai departe.", stale=True)


def active_players(game):
    return [i for i in range(len(game["players"])) if i not in game["caught"]]


def present(game, players):
    return [i for i in players if i not in game["gone"]]


PEEK_PHASES = ("reveal", "clues", "discuss", "vote", "vote_ready")


def reveal(game, player=None):
    """Cuvântul unui singur jucător.

    Pe un singur telefon este mereu jucătorul la rând. Într-o cameră este
    jucătorul care întreabă, iar el își poate revedea cuvântul până la vot.

    Dacă impostorul nu trebuie să știe că este impostor, `impostor` este null
    pentru toți, deci răspunsul nu îl dă de gol.
    """
    if player is None:
        _require(game, "reveal")
        player = game["reveal_index"]
        game["seen"] = True
    else:
        _require(game, *PEEK_PHASES)
    impostor = player in game["impostors"]
    return {
        "word": game["impostor_word"] if impostor else game["word"],
        "impostor": impostor if game["show_role"] else None,
    }


def hide(game):
    _require(game, "reveal")
    if not game["seen"]:
        raise GameError("Vezi întâi cuvântul, apoi dă telefonul mai departe.")
    game["seen"] = False
    game["reveal_index"] += 1
    if game["reveal_index"] >= len(game["players"]):
        game["phase"] = "discuss"


def mark_ready(game, player):
    """Întoarce True dacă toți sunt gata și jocul merge mai departe."""
    _require(game, "reveal")
    if player not in game["ready"]:
        game["ready"].append(player)
    return _ready_done(game)


def _ready_done(game):
    if set(present(game, range(len(game["players"])))) - set(game["ready"]):
        return False
    start_clues(game)
    return True


def start_clues(game):
    players = present(game, active_players(game))
    start = rng.randrange(len(players))
    game.update(phase="clues", order=players[start:] + players[:start], turn=0,
                lap=game["lap"] + 1, turn_at=time.time())


def next_turn(game):
    _require(game, "clues")
    while True:
        game["turn"] += 1
        if game["turn"] >= len(game["order"]):
            if game["lap"] < game["laps"]:
                # Tururile alese dinainte păstrează aceeași ordine.
                game.update(turn=-1, lap=game["lap"] + 1)
                continue
            game["phase"] = "discuss"
            return
        if game["order"][game["turn"]] not in game["gone"]:
            game["turn_at"] = time.time()
            return


def more_clues(game):
    _require(game, "discuss")
    if not game["multi"] or game["laps"]:
        raise GameError("Tururile de indicii s-au terminat.")
    start_clues(game)


def start_vote(game, candidates=None):
    if candidates is None:
        _require(game, "discuss")
    game["phase"] = "vote"
    game["vote"] = {
        "voters": present(game, active_players(game)),
        "candidates": candidates or active_players(game),
        "ballots": [],
        "runoff": candidates is not None,
    }


def cast_vote(game, target, voter=None):
    """Întoarce True dacă acesta a fost ultimul vot.

    `voter` lipsește pe un singur telefon: votează mereu următorul la rând.
    """
    _require(game, "vote")
    vote = game["vote"]
    voted = [ballot[0] for ballot in vote["ballots"]]
    if voter is None:
        voter = vote["voters"][len(voted)]
    elif voter in voted:
        raise GameError("Ai votat deja.", stale=True)
    elif voter not in vote["voters"]:
        raise GameError("Nu votezi în turul acesta.", stale=True)
    if isinstance(target, bool) or not isinstance(target, int) or target not in vote["candidates"]:
        raise GameError("Alege un jucător din listă.")
    if target == voter:
        raise GameError("Nu poți vota pentru tine.")
    vote["ballots"].append([voter, target])
    return _vote_done(game)


def _vote_done(game):
    if len(game["vote"]["ballots"]) < len(game["vote"]["voters"]):
        return False
    game["phase"] = "vote_ready"
    return True


def force(game):
    """Gazda merge mai departe fără cei care nu răspund."""
    _require(game, "reveal", "vote")
    if game["phase"] == "reveal":
        start_clues(game)
    elif not game["vote"]["ballots"]:
        raise GameError("Încă nu a votat nimeni.")
    else:
        game["phase"] = "vote_ready"


def leave(game, player):
    """Un jucător iese din cameră. Întoarce True dacă jocul merge mai departe."""
    if player in game["gone"]:
        return False
    game["gone"].append(player)
    if not present(game, range(len(game["players"]))):
        return False
    if game["phase"] == "reveal":
        return _ready_done(game)
    if game["phase"] == "clues" and game["order"][game["turn"]] == player:
        next_turn(game)
        return True
    if game["phase"] == "vote":
        vote = game["vote"]
        if player not in [ballot[0] for ballot in vote["ballots"]]:
            vote["voters"] = [v for v in vote["voters"] if v != player]
            return bool(vote["ballots"]) and _vote_done(game)
    return False


def show_votes(game):
    _require(game, "vote_ready")
    vote = game["vote"]
    tally = {c: 0 for c in vote["candidates"]}
    for _, target in vote["ballots"]:
        tally[target] += 1
    top = max(tally.values())
    leaders = [c for c in vote["candidates"] if tally[c] == top]
    outcome, target = "tie", None
    if len(leaders) == 1:
        target = leaders[0]
        if target in game["impostors"]:
            game["caught"].append(target)
            outcome = "caught"
        else:
            outcome = "innocent"
    elif vote["runoff"]:
        outcome = "deadlock"
    game["phase"] = "vote_result"
    game["vote_result"] = {
        "tally": sorted(([c, n] for c, n in tally.items()), key=lambda x: -x[1]),
        "ballots": vote["ballots"],
        "outcome": outcome,
        "target": target,
        "leaders": leaders,
        "left": len(game["impostors"]) - len(game["caught"]),
    }


def continue_after_vote(game):
    """Întoarce True dacă runda s-a încheiat."""
    _require(game, "vote_result")
    result = game["vote_result"]
    outcome = result["outcome"]
    if outcome == "tie":
        start_vote(game, result["leaders"])
    elif outcome in ("innocent", "deadlock"):
        _finish(game, "impostors", outcome)
    elif result["left"]:
        game["phase"] = "discuss"
    elif game["final_guess"]:
        game["phase"] = "guess"
    else:
        _finish(game, "group", "caught")
    return game["phase"] == "result"


def submit_guess(game, text):
    _require(game, "guess")
    text = " ".join(text.split())[:40] if isinstance(text, str) else ""
    if not text:
        raise GameError("Scrie un cuvânt sau alege „Nu știu”.")
    if is_correct_guess(text, game["word"], game["impostor_word"]):
        _finish(game, "impostors", "guessed", text)
    else:
        _finish(game, "group", "wrong_guess", text)


def skip_guess(game):
    _require(game, "guess")
    _finish(game, "group", "caught")


def next_round(game, pairs, recent):
    _require(game, "result")
    if game["round"] >= game["rounds"]:
        raise GameError("Partida s-a terminat.", stale=True)
    start_round(game, pairs, recent)


def _finish(game, winner, reason, guess=None):
    points = []
    for i in range(len(game["players"])):
        is_impostor = i in game["impostors"]
        won = is_impostor == (winner == "impostors")
        points.append((2 if is_impostor else 1) if won else 0)
    game["scores"] = [s + p for s, p in zip(game["scores"], points)]
    game["phase"] = "result"
    game["result"] = {"winner": winner, "reason": reason, "guess": guess, "points": points}


# --- Verificarea ghicirii ----------------------------------------------------

def normalize(text):
    text = unicodedata.normalize("NFKD", text.casefold())
    text = "".join(ch for ch in text if not unicodedata.combining(ch))
    return re.sub(r"[^a-z0-9]+", "", text)


def _distance_at_most_one(a, b):
    if abs(len(a) - len(b)) > 1:
        return False
    if len(a) > len(b):
        a, b = b, a
    i = 0
    while i < len(a) and a[i] == b[i]:
        i += 1
    if len(a) == len(b):
        return a[i + 1:] == b[i + 1:]
    return a[i:] == b[i + 1:]


def is_correct_guess(guess, word, own_word=None):
    """Iartă diacriticele, articolul hotărât și o literă greșită.

    Propriul cuvânt al impostorului nu este acceptat niciodată.
    """
    guess, word = normalize(guess), normalize(word)
    if not guess:
        return False
    if guess == word:
        return True
    if own_word and guess == normalize(own_word):
        return False
    shorter, longer = sorted((guess, word), key=len)
    if len(shorter) >= 3 and longer.startswith(shorter) and longer[len(shorter):] in ("l", "ul", "le", "a", "ua"):
        return True
    return len(word) >= 5 and _distance_at_most_one(guess, word)


# --- Ce are voie să vadă browserul -------------------------------------------

PAGES = {
    "reveal": "reveal",
    "clues": "game",
    "discuss": "game",
    "vote": "voting",
    "vote_ready": "voting",
    "vote_result": "voting",
    "guess": "results",
    "result": "results",
}


def public_state(game, category_name):
    """Proiecția publică a partidei, aceeași pentru toți cei de la masă.

    Cuvintele și impostorii apar doar în fazele `guess` și `result`. Voturile
    apar doar după ce sunt dezvăluite; până atunci se vede cel mult cine a votat.
    """
    phase = game["phase"]
    state = {
        "multi": game["multi"],
        "step": game["step"],
        "phase": phase,
        "page": PAGES[phase],
        "round": game["round"],
        "rounds": game["rounds"],
        "players": game["players"],
        "gone": game["gone"],
        "impostorCount": game["impostor_count"],
        "caught": game["caught"],
        "category": category_name if game["hints"] or phase == "result" else None,
    }
    if phase == "reveal":
        state["current"] = game["reveal_index"]
        state["ready"] = game["ready"]
    elif phase == "clues":
        timer = game["timer"]
        state.update(
            order=game["order"], turn=game["turn"], lap=game["lap"], laps=game["laps"], timer=timer,
            left=max(0, round(timer - (time.time() - game["turn_at"]), 1)) if timer else None,
        )
    elif phase == "discuss":
        state["moreClues"] = game["multi"] and not game["laps"]
    elif phase in ("vote", "vote_ready"):
        vote = game["vote"]
        done = len(vote["ballots"])
        single = phase == "vote" and not game["multi"]
        state["vote"] = {
            "voter": vote["voters"][done] if single else None,
            "voters": vote["voters"],
            "voted": sorted(ballot[0] for ballot in vote["ballots"]) if game["multi"] else [],
            "candidates": vote["candidates"],
            "done": done,
            "total": len(vote["voters"]),
            "runoff": vote["runoff"],
        }
    elif phase == "vote_result":
        state["voteResult"] = game["vote_result"]
    elif phase == "guess":
        state["ownWord"] = game["impostor_word"]
        state["impostors"] = game["impostors"]
    elif phase == "result":
        state.update(
            result=game["result"],
            word=game["word"],
            impostorWord=game["impostor_word"],
            impostors=game["impostors"],
            scores=game["scores"],
            last=game["round"] >= game["rounds"],
        )
    return state
