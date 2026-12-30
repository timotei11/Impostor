"""Punctul de intrare. Local: `python app.py`. PythonAnywhere: `from app import app`."""
import hashlib
import time
from functools import partial

from flask import Flask, g, jsonify, render_template, request, url_for

import database
import words
from config import Config
from routes import bp


def create_app(overrides=None):
    app = Flask(__name__)
    app.config.from_object(Config)
    app.config.update(overrides or {})
    database.init_db(app.config["LIVE_DATABASE"], app.config["DATABASE"])
    app.register_blueprint(bp)

    # Amprenta fișierelor statice intră în URL, ca telefoanele să ia mereu versiunea nouă.
    digest = hashlib.sha256()
    for name in ("css/style.css", "js/game.js", "js/sound.js", "images/icons.svg"):
        with app.open_resource(f"static/{name}") as handle:
            digest.update(handle.read())
    version = digest.hexdigest()[:10]

    @app.context_processor
    def template_helpers():
        language = app.config["LANGUAGE"]
        return {
            "t": partial(words.translate, language),
            "language": language,
            "translations": words.load_ui(language),
            "asset": lambda name: url_for("static", filename=name, v=version),
        }

    @app.before_request
    def start_clock():
        g.started = time.perf_counter()

    @app.after_request
    def headers(response):
        # Cât a lucrat serverul, separat de drumul prin internet (vezi tools/load_test.py).
        response.headers["Server-Timing"] = f"app;dur={(time.perf_counter() - g.started) * 1000:.1f}"
        if request.endpoint != "static":
            # Nimic din joc nu rămâne în cache sau în istoricul browserului.
            response.headers["Cache-Control"] = "no-store"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
            "frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
        )
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "same-origin"
        return response

    @app.errorhandler(404)
    def not_found(_error):
        if "/api/" in request.path:
            return jsonify(error=words.translate(app.config["LANGUAGE"], "Pagina nu există.")), 404
        return render_template("404.html"), 404

    return app


app = create_app()

if __name__ == "__main__":
    # 0.0.0.0: poți deschide jocul de pe telefon, din aceeași rețea Wi-Fi.
    app.run(host="0.0.0.0", port=5000)
