"""Persistența în SQLite, în două baze de date.

Live (sesiuni, camere, prezență): se scrie la fiecare apăsare. Stă în folderul
temporar al serverului și nu așteaptă discul, fiindcă pe PythonAnywhere fiecare
scriere în /home durează mult. Dacă serverul o șterge, se pierd doar partidele
în curs.

Durabilă (statistici, setările fiecărui telefon): stă lângă aplicație și se
scrie rar, după ce baza live a fost eliberată, ca să nu țină pe nimeni pe loc.

Starea nu stă în cookie: acela este semnat, dar nu și criptat, deci cuvintele
secrete din el ar putea fi citite.
"""
import json
import os
import secrets
import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path

LIVE_SCHEMA = """
CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS rooms (
    code TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS presence (
    code TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
    sid TEXT NOT NULL,
    seen_at REAL NOT NULL,
    PRIMARY KEY (code, sid)
);
"""
STATS_SCHEMA = """
CREATE TABLE IF NOT EXISTS profiles (
    owner TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS games (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner TEXT NOT NULL,
    mode TEXT NOT NULL,
    players INTEGER NOT NULL,
    started_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS game_categories (
    game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    category TEXT NOT NULL,
    PRIMARY KEY (game_id, category)
);
CREATE TABLE IF NOT EXISTS rounds (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    winner TEXT NOT NULL CHECK (winner IN ('group', 'impostors')),
    finished_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS games_owner ON games(owner);
CREATE INDEX IF NOT EXISTS rounds_game ON rounds(game_id);
"""
SESSION_MAX_AGE = 90 * 24 * 3600
ROOM_MAX_AGE = 12 * 3600

_local = threading.local()


