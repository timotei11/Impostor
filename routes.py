"""Paginile și API-ul JSON."""
import secrets

from flask import (
    Blueprint, abort, current_app, jsonify, redirect, render_template, request, session, url_for,
)

import database as db
import game_logic as logic
import rooms
import words
from game_logic import GameError

bp = Blueprint("main", __name__)
STATE_VERSION = 2


def lang():
    return current_app.config["LANGUAGE"]


def t(text, **values):
    return words.translate(lang(), text, **values)


def db_path():
    return current_app.config["LIVE_DATABASE"]


def stats_path():
    return current_app.config["DATABASE"]


def remember(sid, state):
    """Copiază setările în baza durabilă. Se cheamă după tranzacția live."""
    with db.durable(stats_path()) as conn:
        db.save_profile(conn, sid, state["prefs"], state["name"])


def session_id():
    if "sid" not in session:
        session["sid"] = secrets.token_urlsafe(24)
        session.permanent = True
    return session["sid"]


def with_defaults(state):
    prefs = logic.default_prefs(words.category_ids(lang()), t("Jucător {n}"))
    if state and state.get("version") == STATE_VERSION:
        return state
    # Telefon nou pentru baza live: poate are setări salvate mai demult.
    profile = db.load_profile(stats_path(), session_id()) or {}
    saved = profile.get("prefs", {})
    for keep in (saved, {k: saved[k] for k in ("players", "categories") if k in saved}):
        try:
            prefs = logic.clean_prefs(keep, prefs, words.category_ids(lang()), multi=True)
            break
        except GameError:
            continue  # setări dintr-o versiune mai veche: păstrăm doar numele și categoriile
    return {
        "version": STATE_VERSION, "prefs": prefs, "recent": [], "game": None,
        "room": None, "name": profile.get("name", ""),
    }


def room_of(conn, state, sid):
    """Camera în care este telefonul acesta sau None."""
    room = db.load_room(conn, state["room"]) if state["room"] else None
    return room if room and rooms.member_index(room, sid) is not None else None


def with_url(state):
    state["url"] = url_for(f"main.{state['page']}")
    return state


def game_view(game):
    return with_url(logic.public_state(game, words.category_name(lang(), game["category"])))


def room_view(room, sid, seen):
    """Ce vede un anumit telefon din cameră."""
    game, prefs = room["game"], room["prefs"]
    host = rooms.host_index(room, seen)
    me = rooms.member_index(room, sid)
    state = game_view(game) if game else with_url({"multi": True, "page": "lobby", "phase": "lobby", "step": 0})
    state.update(
        v=rooms.version(room, seen),
        me=me,
        host=host,
        isHost=me == host,
        code=room["code"],
        # Doar cei din cameră ajung aici.
        password=room["password"],
        invite=url_for("main.join", code=room["code"], invite=room["invite"]) if room.get("invite") else url_for("main.join"),
        members=[{"name": m["name"], "online": rooms.is_online(room, seen, i)} for i, m in enumerate(room["members"])],
    )
    if not game:
        state["prefs"] = {k: prefs[k] for k in ("mode", "impostors", "rounds", "laps", "timer")}
        state["prefs"]["categories"] = len(prefs["categories"])
        state["needed"] = logic.players_needed(prefs["impostors"])
    return state


def load(conn):
    """(id sesiune, stare, cameră) pentru cererea curentă."""
    sid = session_id()
    state = with_defaults(db.load_state(conn, sid))
    return sid, state, room_of(conn, state, sid)


def current():
    """(stare, starea publică a partidei sau a camerei) pentru pagini."""
    with db.reading(db_path()) as conn:
        sid, state, room = load(conn)
        if room:
            seen = {**db.presence(conn, room["code"]), sid: 0}
            return state, room_view(room, sid, seen)
    return state, game_view(state["game"]) if state["game"] else None


# --- Pagini -------------------------------------------------------------------

@bp.get("/")
def index():
    return render_template("index.html", view=current()[1])


@bp.get("/new")
def new():
    return render_template("new.html")


