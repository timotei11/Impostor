"""python -m unittest discover tests"""
import json
import os
import sys
import tempfile
import unittest
from collections import Counter
from pathlib import Path

_tmp = tempfile.TemporaryDirectory()
os.environ["IMPOSTOR_INSTANCE_DIR"] = _tmp.name
os.environ["IMPOSTOR_LIVE_DIR"] = _tmp.name + "/live"
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import database  # noqa: E402
import game_logic as logic  # noqa: E402
import words  # noqa: E402
from app import app  # noqa: E402


class Table:
    """O masă de joc: un browser plus acces la starea secretă, pentru verificări."""

    def __init__(self, players=5, **prefs):
        self.http = app.test_client()
        self.names = [f"J{i}" for i in range(players)]
        response = self.http.post("/api/start", json={"players": self.names, **prefs})
        assert response.status_code == 200, response.json
        self.state = response.json["state"]

    @property
    def secret(self):
        with self.http.session_transaction() as session:
            sid = session["sid"]
        with database.reading(app.config["LIVE_DATABASE"]) as conn:
            return database.load_state(conn, sid)["game"]

    def raw(self, action, **data):
        return self.http.post(f"/api/action/{action}", json={"step": self.state["step"], **data})

    def act(self, action, **data):
        response = self.raw(action, **data)
        assert response.status_code == 200, (action, response.json)
        self.state = response.json["state"]
        return self.state

    def deal(self):
        seen = []
        while self.state["phase"] == "reveal":
            seen.append(self.raw("reveal").json)
            self.act("hide")
        return seen

    def to_vote(self):
        if self.state["phase"] == "reveal":
            self.deal()
        self.act("start-vote")

    def vote(self, choose):
        while self.state["phase"] == "vote":
            vote = self.state["vote"]
            options = [c for c in vote["candidates"] if c != vote["voter"]]
            self.act("vote", target=choose(vote["voter"], options))
        return self.act("show-votes")["voteResult"]

    def vote_for(self, target):
        return self.vote(lambda voter, options: target if target in options else options[0])

    def innocent(self):
        return next(i for i in range(len(self.names)) if i not in self.secret["impostors"])


