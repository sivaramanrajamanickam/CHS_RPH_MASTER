"""Offline tests for ai_cascade (no network, no keys). Run:  python -m pytest -q   or   python test_ai_cascade.py"""
import json
import os

import ai_cascade as ac

GEMINI_LIST = {"models": [
    {"name": "models/gemini-3.5-flash", "supportedGenerationMethods": ["generateContent"]},
    {"name": "models/gemini-3.5-flash-lite", "supportedGenerationMethods": ["generateContent"]},
    {"name": "models/gemini-3.8-flash", "supportedGenerationMethods": ["generateContent"]},
    {"name": "models/gemini-4.0-flash-preview", "supportedGenerationMethods": ["generateContent"]},
    {"name": "models/gemini-3.5-flash-image", "supportedGenerationMethods": ["generateContent"]},
    {"name": "models/gemini-3.5-flash-preview-tts", "supportedGenerationMethods": ["generateContent"]},
    {"name": "models/gemini-3.5-flash-live", "supportedGenerationMethods": ["bidiGenerateContent"]},
    {"name": "models/gemini-3.5-pro", "supportedGenerationMethods": ["generateContent"]},
    {"name": "models/text-embedding-9", "supportedGenerationMethods": ["embedContent"]},
]}
OR_LIST = {"data": [
    {"id": "vendor/free-big:free", "context_length": 200000, "pricing": {"prompt": "0", "completion": "0"}, "architecture": {"modality": "text->text"}},
    {"id": "vendor/free-small:free", "context_length": 8000, "pricing": {"prompt": "0", "completion": "0"}, "architecture": {"modality": "text->text"}},
    {"id": "vendor/paid", "context_length": 999999, "pricing": {"prompt": "0.001", "completion": "0.002"}, "architecture": {"modality": "text->text"}},
    {"id": "vendor/fake:free", "context_length": 999999, "pricing": {"prompt": "0.0001", "completion": "0"}, "architecture": {"modality": "text->text"}},
    {"id": "vendor/img:free", "context_length": 5, "pricing": {"prompt": "0", "completion": "0"}, "architecture": {"modality": "text->image"}},
]}


def ok_gemini(text="2"):
    return 200, {}, json.dumps({"candidates": [{"content": {"parts": [{"text": text}]}}]})


def ok_chat(text="1"):
    return 200, {}, json.dumps({"choices": [{"message": {"content": text}}]})


class Fake:
    """Scriptable replacement for ai_cascade._http."""
    def __init__(self, behaviour):
        self.behaviour = behaviour   # model-substring -> (status, headers, body) or callable
        self.calls = []

    def __call__(self, url, payload=None, headers=None, timeout=30, method=None):
        self.calls.append(url)
        if url.endswith("/models?pageSize=200"):
            return 200, {}, json.dumps(GEMINI_LIST)
        if url == f"{ac.OPENROUTER_BASE}/models":
            return 200, {}, json.dumps(OR_LIST)
        for needle, result in self.behaviour.items():
            if needle in url or (payload and needle in json.dumps(payload)[:200]):
                return result() if callable(result) else result
        return 500, {}, "no rule"


def setup(env, behaviour):
    ac.reset()
    for key in ("GEMINI_API_KEY", "OPENROUTER_API_KEY", "AI_API_KEY", "AI_MODEL", "AI_BASE_URL"):
        os.environ.pop(key, None)
    os.environ.update(env)
    fake = Fake(behaviour)
    ac._http = fake
    return fake


def names():
    return [f"{c['provider']}/{c['model']}" for c in ac.build_candidates()]


def test_gemini_discovery_filters_and_ranks():
    setup({"GEMINI_API_KEY": "k"}, {})
    got = names()
    assert "gemini/gemini-3.5-flash-image" not in got and "gemini/gemini-3.5-flash-preview-tts" not in got
    assert "gemini/gemini-3.5-pro" not in got and "gemini/text-embedding-9" not in got
    assert got[0] == "gemini/gemini-3.8-flash" or got[0] == "gemini/gemini-3.5-flash-lite"
    # stable models come before preview ones
    assert got.index("gemini/gemini-4.0-flash-preview") > got.index("gemini/gemini-3.5-flash")


def test_lite_preference():
    assert ac.rank_gemini(["gemini-3.5-flash", "gemini-3.5-flash-lite"], "lite")[0] == "gemini-3.5-flash-lite"
    assert ac.rank_gemini(["gemini-3.5-flash", "gemini-3.5-flash-lite"], "quality")[0] == "gemini-3.5-flash"