def setup_page(multi):
    state, view = current()
    prefs = state["prefs"]
    editing = bool(multi and view and view["multi"])
    if editing:
        if not view["isHost"] or view["page"] != "lobby":
            return redirect(view["url"])
        with db.reading(db_path()) as conn:
            prefs = db.load_room(conn, view["code"])["prefs"]
    return render_template(
        "setup.html",
        multi=multi,
        editing=editing,
        name=state["name"],
        prefs=prefs,
        categories=words.category_summaries(lang()),
        rules={
            "min": logic.MIN_PLAYERS, "max": logic.MAX_PLAYERS, "maxName": logic.MAX_NAME,
            "maxRounds": logic.MAX_ROUNDS,
            "maxImpostors": {n: logic.max_impostors(n) for n in range(logic.MIN_PLAYERS, logic.MAX_PLAYERS + 1)},
        },
        timers=logic.TIMERS,
        laps=logic.CLUE_LAPS,
    )


@bp.get("/setup")
def setup():
    return setup_page(multi=False)


@bp.get("/room/setup")
def room_setup():
    return setup_page(multi=True)


@bp.get("/join")
@bp.get("/join/<code>")
@bp.get("/join/<code>/<invite>")
def join(code="", invite=""):
    state, view = current()
    if view and view["multi"] and code in ("", view["code"]):
        return redirect(view["url"])
    host = None
    if invite:
        with db.reading(db_path()) as conn:
            room = db.load_room(conn, code)
        if room and rooms.is_invited(room, invite):
            host = owner_name(room)
    return render_template(
        "join.html", code=code, name=state["name"], open_rooms=open_rooms(),
        invite=invite if host else "", host=host, expired=bool(invite and not host),
    )


@bp.get("/categories")
def categories():
    state, view = current()
    prefs = state["prefs"]
    if view and view["multi"] and view["isHost"]:
        with db.reading(db_path()) as conn:
            prefs = db.load_room(conn, view["code"])["prefs"]
    return render_template(
        "categories.html",
        prefs=prefs,
        categories=words.category_summaries(lang()),
        back=url_for("main.results") if view and view["phase"] == "result" else url_for("main.index"),
    )


@bp.get("/how-to-play")
def how_to_play():
    return render_template("how_to_play.html")


@bp.get("/settings")
def settings():
    return render_template("settings.html")


@bp.get("/stats")
def stats():
    totals, top = db.get_stats(stats_path(), session_id())
    names = {c["id"]: c for c in words.category_summaries(lang())}
    top = [{**names[row["id"]], "games": row["games"]} for row in top if row["id"] in names]
    return render_template("stats.html", totals=totals, top=top)


def game_page(name):
    """Arată pagina doar dacă partida este chiar în acea etapă."""
    view = current()[1]
    if not view:
        return redirect(url_for("main.index"))
    if view["page"] != name:
        return redirect(view["url"])
    return render_template(f"{name}.html", state=view)


@bp.get("/play")
def play():
    view = current()[1]
    return redirect(view["url"] if view else url_for("main.new"))


@bp.get("/lobby")
def lobby():
    return game_page("lobby")


@bp.get("/reveal")
def reveal():
    return game_page("reveal")


@bp.get("/game")
def game():
    return game_page("game")


@bp.get("/voting")
def voting():
    return game_page("voting")


@bp.get("/results")
def results():
    return game_page("results")


@bp.get("/manifest.webmanifest")
def manifest():
    icon = lambda size, purpose: {  # noqa: E731
        "src": url_for("static", filename=f"images/icon-{size}.png"),
        "sizes": f"{size}x{size}", "type": "image/png", "purpose": purpose,
    }
    response = jsonify(
        name="IMPOSTOR", short_name="IMPOSTOR", lang=lang(),
        start_url=url_for("main.index"), scope=url_for("main.index"),
        display="standalone", orientation="portrait",
        background_color="#0a0612", theme_color="#0a0612",
        icons=[icon(192, "any"), icon(512, "any"), icon(512, "maskable")],
    )
    response.mimetype = "application/manifest+json"
    return response


# --- API ----------------------------------------------------------------------

