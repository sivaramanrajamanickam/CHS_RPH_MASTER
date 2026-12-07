"""Free-only AI model cascade for the eRPH bot.

Goal: never depend on ONE hand-typed model name. At run time the cascade
  1. builds a candidate list from FREE sources only,
  2. tries the best candidate, and on 404 / 429 / 5xx / timeout / empty reply moves to the next,
  3. remembers which models are dead or cooling down so later calls skip them instantly,
  4. gives up quickly (circuit breaker) when everything is down, so the bot never burns an hour waiting.

Free sources (all optional; set whichever keys you have):
  GEMINI_API_KEY      Google AI Studio key (free tier). Models are discovered live from the models.list endpoint.
  OPENROUTER_API_KEY  OpenRouter key (free signup). ONLY models whose id ends in ':free' AND whose
                      listed prompt/completion price is exactly 0 are ever used.
  AI_API_KEY + AI_MODEL + AI_BASE_URL   the old single OpenAI-compatible setting still works and is tried FIRST,
                      so existing setups keep behaving the same.
Cost safety: paid models are never added. Free-tier requests that exceed quota fail (HTTP 429); they are not billed.

Standard library only (no new dependency).
"""
import json
import os
import re
import time
import urllib.error
import urllib.request

GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta"
OPENROUTER_BASE = "https://openrouter.ai/api/v1"

# Names that are never useful for plain text answers.
_GEMINI_SKIP = re.compile(r"image|tts|audio|live|embed|imagen|veo|robotics|computer|native|exp|aqa|learnlm|gemma", re.I)

_state = {
    "dead": {},         # model key -> reason (404 / 401 / 403: do not try again this run)
    "cool": {},         # model key -> monotonic time when it may be tried again
    "last_good": None,  # candidate dict that worked last
    "breaker_until": 0.0,
    "cache": None,      # (built_at, candidates)
    "stats": {},        # model key -> number of successes
}

# ----------------------------------------------------------------------------- http (replaceable in tests)


def _http(url, payload=None, headers=None, timeout=30, method=None):
    """Return (status, headers_dict, body_text). Never raises for HTTP errors or network errors:
    network problems come back as status 0 so the cascade can treat them like any other failure."""
    data = json.dumps(payload).encode() if payload is not None else None
    request = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, dict(response.headers), response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as error:
        try:
            body = error.read().decode("utf-8", "replace")
        except Exception:
            body = ""
        return error.code, dict(error.headers or {}), body
    except Exception as error:  # DNS, TLS, timeout, reset ...
        return 0, {}, f"{type(error).__name__}: {error}"


def _now():
    return time.monotonic()


# ----------------------------------------------------------------------------- candidate discovery


def _version_of(name):
    match = re.search(r"gemini-(\d+(?:\.\d+)?)", name)
    return float(match.group(1)) if match else 0.0


def rank_gemini(names, prefer="lite"):
    """Order Gemini model ids. Stable before preview, newer before older.
    prefer='lite' puts '-lite' first (best free quota, enough for picking dropdown options);
    prefer='quality' puts full flash first."""
    def key(name):
        lite = "lite" in name
        return (
            1 if "preview" in name else 0,
            -_version_of(name),
            (0 if lite else 1) if prefer == "lite" else (1 if lite else 0),
            name,
        )
    return sorted(names, key=key)


def discover_gemini(api_key, prefer="lite"):
    status, _h, body = _http(
        f"{GEMINI_BASE}/models?pageSize=200", headers={"x-goog-api-key": api_key}, timeout=20
    )
    if status != 200:
        return []
    try:
        models = json.loads(body).get("models", [])
    except ValueError:
        return []
    names = []
    for item in models:
        name = str(item.get("name", "")).replace("models/", "")
        methods = item.get("supportedGenerationMethods") or []
        if "generateContent" in methods and "flash" in name and not _GEMINI_SKIP.search(name):
            names.append(name)
    return rank_gemini(names, prefer)