class Scenarios(unittest.TestCase):
    def check_deal(self, players, impostors, mode):
        table = Table(players, mode=mode, impostors=impostors)
        seen, secret = table.deal(), table.secret
        self.assertEqual(len(seen), players)
        self.assertEqual(len(secret["impostors"]), impostors)
        for i, answer in enumerate(seen):
            impostor = i in secret["impostors"]
            self.assertEqual(answer, {"word": secret["impostor_word"] if impostor else secret["word"], "impostor": impostor})
        self.assertEqual(table.state["phase"], "discuss")  # fără ecranul de indicii pe un singur telefon
        return table

    def test_1_three_players(self):
        self.check_deal(3, 1, "classic")

    def test_2_five_players(self):
        self.check_deal(5, 1, "classic")

    def test_3_ten_players_two_impostors(self):
        table = self.check_deal(10, 2, "custom")
        first, second = table.secret["impostors"]
        table.to_vote()
        self.assertEqual(table.vote_for(first)["left"], 1)
        self.assertEqual(table.act("continue")["phase"], "discuss")
        table.to_vote()
        self.assertEqual(table.state["vote"]["total"], 9)
        self.assertNotIn(first, table.state["vote"]["candidates"])
        self.assertEqual(table.vote_for(second)["left"], 0)
        self.assertEqual(table.act("continue")["phase"], "guess")
        state = table.act("skip-guess")
        self.assertEqual(state["result"]["winner"], "group")
        self.assertEqual(state["impostors"], [first, second])

    def test_4_impostor_caught(self):
        table = Table(5, final_guess=False)
        impostor = table.secret["impostors"][0]
        table.to_vote()
        self.assertEqual(table.vote_for(impostor)["outcome"], "caught")
        state = table.act("continue")
        self.assertEqual(state["result"]["winner"], "group")
        self.assertEqual(state["scores"], [0 if i == impostor else 1 for i in range(5)])

    def test_5_innocent_voted(self):
        table = Table(5)
        table.to_vote()
        self.assertEqual(table.vote_for(table.innocent())["outcome"], "innocent")
        state = table.act("continue")
        self.assertEqual(state["result"]["winner"], "impostors")
        self.assertEqual(state["scores"][state["impostors"][0]], 2)

    def test_6_final_guess(self):
        for right, winner in ((True, "impostors"), (False, "group")):
            table = Table(5)
            table.to_vote()
            table.vote_for(table.secret["impostors"][0])
            table.act("continue")
            text = table.secret["word"].upper() if right else "xyzxyz"
            self.assertEqual(table.act("guess", text=text)["result"]["winner"], winner)

    def test_7_ties(self):
        table = Table(4)
        impostor = table.secret["impostors"][0]
        other = table.innocent()
        pair = {impostor: other, other: impostor}
        rest = [i for i in range(4) if i not in pair]
        split = lambda voter, _: pair.get(voter, impostor if voter == rest[0] else other)  # noqa: E731
        table.to_vote()
        self.assertEqual(table.vote(split)["outcome"], "tie")
        table.act("continue")
        self.assertTrue(table.state["vote"]["runoff"])
        self.assertEqual(sorted(table.state["vote"]["candidates"]), sorted(pair))
        self.assertEqual(table.vote(split)["outcome"], "deadlock")
        self.assertEqual(table.act("continue")["result"]["winner"], "impostors")

        table = Table(3)
        table.to_vote()
        self.assertEqual(table.vote(lambda v, _: (v + 1) % 3)["outcome"], "tie")
        table.act("continue")
        self.assertEqual(table.vote_for(table.secret["impostors"][0])["outcome"], "caught")

    def test_every_size_and_mode_plays_to_the_end(self):
        for players in range(3, 16):
            for mode in logic.MODES:
                low, high = logic.impostor_range(mode, players)
                for count in range(low, high + 1):
                    table = Table(players, mode=mode, impostors=count, rounds=2)
                    for round_number in (1, 2):
                        self.assertEqual(table.state["round"], round_number)
                        impostors = table.secret["impostors"]
                        self.assertEqual(len(impostors), count)
                        for impostor in impostors:
                            table.to_vote()
                            table.vote_for(impostor)
                            table.act("continue")
                        table.act("skip-guess")
                        if round_number == 1:
                            table.act("next-round")
                    self.assertTrue(table.state["last"])


class Privacy(unittest.TestCase):
    def test_nothing_leaks_before_the_result(self):
        for mode in ("classic", "mystery"):
            table = Table(5, mode=mode, hints=False)
            secret = table.secret
            hidden = [w for w in (secret["word"], secret["impostor_word"]) if w]

            def check():
                page = table.http.get("/play", follow_redirects=True)
                for text in (page.text, json.dumps(table.state, ensure_ascii=False)):
                    for word in hidden:
                        self.assertNotIn(f"{word}", text.replace(page.request.host, ""))
                    self.assertNotIn('"impostors"', text)
                self.assertEqual(page.headers["Cache-Control"], "no-store")

            while table.state["phase"] != "vote_ready":
                check()
                phase = table.state["phase"]
                if phase == "reveal":
                    table.raw("reveal")
                    check()
                    table.act("hide")
                elif phase == "discuss":
                    table.act("start-vote")
                else:
                    vote = table.state["vote"]
                    self.assertNotIn("ballots", vote)
                    table.act("vote", target=next(c for c in vote["candidates"] if c != vote["voter"]))
            check()

    def test_cookie_has_no_game_data(self):
        table = Table(5)
        with table.http.session_transaction() as session:
            self.assertEqual(set(session), {"sid", "_permanent"})

    def test_double_tap_and_skipping(self):
        table = Table(3)
        self.assertEqual(table.raw("hide").status_code, 400)  # nu poți sări peste vedere
        table.raw("reveal")
        self.assertEqual(table.raw("hide").status_code, 200)
        again = table.raw("hide")  # același pas, a doua apăsare
        self.assertEqual(again.status_code, 409)
        self.assertEqual(again.json["state"]["current"], 1)
        self.assertEqual(table.raw("reveal").status_code, 409)  # pagină veche
        self.assertEqual(table.raw("show-votes").status_code, 409)

    def test_self_vote_rejected(self):
        table = Table(3)
        table.to_vote()
        self.assertEqual(table.raw("vote", target=table.state["vote"]["voter"]).status_code, 400)
        self.assertEqual(table.raw("vote", target=99).status_code, 400)