def body():
    # Content-Type JSON obligatoriu: un formular de pe alt site nu îl poate trimite.
    data = request.get_json(silent=True) if request.is_json else None
    if not isinstance(data, dict):
        abort(400)
    return data


def error_response(error, view=None):
    payload = {"error": t(error.message, **error.values)}
    if error.stale and view:
        payload["state"] = view
    return jsonify(payload), 409 if error.stale else 400


@bp.errorhandler(GameError)
def game_error(error):
    # Excepția a trecut prin db.transaction, deci nu s-a salvat nimic.
    return error_response(error)


def leave_room(conn, state, sid, room):
    if room:
        if rooms.leave(room, sid):
            db.delete_room(conn, room["code"])
        else:
            db.save_room(conn, room)
    state["room"] = None


def start_room_game(room):
    """Întoarce partidele de trecut în statistici, câte una pentru fiecare telefon."""
    room["game"] = game = logic.new_game(
        room["prefs"], words.pairs_for(lang(), room["prefs"]["categories"]),
        room["recent"], [m["name"] for m in room["members"]],
    )
    records = [(db.new_game_id(), m["sid"], room["prefs"], len(room["members"])) for m in room["members"]]
    game["stats_ids"] = [record[0] for record in records]
    return records


@bp.post("/api/prefs")
def api_prefs():
    """Salvează setările. Gazda unei camere le schimbă și pe ale camerei."""
    data = body()
    with db.transaction(db_path()) as conn:
        sid, state, room = load(conn)
        data.pop("name", None)
        data.pop("password", None)
        multi = room is not None
        if multi:
            if rooms.host_index(room, {**db.presence(conn, room["code"]), sid: 0}) != rooms.member_index(room, sid):
                raise GameError("Doar gazda poate schimba setările.")
            room["prefs"] = logic.clean_prefs(data, room["prefs"], words.category_ids(lang()), multi=True)
            room["rev"] += 1
            db.save_room(conn, room)
        state["prefs"] = logic.clean_prefs(data, state["prefs"], words.category_ids(lang()), multi=multi)
        db.save_state(conn, sid, state)
    remember(sid, state)
    return jsonify(ok=True)


@bp.post("/api/start")
def api_start():
    """Partidă pe un singur telefon. Corp gol = aceleași setări ca data trecută."""
    data = body()
    with db.transaction(db_path()) as conn:
        sid, state, room = load(conn)
        state["prefs"] = prefs = logic.clean_prefs(data, state["prefs"], words.category_ids(lang()))
        leave_room(conn, state, sid, room)
        state["game"] = logic.new_game(prefs, words.pairs_for(lang(), prefs["categories"]), state["recent"])
        record = (db.new_game_id(), sid, prefs, len(prefs["players"]))
        state["game"]["stats_ids"] = [record[0]]
        db.save_state(conn, sid, state)
    with db.durable(stats_path()) as conn:
        db.record_games(conn, [record])
        db.save_profile(conn, sid, state["prefs"], state["name"])
    return jsonify(state=game_view(state["game"]))


@bp.post("/api/quit")
def api_quit():
    body()
    with db.transaction(db_path()) as conn:
        sid, state, room = load(conn)
        leave_room(conn, state, sid, room)
        state["game"] = None
        db.save_state(conn, sid, state)
    return jsonify(url=url_for("main.index"))


@bp.post("/api/stats/reset")
def api_reset_stats():
    body()
    with db.durable(stats_path()) as conn:
        db.reset_stats(conn, session_id())
    return jsonify(ok=True)


# --- Camere -------------------------------------------------------------------

def owner_name(room):
    owner = rooms.member_index(room, room["owner"])
    return room["members"][owner if owner is not None else 0]["name"]


def open_rooms():
    with db.reading(db_path()) as conn:
        found = db.recent_rooms(conn, rooms.LISTED_SECONDS)
    listed = []
    for room in found:
        listed.append({
            "code": room["code"],
            "owner": owner_name(room),
            "players": sum(1 for m in room["members"] if m["sid"]),
            "playing": room["game"] is not None,
        })
    return listed