def test_openrouter_only_truly_free():
    setup({"OPENROUTER_API_KEY": "k"}, {})
    got = names()
    assert "openrouter/vendor/paid" not in got
    assert "openrouter/vendor/fake:free" not in got          # ':free' name but non-zero price
    assert "openrouter/vendor/img:free" not in got           # not a text model
    assert got[0] == "openrouter/vendor/free-big:free"       # biggest context first
    assert got[-1] == "openrouter/openrouter/free"


def test_retired_model_is_skipped_forever():
    fake = setup({"GEMINI_API_KEY": "k"}, {
        "gemini-3.8-flash:": (404, {}, "no longer available"),
        "gemini-3.5-flash-lite:": (404, {}, "no longer available"),
        "gemini-3.5-flash:": ok_gemini("3"),
    })
    text, model = ac.ask("p")
    assert text == "3" and model == "gemini:gemini-3.5-flash"
    before = len(fake.calls)
    ac.ask("p")                                              # dead models are not retried
    after = fake.calls[before:]
    assert all("3.8-flash" not in u and "flash-lite" not in u for u in after)


def test_overloaded_and_quota_move_on_then_cool_down():
    fake = setup({"GEMINI_API_KEY": "k"}, {
        "gemini-3.8-flash:": (503, {}, "high demand"),
        "gemini-3.5-flash-lite:": (429, {"Retry-After": "30"}, "quota"),
        "gemini-3.5-flash:": ok_gemini("1"),
    })
    _t, model = ac.ask("p")
    assert model == "gemini:gemini-3.5-flash"
    assert ac._state["cool"]["gemini:gemini-3.8-flash"] > ac._now()
    n = len(fake.calls)
    ac.ask("p")
    assert len(fake.calls) == n + 1                          # straight to the model that works


def test_provider_failover_gemini_to_openrouter():
    fake = setup({"GEMINI_API_KEY": "k", "OPENROUTER_API_KEY": "o"}, {
        "generativelanguage": (503, {}, "down"),
        "openrouter.ai/api/v1/chat/completions": ok_chat("2"),
    })
    text, model = ac.ask("p")
    assert text == "2" and model.startswith("openrouter:")
    assert len([u for u in fake.calls if "generateContent" in u]) == 2   # two strikes, then the next provider


def test_bad_key_disables_whole_provider():
    fake = setup({"GEMINI_API_KEY": "k", "OPENROUTER_API_KEY": "o"}, {
        "generativelanguage": (403, {}, "bad key"),
        "openrouter.ai/api/v1/chat/completions": ok_chat("1"),
    })
    ac.ask("p")
    gem_calls = [u for u in fake.calls if "generateContent" in u]
    assert len(gem_calls) == 1                               # one 403 is enough to skip all Gemini models


def test_everything_down_trips_breaker_without_hanging():
    fake = setup({"GEMINI_API_KEY": "k"}, {"generativelanguage": (503, {}, "down")})
    try:
        ac.ask("p")
        assert False, "should have failed"
    except ac.AllModelsFailed:
        pass
    n = len(fake.calls)
    try:
        ac.ask("p")
        assert False
    except ac.AllModelsFailed as error:
        assert "paused" in str(error)
    assert len(fake.calls) == n                              # no more network calls while the breaker is open


def test_empty_reply_and_network_error_are_handled():
    setup({"GEMINI_API_KEY": "k"}, {
        "gemini-3.8-flash:": (200, {}, json.dumps({"candidates": [{"content": {"parts": []}}]})),
        "gemini-3.5-flash-lite:": (0, {}, "URLError: timed out"),
        "gemini-3.5-flash:": ok_gemini("1"),
    })
    _t, model = ac.ask("p")
    assert model == "gemini:gemini-3.5-flash"


def test_legacy_single_model_is_tried_first():
    setup({"AI_API_KEY": "a", "AI_MODEL": "my-model", "AI_BASE_URL": "https://x.example/v1", "GEMINI_API_KEY": "k"}, {
        "x.example/v1/chat/completions": ok_chat("1"),
    })
    assert names()[0] == "custom/my-model"
    _t, model = ac.ask("p")
    assert model == "custom:my-model"


def test_disabled_without_keys():
    setup({}, {})
    assert not ac.enabled()


if __name__ == "__main__":
    tests = [v for k, v in sorted(globals().items()) if k.startswith("test_")]
    for t in tests:
        t()
        print("PASS", t.__name__)
    print(f"{len(tests)} tests passed")