def discover_openrouter_free(limit=6):
    """Only truly free models: id ends with ':free' and both prices are exactly zero."""
    status, _h, body = _http(f"{OPENROUTER_BASE}/models", timeout=20)
    if status != 200:
        return []
    try:
        models = json.loads(body).get("data", [])
    except ValueError:
        return []
    free = []
    for item in models:
        model_id = str(item.get("id", ""))
        pricing = item.get("pricing") or {}
        try:
            zero = float(pricing.get("prompt", "1")) == 0.0 and float(pricing.get("completion", "1")) == 0.0
        except (TypeError, ValueError):
            zero = False
        modality = str((item.get("architecture") or {}).get("modality", "text->text"))
        if model_id.endswith(":free") and zero and modality.endswith("->text"):
            free.append((int(item.get("context_length") or 0), model_id))
    free.sort(reverse=True)  # biggest context first: usually the most capable free option
    return [model_id for _ctx, model_id in free[:limit]]


def _key(cand):
    return f"{cand['provider']}:{cand['model']}"


def build_candidates(prefer="lite", force=False):
    """Candidate list, best first. Cached for 6 hours inside a run."""
    cached = _state["cache"]
    if cached and not force and _now() - cached[0] < 6 * 3600:
        return cached[1]
    out, seen = [], set()

    def add(provider, model, base, api_key):
        cand = {"provider": provider, "model": model, "base": base, "key": api_key}
        if model and _key(cand) not in seen:
            seen.add(_key(cand))
            out.append(cand)

    # 1) the single manually configured model (old behaviour) goes first, if it is still alive
    legacy_key = os.getenv("AI_API_KEY", "").strip()
    legacy_model = os.getenv("AI_MODEL", "").strip()
    legacy_base = os.getenv("AI_BASE_URL", "").strip().rstrip("/")
    if legacy_key and legacy_model and legacy_base:
        add("custom", legacy_model, legacy_base, legacy_key)
    # 2) every Gemini flash model the key can actually use right now
    gemini_key = os.getenv("GEMINI_API_KEY", "").strip()
    if gemini_key:
        for name in discover_gemini(gemini_key, prefer):
            add("gemini", name, GEMINI_BASE, gemini_key)
    # 3) free OpenRouter models, last resort (tight daily cap, so they come after Gemini)
    or_key = os.getenv("OPENROUTER_API_KEY", "").strip()
    if or_key:
        for model_id in discover_openrouter_free():
            add("openrouter", model_id, OPENROUTER_BASE, or_key)
        add("openrouter", "openrouter/free", OPENROUTER_BASE, or_key)  # their free router, final safety net
    _state["cache"] = (_now(), out)
    return out


def enabled():
    return bool(
        os.getenv("GEMINI_API_KEY", "").strip()
        or os.getenv("OPENROUTER_API_KEY", "").strip()
        or (os.getenv("AI_API_KEY", "").strip() and os.getenv("AI_MODEL", "").strip() and os.getenv("AI_BASE_URL", "").strip())
    )


# ----------------------------------------------------------------------------- one call to one model


def _build_request(cand, prompt, system, json_mode, max_tokens, temperature):
    if cand["provider"] == "gemini":
        body = {
            "contents": [{"role": "user", "parts": [{"text": prompt}]}],
            "generationConfig": {"temperature": temperature, "maxOutputTokens": max_tokens},
        }
        if system:
            body["systemInstruction"] = {"parts": [{"text": system}]}
        if json_mode:
            body["generationConfig"]["responseMimeType"] = "application/json"
        return (
            f"{cand['base']}/models/{cand['model']}:generateContent",
            body,
            {"Content-Type": "application/json", "x-goog-api-key": cand["key"]},
        )
    messages = ([{"role": "system", "content": system}] if system else []) + [{"role": "user", "content": prompt}]
    body = {"model": cand["model"], "messages": messages, "temperature": temperature, "max_tokens": max_tokens}
    headers = {
        "Content-Type": "application/json",
        "Authorization": f"Bearer {cand['key']}",
        "User-Agent": "erph-bot/2.0",
    }
    return f"{cand['base']}/chat/completions", body, headers


def _extract_text(cand, body_text):
    try:
        data = json.loads(body_text)
    except ValueError:
        return ""
    if cand["provider"] == "gemini":
        parts = ((data.get("candidates") or [{}])[0].get("content") or {}).get("parts") or []
        return "".join(part.get("text", "") for part in parts).strip()
    message = ((data.get("choices") or [{}])[0].get("message") or {})
    return str(message.get("content") or "").strip()


