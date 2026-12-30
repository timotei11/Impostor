# IMPOSTOR

Joc de petrecere pentru 3–15 jucători, pe un singur telefon sau fiecare pe telefonul lui. Flask + JavaScript simplu, fără alte dependențe.

## Pornire locală

```bash
python -m venv .venv
source .venv/bin/activate        # Windows: .venv\Scripts\activate
pip install -r requirements.txt
python app.py
```

Pe calculator: <http://localhost:5000>. Pe telefon, în aceeași rețea Wi-Fi: `http://IP-UL-CALCULATORULUI:5000`. Scrie adresa cu `http://`; dacă browserul trece pe https, conexiunea eșuează.

Teste: `python -m unittest discover tests`

## Publicare pe PythonAnywhere

Contul gratuit permite o singură aplicație web. Dacă ai deja una acolo, folosește alt cont, ca să nu o înlocuiești.

1. **Încarcă proiectul.** În *Files*, urcă `impostor-game.zip`, apoi într-o consolă Bash:
   ```bash
   unzip impostor-game.zip
   python3 --version      # reține versiunea, de exemplu 3.13
   python3 -m venv ~/impostor-venv
   ~/impostor-venv/bin/pip install -r ~/impostor-game/requirements.txt
   ```
2. **Creează aplicația.** *Web* → *Add a new web app* → *Manual configuration* → aceeași versiune de Python ca mai sus. Nu alege varianta „Flask”, fiindcă îți creează un proiect gol.
3. **Completează în pagina Web** (înlocuiește `UTILIZATOR`):

   | Câmp | Valoare |
   |---|---|
   | Source code | `/home/UTILIZATOR/impostor-game` |
   | Virtualenv | `/home/UTILIZATOR/impostor-venv` |
   | Static files, URL | `/static/` |
   | Static files, Directory | `/home/UTILIZATOR/impostor-game/static` |
   | Force HTTPS | Enabled |

4. **Fișierul WSGI.** Deschide-l din pagina *Web*, șterge tot și pune:
   ```python
   import os
   import sys

   os.environ["IMPOSTOR_HTTPS"] = "1"   # cookie doar prin HTTPS
   sys.path.insert(0, "/home/UTILIZATOR/impostor-game")

   from app import app as application
   ```
5. Apasă **Reload**. Dacă apare o eroare, cauza este în *Error log*, tot în pagina *Web*.

La actualizări: înlocuiește fișierele, păstrează folderul `instance/` (statistici și cheia secretă), apoi *Reload*.

## Cele două feluri de joc

| | Pe un singur telefon | Fiecare pe telefonul lui |
|---|---|---|
| Pornire | scrii numele tuturor | gazda creează o cameră cu nume și parolă |
| Cuvântul | telefonul trece din mână în mână | fiecare îl vede pe ecranul lui |
| Indicii | le spuneți între voi, fără ecran | cel la rând apasă „Mai departe” |
| Tururi și timp pe indiciu | nu se aplică | 1–3 tururi sau liber, 5–30 s |
| Vot | pe rând | toți deodată |

## Reguli

| Mod | Impostori | Ce văd impostorii |
|---|---|---|
| Classic | 1 | un cuvânt apropiat |
| Custom | 1–3 | același cuvânt apropiat |
| Mystery | 1–3 | niciun cuvânt |

- „Impostorul știe cine este”: pornit, cardul lui e roșu și scrie „Tu ești impostorul”. Oprit, vede doar cuvântul. În Mystery știe mereu.
- 2 impostori cer cel puțin 5 jucători, iar 3 cer cel puțin 7, ca impostorii să rămână în minoritate.
- Egalitate: se votează din nou, doar între cei la egalitate. A doua egalitate: câștigă impostorul.
- Cu mai mulți impostori trebuie prinși toți, pe rând. Un nevinovat votat înseamnă că ei câștigă.
- Ultima șansă: nu contează diacriticele, articolul hotărât sau o literă greșită (de la 5 litere în sus).
- Punctaj: 1 punct fiecărui jucător din grup sau 2 puncte fiecărui impostor.
- Oricare cuvânt din pereche poate ajunge la grup, deci fiecare pereche se joacă în două feluri.

## Camerele

