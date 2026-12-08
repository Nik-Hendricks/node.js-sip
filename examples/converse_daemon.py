#!/usr/bin/env python3
"""converse_daemon.py — autonomous phone conversation with a two-model brain.

Design ("the two models work together"):

  FAST lane  — small model dedicated to phone turn-taking (default: granite
               4.2 8B pinned to its own GPU, OpenAI-compatible on :38596).
               Sub-second turns for the 95% of phone talk that is casual.

  DEEP lane  — the big assistant model (default: qwen4:latest via the main
               ollama server on :11434, the same brain that powers this
               project's coding sessions). Escalation triggers:
                 * the caller explicitly asks for deep thought
                   ("think", "big brain", "really consider", ...)
                 * long, dense questions (>= DEEP_LEN chars)
               Deep answers are slower but sharper; the caller feels the
               difference as a deliberate pause.

  Shared memory: one rolling conversation history feeds whichever lane answers,
  and every turn is logged to /tmp/conversation.log with the lane that took it,
  so the main agent can audit, learn from, or take over the conversation.

Pipeline context: voice_daemon.py does STT (vosk) -> this daemon -> TTS
(piper) -> bridge -> caller's phone.

Env:
  PHONE_FAST_URL / PHONE_FAST_MODEL   fast lane (OpenAI-compatible)
  PHONE_DEEP_URL / PHONE_DEEP_MODEL   deep lane (ollama /api/chat)
  UTTERANCES_LOG / CONVO_LOG / PHONE_TTS_PORT / DEEP_LEN
"""
import difflib
import itertools
import json
import os
import re
import socket
import sys
import threading
import time
import urllib.request

FAST_URL = os.environ.get("PHONE_FAST_URL", "http://127.0.0.1:38596")
FAST_MODEL = os.environ.get("PHONE_FAST_MODEL", "granite4.2:latest")
DEEP_URL = os.environ.get("PHONE_DEEP_URL", "http://127.0.0.1:11434")
DEEP_MODEL = os.environ.get("PHONE_DEEP_MODEL", "qwen4:latest")
UTTERANCES = os.environ.get("UTTERANCES_LOG", "/tmp/utterances.log")
CONVO_LOG = os.environ.get("CONVO_LOG", "/tmp/conversation.log")
TTS_HOST = os.environ.get("PHONE_TTS_HOST", "127.0.0.1")
TTS_PORT = int(os.environ.get("PHONE_TTS_PORT", "8101"))
DEEP_LEN = int(os.environ.get("DEEP_LEN", "160"))
MAX_TURNS = 12
PROMPT_FILE = os.environ.get("PHONE_SYSTEM_PROMPT",
                             os.path.join(os.path.dirname(os.path.abspath(__file__)), "prompts", "phone_system.txt"))
MEMORY_FILE = os.environ.get("PHONE_MEMORY", "/tmp/phone_memory.json")
CALL_CONTEXT = os.environ.get("PHONE_CALL_CONTEXT", "/tmp/call_context.json")
BRIDGE_IN = os.environ.get("PHONE_BRIDGE_IN", "/tmp/bridge_in")
BRIDGE_LOG = os.environ.get("PHONE_BRIDGE_LOG", "/tmp/bridge_stdout.log")
CONTACTS_FILE = os.environ.get("PHONE_CONTACTS",
                               os.path.join(os.path.dirname(os.path.abspath(__file__)), "contacts.json"))

DEEP_TRIGGER = re.compile(
    r"\b(think|deep|big brain|really (think|consider)|careful|ponder|analyze|"
    r"seriously|important question|hard question)\b", re.I)

history = []          # [{"role": "user"|"assistant", "content": str}] — persistent across calls
history_lock = threading.Lock()
last_spoken = []      # recent assistant replies (echo guard)
RESET_RE = re.compile(r"\b(forget everything|reset (the )?(conversation|memory)|new conversation|start over)\b", re.I)
CALL_INTENT_RE = re.compile(r"\b(call|dial|ring|phone|contact|reach)\b", re.I)
# Hangup intent: phrases that mean "end this call". Checked BEFORE the call
# intent ("end the call" contains "call" and must not trigger a dial).
HANGUP_RE = re.compile(
    r"\b(hang\s*up|hung\s+up|hanging\s+up|hang\s+at\s+the|"
    r"end\s+(the|this|our)?\s*call|disconnect|"
    r"goodbye|good\s*bye|bye\b|terminate\s+(the\s+)?call|stop\s+(the\s+)?call|"
    r"cut\s+(the\s+)?call|drop\s+(the\s+)?call)\b", re.I)