class Room:
    """O cameră cu câte un client pentru fiecare telefon. Primul este gazda."""

    def __init__(self, players=5, **prefs):
        self.phones = [app.test_client() for _ in range(players)]
        response = self.phones[0].post("/api/room/create", json={"name": "P0", "password": "secret", **prefs})
        assert response.status_code == 200, response.json
        self.code = self.view(0)["code"]
        for i in range(1, players):
            assert self.join(i).status_code == 200

    def join(self, i, password="secret", name=None):
        return self.phones[i].post("/api/room/join", json={"code": self.code, "name": name or f"P{i}", "password": password})

    def view(self, i):
        return self.phones[i].get("/api/room").json["state"]

    def raw(self, i, action, step=None, **data):
        return self.phones[i].post(f"/api/action/{action}", json={"step": self.view(i)["step"] if step is None else step, **data})

    def act(self, i, action, **data):
        response = self.raw(i, action, **data)
        assert response.status_code == 200, (i, action, response.json)
        return response.json.get("state")

    @property
    def secret(self):
        with database.reading(app.config["LIVE_DATABASE"]) as conn:
            return database.load_room(conn, self.code)["game"]

    def play_clues(self):
        while self.view(0)["phase"] == "clues":
            state = self.view(0)
            self.act(state["order"][state["turn"]], "next")

    def vote_for(self, target):
        """Toți votează cu același `step`, ca telefoanele care apasă deodată."""
        state = self.view(0)
        for voter in state["vote"]["voters"]:
            options = [c for c in state["vote"]["candidates"] if c != voter]
            response = self.raw(voter, "vote", step=state["step"], target=target if target in options else options[0])
            assert response.status_code == 200, response.json
        return self.act(0, "show-votes")["voteResult"]