- Camerele deschise apar pe site cu numele gazdei, iar ceilalți aleg camera și scriu parola. Cei din cameră pot revedea parola cu butonul de ochi, de aceea se păstrează necriptată pe server: nu folosi una personală. Cine intră din linkul trimis din cameră scrie doar numele, fără parolă. După 10 parole greșite într-un minut intrarea se blochează temporar.
- Se intră doar înainte de start. După o partidă, gazda poate apăsa „Înapoi în cameră” ca să mai intre cineva.
- Gazda conduce: pornește votul, dezvăluie voturile, trece peste cine nu răspunde. Dacă dispare un minut, rolul trece la alt jucător, apoi revine la ea.
- Dacă cineva iese, jocul continuă fără el.
- Telefoanele întreabă serverul la 1,5 secunde. Nu e nevoie de WebSocket sau de alte servicii.
- O cameră nefolosită 12 ore se șterge.
- Partidele în curs stau în folderul temporar al serverului, ca să meargă repede. Dacă serverul se mută sau îl golește, se pierd doar ele; statisticile și setările rămân în `instance/`.

## Cum sunt protejate cuvintele

- Starea partidei stă pe server, în SQLite. În cookie este doar un identificator: cookie-ul Flask este semnat, nu criptat, deci cuvintele din el s-ar putea citi.
- Cuvântul vine de la server la prima apăsare a fiecărui jucător și dispare de pe ecran când ridici degetul, blochezi telefonul sau schimbi aplicația.
- Nu există parametru cu care să ceri cuvântul altcuiva. În camere, serverul recunoaște telefonul.
- Dacă impostorul nu trebuie să știe că este impostor, răspunsul are aceeași formă pentru toți.
- Fiecare acțiune poartă pasul la care a fost făcută, deci un dublu tap nu poate sări peste un jucător.

Limită: pe un telefon comun, cine îl are în mână poate apăsa în locul altcuiva.

## Sunet și vibrații

Muzica, efectele și vibrațiile se opresc și se reglează separat din *Setări*. Se salvează pe fiecare telefon.

- Sunetul pornește la prima atingere, regulă impusă de browsere. Într-o cameră, muzica se aude doar pe telefonul gazdei.
- Pe iPhone, cu iOS 17 sau mai nou, sunetul se aude și cu telefonul pe silențios.
- Safari nu are vibrații pentru site-uri. Jocul încearcă un impuls scurt, care merge doar pe unele versiuni de iOS.

## Câți jucători duce

```bash
python tools/load_test.py                                                    # local, 50 de jucători
python tools/load_test.py https://UTILIZATOR.pythonanywhere.com --players 100
```

Simulează jucători care joacă partide întregi, câte 10 într-o cameră. Camerele de test apar în lista de pe site cât rulează testul, apoi dispar. Rulează-l când nu joacă nimeni.

## Structură

| Fișier | Rol |
|---|---|
| `app.py` | creează aplicația, antete de securitate |
| `routes.py` | pagini și API |
| `game_logic.py` | regulile jocului, fără Flask |
| `rooms.py` | camerele: intrare, gazdă, ieșire |
| `words.py` | cuvinte și traduceri |
| `database.py` | două baze SQLite: una rapidă pentru partidele în curs, una durabilă pentru statistici și setări |
| `config.py` | configurare |
| `static/js/game.js` | ecranele și schimbarea lor fără reîncărcare |
| `static/js/sound.js` | muzică, efecte, vibrații |
| `tools/load_test.py` | testul cu mulți jucători |
| `data/words_ro.json` | 10 categorii × 100 de perechi |

## Cuvinte noi

Adaugă în `data/words_ro.json` o pereche cu un `id` unic, apoi dă *Reload*:

```json
{"id": "food-101", "regular": "Ciocolată", "impostor": "Caramel"}
```

O categorie nouă are `id`, `name`, `icon` (un nume din `static/images/icons.svg`) și `pairs`. Testul bazei de date verifică și numărul de 10 × 100; schimbă-l acolo dacă adaugi.

## Engleza, mai târziu

1. `data/words_en.json`, cu aceeași structură.
2. `data/ui_en.json`, cu textele interfeței: `{"Joacă": "Play", "Începe jocul": "Start game"}`. Ce lipsește rămâne în română.
3. `IMPOSTOR_LANGUAGE=en` în mediu (sau în fișierul WSGI).

Limba se alege acum pentru tot site-ul. Un buton de schimbare a limbii în joc se adaugă odată cu fișierele în engleză.

## Licențe

Fonturile Sofia Sans (OFL) și pictogramele Lucide (ISC) sunt incluse, cu licențele lor.