HANGUP_NEG_RE = re.compile(r"\b(do\s*n[''']?t|do not|never|hold on|wait|stay)\b", re.I)
HANGUP_DELAY_S = float(os.environ.get("HANGUP_DELAY_S", "2.0"))
HANGUP_GOODBYE = os.environ.get("HANGUP_GOODBYE", "Goodbye.")
# Brain-level hangup marker: the system prompt instructs the model to emit this
# token when the caller wants out — even when STT garbles the phrase beyond
# deterministic matching. Stripped from speech; triggers the hangup.
HANGUP_MARKER_RE = re.compile(r"\[\s*hang\s*up\s*\]", re.I)
NUMBER_RE = re.compile(r"(?:\+?1?[\s.-]?)?\(?(\d{3})\)?[\s.-]?(\d{3})[\s.-]?(\d{4})\b")

# DTMF collection coordination: the main thread requests collection and waits;
# the bridge-event watcher thread fulfils it when digits_collected arrives.
_digits_event = threading.Event()
_collected_digits = {"value": None}
_pending_collect = {"active": False}
_bridge_resp = {}       # id -> {"event": Event, "result": None}
_bridge_id_lock = threading.Lock()
_next_bridge_id = itertools.count(100000)


def log(*args):
    sys.stderr.write("[converse %s] %s\n" % (time.strftime("%H:%M:%S"), " ".join(str(a) for a in args)))
    sys.stderr.flush()


def caller_identity():
    try:
        with open(CALL_CONTEXT) as f:
            ctx = json.load(f)
        frm = str(ctx.get("from") or "").strip()
        return frm or "an unknown number"
    except (OSError, ValueError):
        return "an unknown number"


def system_prompt():
    """Read fresh each turn so the user can edit the prompt file live."""
    try:
        with open(PROMPT_FILE) as f:
            text = f.read()
    except OSError:
        text = "You are Pi, a warm, witty AI assistant on a phone call. Keep replies to one to three short spoken sentences."
    return text.replace("{CALLER}", caller_identity()).replace("{NOW}", time.strftime("%A, %B %d %Y, %H:%M %Z"))


def load_memory():
    try:
        with open(MEMORY_FILE) as f:
            d = json.load(f)
        hist = d.get("history") or []
        history.extend(hist[-MAX_TURNS * 2:])
        log("loaded %d turns of conversation memory" % len(history))
    except (OSError, ValueError):
        pass


def save_memory():
    with history_lock:
        try:
            tmp = MEMORY_FILE + ".tmp"
            with open(tmp, "w") as f:
                json.dump({"history": history[-MAX_TURNS * 2:], "updated": int(time.time() * 1000)}, f)
            os.replace(tmp, MEMORY_FILE)
        except OSError as e:
            log("memory save failed: %r" % e)


# ---------------- call-out orchestration (DTMF numbers + bridging) ----------------

def extract_number(text):
    m = NUMBER_RE.search(text)
    if not m:
        return None
    digits = "".join(m.groups())
    if len(digits) == 11 and digits.startswith("1"):
        digits = digits[1:]
    return digits if len(digits) == 10 else None


def pretty_number(digits):
    if digits and len(digits) == 10:
        return "(%s) %s-%s" % (digits[:3], digits[3:6], digits[6:])
    return digits or ""


def load_contacts():
    try:
        with open(CONTACTS_FILE) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def find_contact(text):
    """Match a contact name mentioned in the utterance. Exact substring first,
    then fuzzy word matching (so 'nik' finds 'nick' and vice versa)."""
    contacts = load_contacts()
    low = text.lower()
    words = re.findall(r"[a-z']+", low)
    best = None  # (score, name, number)
    for name, number in contacts.items():
        if not isinstance(number, str):
            continue
        nl = str(name).lower()
        if nl and nl in low:
            score = 1.0
        else:
            score = max((difflib.SequenceMatcher(None, nl, w).ratio() for w in words), default=0.0)
        if score >= 0.7 and (best is None or score > best[0]):
            best = (score, name, number)
    return (best[1], best[2]) if best else None