def _connect(path):
    conn = sqlite3.connect(path, timeout=10, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


# --- Baza live -------------------------------------------------------------------

def _inode(path):
    try:
        return os.stat(path).st_ino
    except FileNotFoundError:
        return None


def _open_live(path):
    Path(path).parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    conn = _connect(path)
    # Fără așteptarea discului: la o cădere de curent se pierd cel mult partidele în curs.
    conn.execute("PRAGMA journal_mode = MEMORY")
    conn.execute("PRAGMA synchronous = OFF")
    conn.executescript(LIVE_SCHEMA)
    return conn


def _live(path):
    """Conexiunea firului curent, refăcută dacă fișierul a fost șters între timp."""
    path = str(path)
    if getattr(_local, "path", None) != path or _local.inode != _inode(path) or _local.inode is None:
        old = getattr(_local, "conn", None)
        if old:
            old.close()
        try:
            _local.conn = _open_live(path)
        except sqlite3.DatabaseError as error:
            if isinstance(error, sqlite3.OperationalError):
                raise
            os.unlink(path)  # fișier stricat de o oprire bruscă
            _local.conn = _open_live(path)
        _local.path, _local.inode = path, _inode(path)
    return _local.conn


@contextmanager
def reading(path):
    yield _live(path)


@contextmanager
def transaction(path):
    """O tranzacție cu blocare la scriere: două apăsări rapide nu se calcă."""
    conn = _live(path)
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield conn
        conn.execute("COMMIT")
    except BaseException:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise


def init_db(live_path, stats_path):
    Path(stats_path).parent.mkdir(parents=True, exist_ok=True)
    conn = _connect(stats_path)
    try:
        conn.executescript(STATS_SCHEMA)
    finally:
        conn.close()
    with transaction(live_path) as conn:
        conn.execute("DELETE FROM sessions WHERE updated_at < ?", (int(time.time()) - SESSION_MAX_AGE,))
    # Conexiunea nu trebuie moștenită de procesele pornite după import.
    _local.conn.close()
    _local.conn = _local.path = None


def load_state(conn, sid):
    row = conn.execute("SELECT state FROM sessions WHERE id = ?", (sid,)).fetchone()
    return json.loads(row["state"]) if row else None


def save_state(conn, sid, state):
    conn.execute(
        "INSERT INTO sessions (id, state, updated_at) VALUES (?, ?, ?) "
        "ON CONFLICT(id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at",
        (sid, json.dumps(state, ensure_ascii=False), int(time.time())),
    )


def load_room(conn, code):
    row = conn.execute("SELECT state FROM rooms WHERE code = ?", (code,)).fetchone()
    return json.loads(row["state"]) if row else None


def save_room(conn, room):
    conn.execute(
        "INSERT INTO rooms (code, state, updated_at) VALUES (?, ?, ?) "
        "ON CONFLICT(code) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at",
        (room["code"], json.dumps(room, ensure_ascii=False), int(time.time())),
    )


def delete_room(conn, code):
    conn.execute("DELETE FROM rooms WHERE code = ?", (code,))


def delete_old_rooms(conn):
    conn.execute("DELETE FROM rooms WHERE updated_at < ?", (int(time.time()) - ROOM_MAX_AGE,))


def presence(conn, code):
    """Câte secunde au trecut de când s-a văzut fiecare telefon din cameră."""
    now = time.time()
    return {r["sid"]: now - r["seen_at"] for r in
            conn.execute("SELECT sid, seen_at FROM presence WHERE code = ?", (code,))}


def touch(conn, code, sid):
    conn.execute(
        "INSERT INTO presence (code, sid, seen_at) VALUES (?, ?, ?) "
        "ON CONFLICT(code, sid) DO UPDATE SET seen_at = excluded.seen_at",
        (code, sid, time.time()),
    )


def recent_rooms(conn, max_idle):
    """Camerele în care s-a văzut cineva de curând."""
    rows = conn.execute(
        "SELECT r.state FROM rooms r WHERE EXISTS "
        "(SELECT 1 FROM presence p WHERE p.code = r.code AND p.seen_at > ?) "
        "ORDER BY r.updated_at DESC LIMIT 30", (time.time() - max_idle,),
    ).fetchall()
    return [json.loads(row["state"]) for row in rows]


# --- Baza durabilă ----------------------------------------------------------------

@contextmanager
def durable(path):
    conn = _connect(path)
    try:
        conn.execute("PRAGMA synchronous = NORMAL")
        conn.execute("BEGIN IMMEDIATE")
        yield conn
        conn.execute("COMMIT")
    finally:
        conn.close()  # o tranzacție neterminată se anulează singură


def new_game_id():
    """Ales dinainte, ca partida să poată porni fără să aștepte statisticile."""
    return secrets.randbits(62)


def record_games(conn, games):
    """`games`: listă de (id, posesor, setări, număr de jucători)."""
    now = int(time.time())
    conn.executemany(
        "INSERT INTO games (id, owner, mode, players, started_at) VALUES (?, ?, ?, ?, ?)",
        [(game_id, owner, prefs["mode"], players, now) for game_id, owner, prefs, players in games],
    )
    conn.executemany(
        "INSERT INTO game_categories (game_id, category) VALUES (?, ?)",
        [(game_id, c) for game_id, _, prefs, _ in games for c in prefs["categories"]],
    )


def record_round(conn, game_ids, winner):
    # Statisticile pot fi șterse în timpul unei partide; atunci runda nu se mai numără.
    conn.executemany(
        "INSERT INTO rounds (game_id, winner, finished_at) SELECT id, ?, ? FROM games WHERE id = ?",
        [(winner, int(time.time()), game_id) for game_id in game_ids],
    )


def save_profile(conn, owner, prefs, name):
    conn.execute(
        "INSERT INTO profiles (owner, data, updated_at) VALUES (?, ?, ?) "
        "ON CONFLICT(owner) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
        (owner, json.dumps({"prefs": prefs, "name": name}, ensure_ascii=False), int(time.time())),
    )


def load_profile(path, owner):
    """Setările salvate ale unui telefon sau None."""
    conn = _connect(path)
    try:
        row = conn.execute("SELECT data FROM profiles WHERE owner = ?", (owner,)).fetchone()
        if row:
            return json.loads(row["data"])
        # Până la versiunea aceasta, sesiunile stăteau în baza durabilă.
        if conn.execute("SELECT 1 FROM sqlite_master WHERE name = 'sessions'").fetchone():
            row = conn.execute("SELECT state FROM sessions WHERE id = ?", (owner,)).fetchone()
            return json.loads(row["state"]) if row else None
        return None
    finally:
        conn.close()


def get_stats(path, owner):
    """Contează doar partidele cu cel puțin o rundă terminată."""
    conn = _connect(path)
    try:
        totals = conn.execute(
            "SELECT COUNT(DISTINCT g.id) AS games, COUNT(r.id) AS rounds, "
            "COALESCE(SUM(r.winner = 'group'), 0) AS group_wins, "
            "COALESCE(SUM(r.winner = 'impostors'), 0) AS impostor_wins "
            "FROM games g JOIN rounds r ON r.game_id = g.id WHERE g.owner = ?",
            (owner,),
        ).fetchone()
        categories = conn.execute(
            "SELECT c.category AS id, COUNT(*) AS games FROM game_categories c "
            "JOIN games g ON g.id = c.game_id "
            "WHERE g.owner = ? AND EXISTS (SELECT 1 FROM rounds r WHERE r.game_id = g.id) "
            "GROUP BY c.category ORDER BY games DESC, c.category LIMIT 5",
            (owner,),
        ).fetchall()
    finally:
        conn.close()
    return dict(totals), [dict(row) for row in categories]


def reset_stats(conn, owner):
    conn.execute("DELETE FROM games WHERE owner = ?", (owner,))