class Rooms(unittest.TestCase):
    def ready_all(self, room):
        step = room.view(0)["step"]
        for i in range(len(room.phones)):
            self.assertEqual(room.raw(i, "ready", step=step).status_code, 200)

    def test_full_game(self):
        room = Room(7, mode="custom", impostors=2, laps=2, timer=10)
        self.assertEqual(room.raw(3, "start").status_code, 409)  # doar gazda
        room.act(0, "start")
        secret = room.secret
        for i in range(7):
            impostor = i in secret["impostors"]
            self.assertEqual(room.raw(i, "reveal").json,
                             {"word": secret["impostor_word"] if impostor else secret["word"], "impostor": impostor})
        self.ready_all(room)
        state = room.view(0)
        self.assertEqual((state["phase"], state["lap"], state["timer"]), ("clues", 1, 10))
        current = state["order"][0]
        other = next(i for i in range(1, 7) if i != current)
        self.assertEqual(room.raw(other, "next").status_code, 409)  # nu e rândul lui
        room.play_clues()
        state = room.view(0)
        self.assertEqual((state["phase"], state["moreClues"]), ("discuss", False))
        self.assertEqual(room.raw(0, "more-clues").status_code, 400)
        first, second = secret["impostors"]
        room.act(0, "start-vote")
        self.assertEqual(room.vote_for(first)["left"], 1)
        room.act(0, "continue")
        room.act(0, "start-vote")
        self.assertEqual(room.raw(first, "vote", target=second).status_code, 409)  # prins, nu mai votează
        room.vote_for(second)
        self.assertEqual(room.act(0, "continue")["phase"], "guess")
        innocent = next(i for i in range(7) if i not in secret["impostors"])
        self.assertEqual(room.raw(innocent, "guess", text=secret["word"]).status_code, 409)
        self.assertEqual(room.act(first, "guess", text=secret["word"])["result"]["winner"], "impostors")
        for phone in room.phones:
            self.assertNotIn("Încă nicio rundă", phone.get("/stats").text)
        self.assertEqual(room.act(0, "next-round")["round"], 2)

    def test_free_laps(self):
        room = Room(3)
        room.act(0, "start")
        self.ready_all(room)
        room.play_clues()
        self.assertTrue(room.view(0)["moreClues"])
        self.assertEqual(room.act(0, "more-clues")["lap"], 2)

    def test_nothing_leaks(self):
        for prefs in ({}, {"show_role": False}, {"mode": "mystery"}):
            room = Room(5, hints=False, **prefs)
            room.act(0, "start")
            secret = room.secret

            def check():
                for phone in room.phones:
                    for text in (phone.get("/play", follow_redirects=True).text, phone.get("/api/room").text):
                        text = text.encode().decode("unicode_escape", "ignore") if text.startswith("{") else text
                        self.assertNotIn('"impostors"', text)
                        self.assertNotIn(f'"{secret["word"]}"', text)
                        self.assertNotIn("ballots", text)

            check()
            self.ready_all(room)
            check()
            room.play_clues()
            check()
            room.act(0, "start-vote")
            room.act(1, "vote", target=2)
            check()
            if prefs.get("show_role") is False:
                self.assertEqual({room.raw(i, "reveal").json["impostor"] for i in range(5)}, {None})

    def test_joining(self):
        room = Room(3)
        room.phones += [app.test_client() for _ in range(3)]
        self.assertIn(room.code, [r["code"] for r in room.phones[3].get("/api/rooms").json["rooms"]])
        self.assertNotIn("secret", room.phones[3].get("/api/rooms").text)
        self.assertNotIn("secret", room.phones[3].get(f"/join/{room.code}").text)
        self.assertEqual(room.view(2)["password"], "secret")  # cei din cameră o pot revedea
        self.assertEqual(room.join(3, name="p1").json["error"], "Numele „p1” este luat. Alege altul.")
        for _ in range(10):
            self.assertEqual(room.join(3, password="gresit").json["error"], "Parola nu este corectă.")
        self.assertIn("Prea multe", room.join(3).json["error"])  # nici parola bună nu mai trece un minut
        other = Room(3)
        other.act(0, "start")
        other.phones.append(app.test_client())
        self.assertIn("a început deja", other.join(3).json["error"])
        for bad in ({"name": "", "password": "abc"}, {"name": "A", "password": "ab"}, {"name": "A"}):
            self.assertEqual(app.test_client().post("/api/room/create", json=bad).status_code, 400)

    def test_invite_link_needs_no_password(self):
        room = Room(3)
        link = room.view(1)["invite"]
        code, invite = link.split("/")[-2:]
        self.assertEqual(code, room.code)
        guest = app.test_client()
        page = guest.get(link).text
        self.assertIn("P0", page)
        self.assertNotIn('id="password"', page)
        self.assertEqual(guest.post("/api/room/join", json={"code": code, "invite": invite, "name": "Dan"}).status_code, 200)
        self.assertEqual(len(room.view(0)["members"]), 4)
        # Secretul din link nu se vede din afara camerei, iar unul greșit cere parola.
        stranger = app.test_client()
        self.assertNotIn(invite, stranger.get("/api/rooms").text + stranger.get(f"/join/{code}").text)
        self.assertIn('id="password"', stranger.get(f"/join/{code}/gresit").text)
        for bad in ("gresit", "", None, 5):
            self.assertEqual(stranger.post("/api/room/join", json={"code": code, "invite": bad, "name": "X"}).status_code, 400)

    def test_too_few_players_for_impostors(self):
        room = Room(6, mode="custom", impostors=3)
        self.assertEqual(room.view(0)["needed"], 7)
        self.assertIn("cel puțin 7", room.raw(0, "start").json["error"])

    def test_leaving_does_not_block_the_game(self):
        room = Room(5)
        room.act(0, "start")
        for i in (0, 1, 2, 3):
            room.act(i, "ready")
        room.phones[4].post("/api/quit", json={})
        state = room.view(0)
        self.assertEqual(state["phase"], "clues")
        self.assertNotIn(4, state["order"])
        current = state["order"][0]
        room.phones[current].post("/api/quit", json={})
        left = next(i for i in range(4) if i != current)
        state = room.view(left)
        self.assertEqual((state["phase"], state["turn"]), ("clues", 1))
        host = state["host"]
        while room.view(host)["phase"] == "clues":
            room.act(host, "next")
        room.act(host, "start-vote")
        voters = room.view(host)["vote"]["voters"]
        self.assertEqual(len(voters), 3)
        for i in voters[:2]:
            room.act(i, "vote", target=next(c for c in range(5) if c != i))
        room.phones[voters[2]].post("/api/quit", json={})
        self.assertEqual(room.view(voters[0])["phase"], "vote_ready")

    def test_host_can_force_and_kick(self):
        room = Room(4)
        self.assertEqual(room.phones[1].post("/api/room/kick", json={"name": "P2"}).status_code, 400)
        self.assertEqual(room.phones[0].post("/api/room/kick", json={"name": "P3"}).status_code, 200)
        self.assertTrue(room.phones[3].get("/api/room").json["gone"])
        room.act(0, "start")
        room.act(0, "ready")
        self.assertEqual(room.act(0, "force")["phase"], "clues")
        room.play_clues()
        room.act(0, "start-vote")
        self.assertEqual(room.raw(0, "force").status_code, 400)
        room.act(0, "vote", target=1)
        self.assertEqual(room.raw(0, "vote", target=1).status_code, 409)
        self.assertEqual(room.act(0, "force")["phase"], "vote_ready")

    def test_host_role_moves_and_returns(self):
        room = Room(3)
        with room.phones[0].session_transaction() as session:
            sid = session["sid"]
        with database.transaction(app.config["LIVE_DATABASE"]) as conn:
            conn.execute("UPDATE presence SET seen_at = seen_at - 100 WHERE sid = ?", (sid,))
        self.assertEqual(room.view(1)["host"], 1)
        self.assertEqual(room.view(0)["host"], 0)
        self.assertEqual(room.view(1)["host"], 0)

    def test_polling_is_short_when_nothing_changes(self):
        room = Room(3)
        state = room.view(1)
        self.assertEqual(room.phones[1].get("/api/room", query_string={"v": state["v"]}).json, {"same": True})