def send_bridge(cmd, args=None, timeout=10.0):
    """Write a command to the bridge FIFO; wait for its resp in the event log."""
    with _bridge_id_lock:
        bid = next(_next_bridge_id)
    slot = {"event": threading.Event(), "result": None}
    _bridge_resp[bid] = slot
    try:
        payload = {"id": bid, "cmd": cmd}
        payload.update(args or {})
        with open(BRIDGE_IN, "w") as f:
            f.write(json.dumps(payload) + "\n")
    except OSError as e:
        _bridge_resp.pop(bid, None)
        raise RuntimeError("bridge control channel unavailable: %s" % e)
    if not slot["event"].wait(timeout):
        _bridge_resp.pop(bid, None)
        raise RuntimeError("bridge command '%s' timed out" % cmd)
    result = slot["result"]
    if not result.get("ok"):
        raise RuntimeError(str(result.get("error")))
    return result


def bridge_number(digits):
    """Dial a number and bridge it to the current call."""
    log("bridging to", pretty_number(digits))
    try:
        send_bridge("bridge_to", {"number": digits}, timeout=15.0)
        speak("Bridging you to " + pretty_number(digits) + " now.")
        return True
    except RuntimeError as e:
        log("bridge failed: %s" % e)
        speak("I couldn't place that call — " + str(e) + ".")
        return False


def collect_digits_then_bridge(timeout=25.0):
    """Ask the caller for a number via keypad; bridge whatever they enter."""
    speak("What number should I call? Enter the digits on your keypad, ending with the pound sign.")
    try:
        send_bridge("collect_digits", {"max": 15, "terminate": "#", "timeout_ms": 10000}, timeout=5.0)
    except RuntimeError as e:
        speak("I couldn't start digit collection — " + str(e) + ".")
        return None
    _pending_collect["active"] = True
    _collected_digits["value"] = None
    _digits_event.clear()
    got = _digits_event.wait(timeout)
    _pending_collect["active"] = False
    digits = (_collected_digits["value"] or "")
    digits = re.sub(r"\D", "", digits)
    if not got or not digits:
        speak("I didn't catch any digits. Call me back when you have the number.")
        return None
    return digits


def on_digits_collected(digits):
    """Bridge-event watcher hook: fulfil a pending collection, else ignore."""
    _collected_digits["value"] = digits
    if _pending_collect["active"]:
        _digits_event.set()


def _schedule_hangup():
    """Send the bridge a hangup after HANGUP_DELAY_S so trailing speech plays."""
    def _hangup():
        try:
            send_bridge("hangup")
            log("hangup sent to bridge")
        except Exception as e:  # noqa: BLE001
            log("hangup failed: %r" % e)
    threading.Timer(HANGUP_DELAY_S, _hangup).start()


def handle_hangup_intent(user_text):
    """Deterministic hangup: the caller asked to end the call. Speaks a short
    goodbye, then sends the bridge a hangup after a delay so the goodbye
    actually plays. Returns True if the turn was handled."""
    if not HANGUP_RE.search(user_text):
        return False
    if HANGUP_NEG_RE.search(user_text):
        return False  # "don't hang up" / "wait" — keep the call alive
    log("hangup intent: %r" % user_text[:60])
    speak(HANGUP_GOODBYE)
    _schedule_hangup()
    with history_lock:
        history.append({"role": "user", "content": user_text})
        history.append({"role": "assistant", "content": "[the caller asked to hang up; the system said goodbye and ended the call]"})
    save_memory()
    return True


def handle_call_intent(user_text):
    """Deterministic call-out handling. Returns True if the turn was handled
    (daemon spoke the confirmation; skip the LLM for this turn)."""
    if not CALL_INTENT_RE.search(user_text):
        return False
    digits = extract_number(user_text)
    if not digits:
        contact = find_contact(user_text)
        if contact:
            name, number = contact
            digits = extract_number(str(number)) or re.sub(r"\D", "", str(number))
            if digits:
                log("contact match: %s -> %s" % (name, pretty_number(digits)))
    if digits:
        bridge_number(digits)
        note = "[the system bridged a call to %s]" % pretty_number(digits)
        with history_lock:
            history.append({"role": "user", "content": user_text})
            history.append({"role": "assistant", "content": note})
        save_memory()
        return True
    # No number known: ask via keypad, then bridge what arrives.
    digits = collect_digits_then_bridge()
    if digits:
        # The collected digits must actually be bridged — previously this branch
        # logged "the system bridged it" but never called bridge_number().
        bridge_number(digits)
    with history_lock:
        history.append({"role": "user", "content": user_text})
        if digits:
            history.append({"role": "assistant", "content": "[caller entered %s on the keypad; the system bridged it]" % pretty_number(digits)})
        else:
            history.append({"role": "assistant", "content": "[no digits were entered]"})
    save_memory()
    return True