@bp.get("/api/rooms")
def api_rooms():
    return jsonify(rooms=open_rooms())


@bp.post("/api/room/create")
def api_room_create():
    data = body()
    with db.transaction(db_path()) as conn:
        sid, state, room = load(conn)
        name = logic.clean_name(data.get("name"))
        prefs = logic.clean_prefs(data, state["prefs"], words.category_ids(lang()), multi=True)
        db.delete_old_rooms(conn)
        new_room = rooms.create(sid, name, data.get("password"), prefs)
        code = new_room["code"]
        leave_room(conn, state, sid, room)
        state.update(prefs=prefs, name=name, room=code, game=None)
        db.save_room(conn, new_room)
        db.touch(conn, code, sid)
        db.save_state(conn, sid, state)
    remember(sid, state)
    return jsonify(url=url_for("main.lobby"))


@bp.post("/api/room/join")
def api_room_join():
    data = body()
    code = data.get("code")
    code = code if isinstance(code, str) else ""
    error = None
    with db.transaction(db_path()) as conn:
        sid, state, old = load(conn)
        room = db.load_room(conn, code)
        if not room:
            raise GameError("Camera nu mai există. Alege alta din listă.")
        try:
            rooms.join(room, sid, data.get("name"), data.get("password"), data.get("invite"))
        except GameError as problem:
            error = problem  # parolele greșite trebuie să rămână numărate
        else:
            if old and old["code"] != code:
                leave_room(conn, state, sid, old)
            state.update(room=code, game=None, name=room["members"][rooms.member_index(room, sid)]["name"])
            db.touch(conn, code, sid)
            db.save_state(conn, sid, state)
        db.save_room(conn, room)
    if error:
        return error_response(error)
    remember(sid, state)
    return jsonify(url=url_for("main.play"))


@bp.get("/api/room")
def api_room():
    """Întrebat des de fiecare telefon. Răspunde scurt dacă nu s-a schimbat nimic."""
    with db.reading(db_path()) as conn:
        sid, state, room = load(conn)
        if not room:
            return jsonify(gone=True, url=url_for("main.index"))
        seen = db.presence(conn, room["code"])
        if seen.get(sid, 1e9) > 8:
            db.touch(conn, room["code"], sid)
        seen[sid] = 0
        if request.args.get("v") == rooms.version(room, seen):
            return jsonify(same=True)
        return jsonify(state=room_view(room, sid, seen))


@bp.post("/api/room/kick")
def api_room_kick():
    data = body()
    with db.transaction(db_path()) as conn:
        sid, _, room = load(conn)
        if not room or room["game"]:
            raise GameError("Poți scoate pe cineva doar din cameră, înainte de start.")
        seen = {**db.presence(conn, room["code"]), sid: 0}
        me = rooms.member_index(room, sid)
        # Numele, nu poziția: lista se poate schimba între timp.
        target = next((i for i, m in enumerate(room["members"]) if m["name"] == data.get("name")), None)
        if rooms.host_index(room, seen) != me or target in (None, me):
            raise GameError("Doar gazda poate scoate pe cineva.")
        rooms.leave(room, room["members"][target]["sid"])
        db.save_room(conn, room)
        view = room_view(room, sid, seen)
    return jsonify(state=view)


# --- Acțiuni de joc -------------------------------------------------------------

HOST_ACTIONS = {"more-clues", "start-vote", "show-votes", "continue", "next-round", "force", "start", "lobby"}
SINGLE_ACTIONS = {
    "reveal", "hide", "next", "start-vote", "vote", "show-votes", "continue", "guess", "skip-guess", "next-round",
}
MULTI_ACTIONS = HOST_ACTIONS | {"reveal", "ready", "next", "vote", "guess", "skip-guess"}


def check_permission(name, game, me, is_host):
    """Cine are voie să facă o acțiune într-o cameră."""
    if name in HOST_ACTIONS:
        allowed = is_host
    elif name == "next":
        allowed = is_host or (game and game["phase"] == "clues" and game["order"][game["turn"]] == me)
    elif name == "guess":
        allowed = game and me in game["impostors"]
    elif name == "skip-guess":
        allowed = is_host or (game and me in game["impostors"])
    else:
        allowed = True
    if not allowed:
        raise GameError("Nu e rândul tău.", stale=True)