class Rules(unittest.TestCase):
    def test_invalid_setup(self):
        http = app.test_client()
        bad = [
            {"players": ["a", "b"]}, {"players": [f"p{i}" for i in range(16)]},
            {"players": ["Ana", "ana", "Ion"]}, {"players": ["Ana", " ", "Ion"]}, {"players": "abc"},
            {"categories": []}, {"categories": ["nope"]}, {"rounds": 0}, {"timer": 7}, {"mode": "x"},
            {"mode": "double"}, {"impostors": True}, {"impostors": 4}, {"laps": 4},
        ]
        for prefs in bad:
            self.assertEqual(http.post("/api/start", json=prefs).status_code, 400, prefs)
        self.assertEqual(http.post("/api/start", data={"mode": "classic"}).status_code, 400)

    def test_impostor_count_is_clamped(self):
        for players, most in ((3, 1), (4, 1), (5, 2), (6, 2), (7, 3), (15, 3)):
            for mode in ("custom", "mystery"):
                self.assertEqual(Table(players, mode=mode, impostors=3).state["impostorCount"], most)
        self.assertEqual(Table(15, mode="classic", impostors=3).state["impostorCount"], 1)

    def test_hidden_role(self):
        table = Table(5, show_role=False)
        self.assertEqual({a["impostor"] for a in table.deal()}, {None})
        table = Table(5, mode="mystery", show_role=False)  # în Mystery știe mereu
        self.assertEqual([a["word"] is None for a in table.deal()], [i in table.secret["impostors"] for i in range(5)])

    def test_settings_survive_a_lost_live_database(self):
        table = Table(4, mode="mystery", rounds=5)
        Path(app.config["LIVE_DATABASE"]).unlink()
        self.assertEqual(table.http.get("/reveal").status_code, 302)  # partida s-a pierdut
        state = table.http.post("/api/start", json={}).json["state"]  # dar setările nu
        self.assertEqual((state["players"], state["rounds"]), (table.names, 5))

    def test_old_session_is_upgraded(self):
        http = app.test_client()
        http.get("/")
        with http.session_transaction() as session:
            sid = session["sid"]
        old = {"prefs": {"players": ["Ana", "Ion", "Dan"], "mode": "double", "timer": 90, "categories": ["food"]}, "game": {"phase": "clues"}}
        with database.durable(app.config["DATABASE"]) as conn:
            conn.execute("CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, state TEXT, updated_at INTEGER)")
            conn.execute("INSERT INTO sessions VALUES (?, ?, 0)", (sid, json.dumps(old)))
        self.assertEqual(http.get("/").status_code, 200)
        self.assertEqual(http.post("/api/start", json={}).json["state"]["players"], ["Ana", "Ion", "Dan"])

    def test_roles_are_random(self):
        seen = Counter(Table(5).secret["impostors"][0] for _ in range(200))
        self.assertEqual(len(seen), 5)

    def test_pairs_do_not_repeat(self):
        pairs, recent = words.pairs_for("ro", ["food"]), []
        drawn = [logic.pick_pair(pairs, recent)[1]["id"] for _ in range(100)]
        self.assertEqual(len(set(drawn)), 100)
        after = [logic.pick_pair(pairs, recent)[1]["id"] for _ in range(300)]
        self.assertTrue(all(a != b for a, b in zip([drawn[-1]] + after, after)))

    def test_guess_matching(self):
        yes = [("sarmale", "Sarmale"), ("smantana", "Smântână"), ("LEUL", "Leu"), ("pizza ", "Pizza"),
               ("wifi", "Wi-Fi"), ("bascet", "Baschet"), ("muntele", "Munte")]
        no = [("", "Leu"), ("!!", "Leu"), ("lup", "Leu"), ("leu", "Lebădă"), ("cal", "Cai")]
        for guess, word in yes:
            self.assertTrue(logic.is_correct_guess(guess, word), guess)
        for guess, word in no:
            self.assertFalse(logic.is_correct_guess(guess, word), guess)
        self.assertFalse(logic.is_correct_guess("Petală", "Petale", "Petală"))

    def test_statistics(self):
        table = Table(3, rounds=1, final_guess=False, categories=["food"])
        table.to_vote()
        table.vote_for(table.secret["impostors"][0])
        table.act("continue")
        page = table.http.get("/stats").text
        self.assertIn("Mâncare și băuturi", page)
        table.http.post("/api/stats/reset", json={})
        self.assertIn("Încă nicio rundă", table.http.get("/stats").text)


class Words(unittest.TestCase):
    def test_database(self):
        categories = words.load_words("ro")
        self.assertEqual(len(categories), 10)
        ids, pairs = [], []
        for category in categories:
            self.assertEqual(len(category["pairs"]), 100, category["id"])
            inside = []
            for pair in category["pairs"]:
                ids.append(pair["id"])
                both = [logic.normalize(pair["regular"]), logic.normalize(pair["impostor"])]
                self.assertNotEqual(*both)
                pairs.append(frozenset(both))
                inside += both
                self.assertFalse(set("şţŞŢ") & set(pair["regular"] + pair["impostor"]))
            self.assertEqual(len(inside), len(set(inside)), category["id"])
        self.assertEqual(len(ids), len(set(ids)))
        self.assertEqual(len(pairs), len(set(pairs)))

    def test_own_word_never_wins_the_final_guess(self):
        for category in words.load_words("ro"):
            for pair in category["pairs"]:
                a, b = pair["regular"], pair["impostor"]
                self.assertFalse(logic.is_correct_guess(b, a, b))
                self.assertFalse(logic.is_correct_guess(a, b, a))


if __name__ == "__main__":
    unittest.main()
