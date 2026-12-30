"""Persistența în SQLite: starea sesiunilor și statisticile.

Starea stă în baza de date, nu în memorie sau în cookie: PythonAnywhere poate
porni mai multe procese, iar cookie-ul Flask este semnat, dar nu și criptat,
deci cuvintele secrete din el ar putea fi citite.
"""
import json
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    state TEXT NOT NULL,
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
CREATE INDEX IF NOT EXISTS games_owner ON games(owner);
CREATE INDEX IF NOT EXISTS rounds_game ON rounds(game_id);
"""
SESSION_MAX_AGE = 90 * 24 * 3600
ROOM_MAX_AGE = 12 * 3600


def _connect(path):
    conn = sqlite3.connect(path, timeout=10, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


@contextmanager
def reading(path):
    conn = _connect(path)
    try:
        yield conn
    finally:
        conn.close()


@contextmanager
def transaction(path):
    """O tranzacție cu blocare la scriere: două apăsări rapide nu se calcă."""
    conn = _connect(path)
    try:
        conn.execute("BEGIN IMMEDIATE")
        yield conn
        conn.execute("COMMIT")
    except BaseException:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()


def init_db(path):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    conn = _connect(path)
    try:
        conn.executescript(SCHEMA)
        conn.execute("DELETE FROM sessions WHERE updated_at < ?", (int(time.time()) - SESSION_MAX_AGE,))
    finally:
        conn.close()


def read_state(path, sid):
    conn = _connect(path)
    try:
        row = conn.execute("SELECT state FROM sessions WHERE id = ?", (sid,)).fetchone()
    finally:
        conn.close()
    return json.loads(row["state"]) if row else None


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


def record_game(conn, owner, prefs, players):
    cursor = conn.execute(
        "INSERT INTO games (owner, mode, players, started_at) VALUES (?, ?, ?, ?)",
        (owner, prefs["mode"], players, int(time.time())),
    )
    conn.executemany(
        "INSERT INTO game_categories (game_id, category) VALUES (?, ?)",
        [(cursor.lastrowid, c) for c in prefs["categories"]],
    )
    return cursor.lastrowid


def record_round(conn, game_id, winner):
    # Statisticile pot fi șterse în timpul unei partide; atunci runda nu se mai numără.
    if conn.execute("SELECT 1 FROM games WHERE id = ?", (game_id,)).fetchone():
        conn.execute(
            "INSERT INTO rounds (game_id, winner, finished_at) VALUES (?, ?, ?)",
            (game_id, winner, int(time.time())),
        )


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