def apply_action(name, game, data, prefs, recent, me):
    """Întoarce False dacă masa rămâne la același pas (mai sunt alții de așteptat)."""
    if name == "hide":
        logic.hide(game)
    elif name == "ready":
        return logic.mark_ready(game, me)
    elif name == "force":
        logic.force(game)
    elif name == "next":
        logic.next_turn(game)
    elif name == "more-clues":
        logic.more_clues(game)
    elif name == "start-vote":
        logic.start_vote(game)
    elif name == "vote":
        # Pe un singur telefon, fiecare vot schimbă jucătorul la rând.
        return logic.cast_vote(game, data.get("target"), me) or me is None
    elif name == "show-votes":
        logic.show_votes(game)
    elif name == "continue":
        logic.continue_after_vote(game)
    elif name == "guess":
        logic.submit_guess(game, data.get("text"))
    elif name == "skip-guess":
        logic.skip_guess(game)
    elif name == "next-round":
        logic.next_round(game, words.pairs_for(lang(), prefs["categories"]), recent)
        return False  # start_round avansează singur pasul
    return True


@bp.post("/api/action/<name>")
def api_action(name):
    """Aplică o acțiune de joc.

    Clientul trimite `step`, pasul pe care îl vede. Dacă jocul a avansat între
    timp (dublu tap, pagină veche), acțiunea este refuzată și primește starea
    curentă, deci niciun jucător nu poate fi sărit din greșeală.
    """
    data = body()
    later = []  # scrieri durabile, făcute după ce ceilalți pot continua
    response = play_action(name, data, later)
    if later:
        with db.durable(stats_path()) as conn:
            for write, *values in later:
                write(conn, *values)
    return response


def play_action(name, data, later):
    with db.transaction(db_path()) as conn:
        sid, state, room = load(conn)
        if name not in (MULTI_ACTIONS if room else SINGLE_ACTIONS):
            abort(404)
        holder = room or state
        game = holder["game"]
        me, seen = None, {}
        if room:
            seen = {**db.presence(conn, room["code"]), sid: 0}
            me = rooms.member_index(room, sid)

        def view():
            return room_view(room, sid, seen) if room else game_view(holder["game"])

        def save():
            if room:
                room["rev"] += 1
                db.save_room(conn, room)
            else:
                db.save_state(conn, sid, state)

        if not game and name != "start":
            if room:
                return jsonify(error=t("Jocul a trecut deja mai departe."), state=view()), 409
            return jsonify(error=t("Nu există o partidă în desfășurare."), url=url_for("main.index")), 409
        try:
            if room:
                check_permission(name, game, me, rooms.host_index(room, seen) == me)
                if name in ("start", "lobby"):
                    if game and game["phase"] != "result":
                        raise GameError("Partida este în desfășurare.", stale=True)
                    rooms.back_to_lobby(room)
                    if name == "start":
                        later.append((db.record_games, start_room_game(room)))
                    me = rooms.member_index(room, sid)
                    save()
                    return jsonify(state=view())
                if name == "reveal":  # doar citire, oricând până la vot
                    return jsonify(logic.reveal(game, me))
            if data.get("step") != game["step"]:
                raise GameError("Jocul a trecut deja mai departe.", stale=True)
            if name == "reveal":
                secret = logic.reveal(game)
                save()
                return jsonify(secret)
            was_over = game["phase"] == "result"
            advanced = apply_action(name, game, data, holder["prefs"], holder["recent"], me)
        except GameError as error:
            # Nimic nu s-a salvat; recitim, ca starea trimisă să fie cea reală.
            if room:
                room = db.load_room(conn, room["code"])
            return error_response(error, view())
        if advanced:
            game["step"] += 1
        if game["phase"] == "result" and not was_over:
            later.append((db.record_round, game["stats_ids"], game["result"]["winner"]))
        save()
        return jsonify(state=view())