def _retry_after(headers, default):
    for name, value in (headers or {}).items():
        if name.lower() == "retry-after" and str(value).strip().isdigit():
            return min(int(value), 300)
    return default


class AllModelsFailed(RuntimeError):
    pass


def ask(prompt, system="", json_mode=False, max_tokens=512, temperature=0.0,
        prefer="lite", deadline_s=75, max_attempts=6, log=print):
    """Try candidates in order until one answers. Returns (text, "provider/model").
    Raises AllModelsFailed after at most `max_attempts` calls or `deadline_s` seconds."""
    if _now() < _state["breaker_until"]:
        raise AllModelsFailed("AI paused for this run: every model failed a moment ago")
    candidates = build_candidates(prefer)
    if not candidates:
        raise AllModelsFailed("no AI candidates (set GEMINI_API_KEY and/or OPENROUTER_API_KEY)")
    start = _now()
    attempts = 0
    errors = []
    # try the last model that worked first (stays consistent), then the ranked list
    ordered = list(candidates)
    last = _state["last_good"]
    if last is not None and last in ordered:
        ordered.remove(last)
        ordered.insert(0, last)
    strikes = {}   # provider -> failures in THIS call; two strikes = the provider is struggling, try another one
    for cand in ordered:
        k = _key(cand)
        if k in _state["dead"] or _state["cool"].get(k, 0) > _now():
            continue
        if strikes.get(cand["provider"], 0) >= 2 and any(
            other["provider"] != cand["provider"]
            and _key(other) not in _state["dead"] and _state["cool"].get(_key(other), 0) <= _now()
            and strikes.get(other["provider"], 0) < 2
            for other in ordered
        ):
            continue   # this provider is struggling and another one is still available: go there first
        if attempts >= max_attempts or _now() - start > deadline_s:
            break
        attempts += 1
        url, body, headers = _build_request(cand, prompt, system, json_mode, max_tokens, temperature)
        status, resp_headers, text = _http(url, body, headers, timeout=min(30, max(5, deadline_s - (_now() - start))))
        if status == 200:
            answer = _extract_text(cand, text)
            if answer:
                _state["last_good"] = cand
                _state["stats"][k] = _state["stats"].get(k, 0) + 1
                return answer, k
            _state["cool"][k] = _now() + 120
            errors.append(f"{k}: empty reply")
            continue
        snippet = re.sub(r"\s+", " ", text)[:120]
        if status in (404, 410):          # model retired / not available to this key
            _state["dead"][k] = f"HTTP {status}"
        elif status in (401, 403):        # bad or blocked key: skip every model of that provider
            for other in candidates:
                if other["provider"] == cand["provider"]:
                    _state["dead"][_key(other)] = f"HTTP {status}"
        elif status == 429:               # quota: this model rests, others may still have quota
            _state["cool"][k] = _now() + _retry_after(resp_headers, 65)
        elif status == 400:               # this model dislikes the request shape: skip it for the run
            _state["dead"][k] = "HTTP 400"
        else:                             # 5xx, timeouts, network (status 0)
            _state["cool"][k] = _now() + _retry_after(resp_headers, 90)
        errors.append(f"{k}: HTTP {status} {snippet}")
        if status != 404:   # a retired model says nothing about the rest of its provider
            strikes[cand["provider"]] = strikes.get(cand["provider"], 0) + 1
        log(f"AI model {k} failed (HTTP {status}); trying the next one")
    _state["breaker_until"] = _now() + 120   # nothing worked: stop asking for 2 minutes
    raise AllModelsFailed("; ".join(errors[-4:]) or "no usable model right now")


def reset():
    """Used by tests."""
    _state.update({"dead": {}, "cool": {}, "last_good": None, "breaker_until": 0.0, "cache": None, "stats": {}})


def summary():
    dead = len(_state["dead"])
    cooling = sum(1 for t in _state["cool"].values() if t > _now())
    used = ", ".join(f"{m} x{n}" for m, n in _state["stats"].items()) or "none"
    return f"AI models used: {used}; dead: {dead}; cooling: {cooling}"