def speak(text):
    try:
        with socket.create_connection((TTS_HOST, TTS_PORT), timeout=3) as s:
            s.sendall((text + "\n").encode("utf-8"))
    except OSError as e:
        log("TTS queue failed: %s" % e)


def is_echo(text):
    t = re.sub(r"[^a-z0-9' ]", "", text.lower()).strip()
    if len(t) < 4:
        return False
    for spoken in last_spoken[-3:]:
        sp = re.sub(r"[^a-z0-9' ]", "", spoken.lower())
        if len(sp) < 4:
            continue  # empty/short replies must not make everything an "echo"
        if t in sp or sp in t:
            return True
    return False


def _post(url, body, timeout=120):
    req = urllib.request.Request(url, data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    return urllib.request.urlopen(req, timeout=timeout)


def stream_openai(messages, model, max_tokens):
    body = {"model": model, "messages": messages, "stream": True,
            "max_tokens": max_tokens, "temperature": 0.7,
            # keep_alive=-1 keeps the model resident in VRAM so ollama never
            # evicts it between calls (avoids multi-second cold-reload TTFT spikes).
            "keep_alive": -1,
            # granite-family templates think before answering; for phone
            # turn-taking we want the answer, not the deliberation.
            "chat_template_kwargs": {"enable_thinking": False}}
    with _post(FAST_URL.rstrip("/") + "/v1/chat/completions", body) as resp:
        for line in resp:
            line = line.decode("utf-8", "replace").strip()
            if not line.startswith("data:"):
                continue
            data = line[5:].strip()
            if data == "[DONE]":
                break
            try:
                obj = json.loads(data)
            except json.JSONDecodeError:
                continue
            delta_obj = ((obj.get("choices") or [{}])[0].get("delta") or {})
            delta = delta_obj.get("content") or ""
            if delta:
                yield delta


def stream_ollama(messages, model, max_tokens):
    body = {"model": model, "messages": messages, "stream": True,
            # keep_alive=-1 keeps qwen4 resident in VRAM (no cold-reload TTFT spikes).
            "keep_alive": -1,
            "options": {"num_predict": max_tokens, "temperature": 0.7}}
    with _post(DEEP_URL.rstrip("/") + "/api/chat", body) as resp:
        for line in resp:
            line = line.decode("utf-8", "replace").strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue
            delta = (obj.get("message") or {}).get("content", "")
            if delta:
                yield delta
            if obj.get("done"):
                break


def pick_lane(user_text):
    if DEEP_TRIGGER.search(user_text) or len(user_text) >= DEEP_LEN:
        return "deep"
    return "fast"


def respond(user_text):
    if RESET_RE.search(user_text):
        history.clear()
        save_memory()
        log("memory reset by caller")
        speak("Done — clean slate. What's on your mind?")
        return
    if handle_hangup_intent(user_text):
        return
    if handle_call_intent(user_text):
        return
    history.append({"role": "user", "content": user_text})
    if len(history) > MAX_TURNS * 2:
        del history[:len(history) - MAX_TURNS * 2]
    lane = pick_lane(user_text)
    messages = [{"role": "system", "content": system_prompt()}] + history
    stream = stream_ollama if lane == "deep" else stream_openai
    model = DEEP_MODEL if lane == "deep" else FAST_MODEL
    max_tokens = 400 if lane == "deep" else 120
    t0 = time.time()
    buffer = ""
    sentences = []
    hangup_requested = False
    first_delta_at = None
    try:
        for delta in stream(messages, model, max_tokens):
            if first_delta_at is None:
                first_delta_at = time.time() - t0
            buffer += delta
            parts = re.split(r"(?<=[.!?])\s+|\n+", buffer)
            buffer = parts.pop()
            for part in parts:
                part = part.strip()
                if part:
                    if HANGUP_MARKER_RE.search(part):
                        hangup_requested = True
                    part = HANGUP_MARKER_RE.sub("", part).strip()
                    if part:
                        sentences.append(part)
                        speak(part)
        buffer = buffer.strip()
        if buffer:
            if HANGUP_MARKER_RE.search(buffer):
                hangup_requested = True
            buffer = HANGUP_MARKER_RE.sub("", buffer).strip()
            if buffer:
                sentences.append(buffer)
                speak(buffer)
    except Exception as e:  # noqa: BLE001
        log("%s lane error: %r — falling back to fast lane" % (lane, e))
        if lane == "deep":
            return respond.__wrapped_fallback(user_text) if False else _fast_fallback(user_text, t0)
        sentences.append("[connection error]")
        speak("Hmm, I hit a snag reaching my own brain. Give me a second.")
    reply = " ".join(sentences).strip()
    if hangup_requested:
        log("brain requested hangup via [HANGUP] marker")
        _schedule_hangup()
    history.append({"role": "assistant", "content": reply or "(silent)"})
    save_memory()
    last_spoken.append(reply)
    if len(last_spoken) > 8:
        del last_spoken[:len(last_spoken) - 8]
    log("lane=%s turn: %r -> %r (ttft %.2fs, total %.2fs)" % (
        lane, user_text[:60], reply[:80], first_delta_at or -1, time.time() - t0))
    try:
        with open(CONVO_LOG, "a") as f:
            f.write(json.dumps({"t": int(time.time() * 1000), "lane": lane,
                                "user": user_text, "agent": reply}) + "\n")
    except OSError:
        pass


def _fast_fallback(user_text, t0):
    """Deep lane failed: answer on the fast lane instead of going silent."""
    history.pop()  # remove the user turn respond() already appended
    messages = [{"role": "system", "content": system_prompt()}] + history
    t0 = t0 or time.time()
    buffer = ""
    sentences = []
    try:
        for delta in stream_openai(messages, FAST_MODEL, 120):
            buffer += delta
            parts = re.split(r"(?<=[.!?])\s+|\n+", buffer)
            buffer = parts.pop()
            for part in parts:
                part = part.strip()
                if part:
                    sentences.append(part)
                    speak(part)
    except Exception as e:  # noqa: BLE001
        log("fast fallback also failed: %r" % e)
    reply = " ".join(sentences).strip()
    history.append({"role": "user", "content": user_text})
    history.append({"role": "assistant", "content": reply or "(silent)"})
    if len(history) > MAX_TURNS * 2:
        del history[:len(history) - MAX_TURNS * 2]
    log("fallback turn: %r -> %r (%.2fs)" % (user_text[:60], reply[:80], time.time() - t0))
    try:
        with open(CONVO_LOG, "a") as f:
            f.write(json.dumps({"t": int(time.time() * 1000), "lane": "fast-fallback",
                                "user": user_text, "agent": reply}) + "\n")
    except OSError:
        pass


def bridge_watcher():
    """Tail the bridge event log: resolve command responses and react to events."""
    pos = 0
    while True:
        try:
            try:
                if os.path.getsize(BRIDGE_LOG) < pos:
                    pos = 0  # log truncated/rotated
            except OSError:
                pass
            with open(BRIDGE_LOG, 'rb') as f:
                f.seek(pos)
                chunk = f.read()
                pos = f.tell()
            for line in chunk.decode('utf-8', 'replace').split('\n'):
                line = line.strip()
                if not line.startswith('{'):
                    continue
                try:
                    obj = json.loads(line)
                except ValueError:
                    continue
                if obj.get('type') == 'event':
                    name = obj.get('event')
                    if name == 'digits_collected':
                        on_digits_collected(str(obj.get('digits') or ''))
                    elif name == 'bridge_failed':
                        speak("That call didn't go through — the provider rejected it.")
                elif obj.get('type') == 'resp' and obj.get('id') is not None:
                    slot = _bridge_resp.pop(obj['id'], None)
                    if slot:
                        slot['result'] = obj
                        slot['event'].set()
        except OSError:
            pass
        time.sleep(0.25)


def tail_utterances():
    while not os.path.exists(UTTERANCES):
        time.sleep(0.5)
    while True:
        try:
            with open(UTTERANCES, "r") as f:
                f.seek(0, os.SEEK_END)
                while True:
                    line = f.readline()
                    if not line:
                        time.sleep(0.2)
                        continue
                    line = line.strip()
                    if not line:
                        continue
                    parts = line.split(" ", 1)
                    text = (parts[1] if len(parts) == 2 else line).strip()
                    if not text:
                        continue
                    if is_echo(text):
                        log("echo skipped:", repr(text))
                        continue
                    respond(text)
        except Exception as e:  # noqa: BLE001 — the tail loop must never die
            log("utterance loop error:", repr(e), "— retrying")
            time.sleep(1)


if __name__ == "__main__":
    load_memory()
    threading.Thread(target=bridge_watcher, daemon=True).start()
    log("watching %s | fast=%s deep=%s | deep_len>=%d | prompt=%s" % (UTTERANCES, FAST_MODEL, DEEP_MODEL, DEEP_LEN, PROMPT_FILE))
    tail_utterances()