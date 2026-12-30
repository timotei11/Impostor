"""Camerele: o partidă în care fiecare joacă pe telefonul lui.

O cameră este un dict JSON păstrat pe server. Poziția unui om în `members` este
și indexul lui de jucător cât ține partida.
"""
import hmac
import secrets
import time

import game_logic as logic
from game_logic import GameError

ONLINE_SECONDS = 25
HOST_GRACE_SECONDS = 60
LISTED_SECONDS = 300
MAX_FAILS_PER_MINUTE = 10


def create(sid, name, password, prefs):
    if not isinstance(password, str) or not 3 <= len(password.strip()) <= 30:
        raise GameError("Parola trebuie să aibă între 3 și 30 de caractere.")
    return {
        "code": secrets.token_urlsafe(9),  # identificator intern, nu se afișează
        "owner": sid,
        "invite": secrets.token_urlsafe(12),  # din link: ține loc de parolă
        # Necriptată, fiindcă cei din cameră o pot revedea. Camera se șterge în câteva ore.
        "password": password.strip(),
        "members": [{"sid": sid, "name": logic.clean_name(name)}],
        "prefs": prefs,
        "recent": [],
        "fails": [],
        "game": None,
        "rev": 1,
    }


def is_invited(room, invite):
    known = room.get("invite")
    return bool(known) and isinstance(invite, str) and hmac.compare_digest(known.encode(), invite.encode())


def join(room, sid, name, password, invite=None):
    """Ridică GameError dacă nu se poate intra. Încercările greșite se numără.

    Cine vine din linkul trimis din cameră (`invite`) nu mai are nevoie de parolă.
    """
    if member_index(room, sid) is not None:
        return
    if not is_invited(room, invite):
        _check_password(room, password)
    if room["game"]:
        raise GameError("Partida a început deja. Poți intra când gazda se întoarce în cameră.")
    if len(room["members"]) >= logic.MAX_PLAYERS:
        raise GameError("Camera este plină.")
    name = logic.clean_name(name)
    if any(m["name"].casefold() == name.casefold() for m in room["members"]):
        raise GameError("Numele „{name}” este luat. Alege altul.", name=name)
    room["members"].append({"sid": sid, "name": name})
    room["rev"] += 1


def _check_password(room, password):
    now = time.time()
    room["fails"] = [at for at in room["fails"] if now - at < 60]
    if len(room["fails"]) >= MAX_FAILS_PER_MINUTE:
        raise GameError("Prea multe parole greșite. Încearcă din nou peste un minut.")
    if not isinstance(password, str) or not hmac.compare_digest(room["password"].encode(), password.strip().encode()):
        room["fails"].append(now)
        raise GameError("Parola nu este corectă.")


def member_index(room, sid):
    return next((i for i, m in enumerate(room["members"]) if m["sid"] == sid), None)


def leave(room, sid):
    """Scoate un om. Întoarce True dacă în cameră nu a mai rămas nimeni."""
    index = member_index(room, sid)
    if index is None:
        return False
    if room["game"]:
        # Pozițiile celorlalți nu se schimbă cât ține partida.
        room["members"][index]["sid"] = None
        if logic.leave(room["game"], index):
            room["game"]["step"] += 1
    else:
        room["members"].pop(index)
    left = [m["sid"] for m in room["members"] if m["sid"]]
    if room["owner"] == sid and left:
        room["owner"] = left[0]
    room["rev"] += 1
    return not left


def back_to_lobby(room):
    room["game"] = None
    room["members"] = [m for m in room["members"] if m["sid"]]


def is_online(room, seen, index):
    sid = room["members"][index]["sid"]
    return sid is not None and seen.get(sid, 1e9) < ONLINE_SECONDS


def host_index(room, seen):
    """Cine conduce acum. Dacă gazda dispare un minut, preia primul om activ,
    iar gazda își reia rolul când revine."""
    owner = member_index(room, room["owner"])
    if owner is not None and seen.get(room["owner"], 1e9) < HOST_GRACE_SECONDS:
        return owner
    return next((i for i in range(len(room["members"])) if is_online(room, seen, i)), owner)


def version(room, seen):
    online = "".join("1" if is_online(room, seen, i) else "0" for i in range(len(room["members"])))
    return f"{room['rev']}.{host_index(room, seen)}.{online}"
