"""Test de încărcare: câți oameni pot juca deodată, fiecare pe telefonul lui.

    python tools/load_test.py                                        # local, 50 de jucători
    python tools/load_test.py https://CONT.pythonanywhere.com --players 100

Fiecare jucător simulat are sesiunea lui și face ce face un telefon real:
întreabă serverul la 1,5 secunde, își vede cuvântul, dă indicii și votează.
Jucătorii sunt împărțiți în camere, fiindcă o cameră are cel mult 15 locuri.
Folosește doar biblioteca standard Python.
"""
import argparse
import http.cookiejar
import json
import random
import threading
import time
import urllib.error
import urllib.request
from collections import Counter

PASSWORD = "test-incarcare"
lock = threading.Lock()
timings = {"poll": [], "action": []}
failures = Counter()
rounds = Counter()


class Player(threading.Thread):
    def __init__(self, base, room, seat, size, stop_at):
        super().__init__(daemon=True)
        self.base, self.room, self.seat, self.size, self.stop_at = base, room, seat, size, stop_at
        self.name_in_room = f"T{room['id']}-{seat + 1}"
        self.http = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        self.state = None
        self.last_step = None
        self.latency = 0

    def call(self, path, data=None):
        """Întoarce (cod, răspuns). Codul 0 înseamnă că serverul nu a răspuns."""
        body = None if data is None else json.dumps(data).encode()
        request = urllib.request.Request(
            f"{self.base}/api/{path}", body, {"Content-Type": "application/json", "User-Agent": "impostor-load-test"})
        kind = "poll" if data is None else "action"
        start = time.perf_counter()
        try:
            with self.http.open(request, timeout=30) as response:
                code, text = response.status, response.read()
        except urllib.error.HTTPError as error:
            code, text = error.code, error.read()
        except OSError as error:
            code, text = 0, str(error).encode()
        self.latency = time.perf_counter() - start
        try:
            answer = json.loads(text)
        except ValueError:
            answer = {}
        with lock:
            timings[kind].append(self.latency)
            # 409 este normal: altcineva a mutat jocul mai departe între timp.
            if code not in (200, 409):
                failures[f"{path.split('?')[0]}: {code or 'fără răspuns'} {answer.get('error', '')}".strip()] += 1
        return code, answer

    def run(self):
        time.sleep(random.uniform(0, 2))
        if not self.enter():
            return
        while time.time() < self.stop_at:
            version = self.state["v"] if self.state else ""
            _, answer = self.call(f"room?v={version}")
            if "state" in answer:
                self.state = answer["state"]
            if self.state:
                self.play()
            time.sleep(min(5, max(1.5, self.latency * 6)))
        self.call("stats/reset", {})
        self.call("quit", {})

    def enter(self):
        if self.seat == 0:
            code, _ = self.call("room/create", {"name": self.name_in_room, "password": PASSWORD, "laps": 1})
            if code == 200:
                self.room["code"] = self.call("room?v=")[1].get("state", {}).get("code")
            self.room["open"].set()
            return bool(self.room.get("code"))
        self.room["open"].wait(60)
        if not self.room.get("code"):
            return False
        return self.call("room/join", {"code": self.room["code"], "name": self.name_in_room, "password": PASSWORD})[0] == 200

    def act(self, name, **data):
        code, answer = self.call(f"action/{name}", {"step": self.state["step"], **data})
        if "state" in answer:
            self.state = answer["state"]
        return code == 200

    def play(self):
        state, me = self.state, self.state["me"]
        phase, host = state["phase"], state["isHost"]
        time.sleep(random.uniform(0.1, 0.8))  # un om nu apasă instant
        if phase == "lobby":
            if host and len(state["members"]) == self.size:
                self.act("start")
        elif phase == "reveal":
            if me not in state["ready"]:
                self.act("reveal")
                self.act("ready")
        elif phase == "clues":
            if state["order"][state["turn"]] == me:
                self.act("next")
        elif phase == "vote":
            vote = state["vote"]
            if me in vote["voters"] and me not in vote["voted"]:
                self.act("vote", target=random.choice([c for c in vote["candidates"] if c != me]))
        elif phase == "guess":
            if me in state["impostors"]:
                self.act("skip-guess")
        elif host:
            if phase == "result":
                if self.act("start" if state["last"] else "next-round"):
                    with lock:
                        rounds[self.room["id"]] += 1
            else:
                self.act({"discuss": "start-vote", "vote_ready": "show-votes", "vote_result": "continue"}[phase])


def percentile(values, share):
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, int(len(ordered) * share))] * 1000 if ordered else 0


def main():
    parser = argparse.ArgumentParser(description="Test de încărcare pentru IMPOSTOR")
    parser.add_argument("url", nargs="?", default="http://127.0.0.1:5000")
    parser.add_argument("--players", type=int, default=50, help="câți jucători deodată (implicit 50)")
    parser.add_argument("--room-size", type=int, default=10, help="jucători într-o cameră, 3-15 (implicit 10)")
    parser.add_argument("--seconds", type=int, default=60, help="cât durează testul (implicit 60)")
    options = parser.parse_args()
    if not 3 <= options.room_size <= 15 or options.players < 3:
        parser.error("O cameră are între 3 și 15 jucători.")

    # Împărțim jucătorii cât mai egal, fără camere sub 3 oameni.
    count = max(1, -(-options.players // options.room_size))
    while count > 1 and options.players // count < 3:
        count -= 1
    sizes = [options.players // count + (i < options.players % count) for i in range(count)]
    print(f"{options.players} jucători în {count} camere, {options.seconds} secunde, pe {options.url}")

    started = time.time()
    players = []
    for number, size in enumerate(sizes, 1):
        room = {"id": number, "open": threading.Event()}
        players += [Player(options.url.rstrip("/"), room, seat, size, started + options.seconds) for seat in range(size)]
    for player in players:
        player.start()
    while any(player.is_alive() for player in players) and time.time() < started + options.seconds + 60:
        time.sleep(5)
        with lock:
            total = sum(map(len, timings.values()))
            print(f"  {time.time() - started:4.0f} s: {total} cereri, {sum(rounds.values())} runde, {sum(failures.values())} erori")

    elapsed = time.time() - started
    everything = timings["poll"] + timings["action"]
    print(f"\nCereri: {len(everything)} ({len(everything) / elapsed:.0f} pe secundă)")
    for kind, label in (("poll", "Actualizare ecran"), ("action", "Apăsare buton")):
        values = timings[kind]
        print(f"{label}: de obicei {percentile(values, .5):.0f} ms, 95% sub {percentile(values, .95):.0f} ms, "
              f"cel mai lent {percentile(values, 1):.0f} ms")
    stuck = [number for number in range(1, count + 1) if not rounds[number]]
    print(f"Runde terminate: {sum(rounds.values())}; camere fără nicio rundă terminată: {len(stuck)}")
    for message, times in failures.most_common(8):
        print(f"  {times} x {message}")

    slow = percentile(everything, .95)
    if failures or stuck:
        verdict = "PICAT: au fost erori sau camere blocate. Încearcă mai puțini jucători."
    elif slow > 1500:
        verdict = "LA LIMITĂ: merge, dar se simte greoi."
    else:
        verdict = f"TRECUT: {options.players} de jucători merg bine."
    print(f"\n{verdict}")
    raise SystemExit(bool(failures or stuck))


if __name__ == "__main__":
    main()
