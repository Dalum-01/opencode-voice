"""Local Chatterbox Turbo voice server for opencode-voice.

Binds to 127.0.0.1 only. Started by the plugin as `uv run --frozen pythonw voice_server.py`.

    GET  /health    -> {"ready": bool, "model": "turbo", "pid": int, "tags": [...],
                        "voice": str, "requestedVoice": str, "gpuMemoryMB": int | null}
    POST /speak     {"text": str, "lufs"?: number} -> audio/wav (16-bit PCM, 24 kHz)
    POST /shutdown  -> {"stopping": true}; exits once a line in progress is done

The model loads once and stays on the GPU until no /speak request has arrived for
--idle-minutes, then the process exits so the VRAM is freed. If the port is already
bound (another server is running), the process exits quietly with status 0.

With --voice the reference clip is prepared once at start and used for every line;
"voice" in /health is its file name without extension, or "built-in" when there is no
clip or it could not be used ("requestedVoice" says what was asked for).

Only the plugin is meant to talk to it: Host must be 127.0.0.1:<port> or
localhost:<port>, requests carrying an Origin header (browsers) are refused, /speak
needs Content-Type application/json, and with --token-file it also needs the token the
server wrote there. A whole request must arrive within REQUEST_READ_SECONDS and at most
MAX_CONNECTIONS connections are served at once. When the client goes away, generation
stops before the next speech token.

Logs go to stderr only, and never contain the text being spoken.
"""

from __future__ import annotations

import argparse
import hmac
import io
import json
import logging
import math
import os
import re
import secrets
import select
import socket
import sys
import threading
import time
import traceback
import wave
from collections.abc import Callable
from email.message import Message
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np

DEFAULT_PORT = 47811
DEFAULT_IDLE_MINUTES = 30.0
SAMPLE_RATE = 24_000

# The paralinguistic and style tags Turbo understands: the added tokens of its tokenizer
# (added_tokens.json in the ResembleAI/chatterbox-turbo snapshot). The list is checked
# against the loaded tokenizer at start-up; any tag it does not know is dropped.
KNOWN_TAGS = (
    "[advertisement]",
    "[angry]",
    "[chuckle]",
    "[clear throat]",
    "[cough]",
    "[crying]",
    "[dramatic]",
    "[fear]",
    "[gasp]",
    "[groan]",
    "[happy]",
    "[laugh]",
    "[narration]",
    "[sarcastic]",
    "[shush]",
    "[sigh]",
    "[sniff]",
    "[surprised]",
    "[whispering]",
)

MAX_BODY_BYTES = 64 * 1024
MAX_TEXT_CHARS = 2_000
# Turbo samples at most 1000 speech tokens per generate() call (25 tokens/s, so about
# 40 s of audio) and long inputs drift, so text is split on sentences into chunks that
# stay well under that.
CHUNK_CHARS = 250
GAP_SECONDS = 0.2
TARGET_LUFS = -16.0
PEAK_CEILING_DBFS = -1.0
MAX_LIMIT_DB = 9.0
WARM_UP_TEXT = "Warming up the voice, one moment."

# Request line, headers and body together must arrive within this many seconds.
REQUEST_READ_SECONDS = 5.0
# Per-send timeout while writing the response.
SEND_TIMEOUT_SECONDS = 10.0
# Connections served at once; more are answered 503 straight away and closed.
MAX_CONNECTIONS = 4
# How often generation checks whether the client is still there.
CANCEL_POLL_SECONDS = 0.05
TOKEN_HEADER = "X-OpenCode-Voice-Token"
_BUSY_BODY = b'{"error": "server busy"}'
BUSY_RESPONSE = (
    b"HTTP/1.1 503 Service Unavailable\r\n"
    b"Content-Type: application/json\r\n"
    b"Content-Length: " + str(len(_BUSY_BODY)).encode("ascii") + b"\r\n"
    b"Cache-Control: no-store\r\n"
    b"Connection: close\r\n\r\n" + _BUSY_BODY
)

TAG_RE = re.compile(r"(\s*)\[([A-Za-z][A-Za-z ]{0,30})\](\s*)")

log = logging.getLogger("voice_server")


# ---------------------------------------------------------------- pure helpers


def strip_unknown_tags(text: str, allowed: tuple[str, ...] | frozenset[str]) -> str:
    """Remove bracketed tags that are not in `allowed`; keep known ones (lower-cased)."""
    allowed_set = {t.lower() for t in allowed}

    def repl(match: re.Match[str]) -> str:
        pre, name, post = match.group(1), match.group(2), match.group(3)
        tag = "[" + " ".join(name.lower().split()) + "]"
        if tag in allowed_set:
            return f"{pre}{tag}{post}"
        following = match.string[match.end() : match.end() + 1]
        if not pre and not post:
            return ""
        if following and following in ".,!?;:":
            return ""
        return " "

    return " ".join(TAG_RE.sub(repl, text).split())


def split_chunks(text: str, max_chars: int = CHUNK_CHARS) -> list[str]:
    """Split on sentence ends and pack sentences into chunks of at most max_chars.

    A single sentence longer than max_chars is split at commas, then at spaces.
    """
    text = " ".join(text.split())
    if not text:
        return []
    if len(text) <= max_chars:
        return [text]
    sentences = [s for s in re.split(r"(?<=[.!?])\s+", text) if s]
    pieces: list[str] = []
    for sentence in sentences:
        if len(sentence) <= max_chars:
            pieces.append(sentence)
            continue
        for part in re.split(r"(?<=[,;:])\s+", sentence):
            while len(part) > max_chars:
                cut = part.rfind(" ", 0, max_chars)
                if cut <= max_chars // 2:
                    cut = max_chars
                pieces.append(part[:cut].strip())
                part = part[cut:].strip()
            if part:
                pieces.append(part)
    chunks: list[str] = []
    current = ""
    for piece in pieces:
        candidate = f"{current} {piece}" if current else piece
        if len(candidate) <= max_chars:
            current = candidate
        else:
            if current:
                chunks.append(current)
            current = piece
    if current:
        chunks.append(current)
    return chunks


def rms_dbfs(wav: np.ndarray) -> float:
    if wav.size == 0:
        return -math.inf
    rms = float(np.sqrt(np.mean(np.square(wav, dtype=np.float64))))
    return 20.0 * math.log10(rms) if rms > 0 else -math.inf


def peak_dbfs(wav: np.ndarray) -> float:
    if wav.size == 0:
        return -math.inf
    peak = float(np.max(np.abs(wav)))
    return 20.0 * math.log10(peak) if peak > 0 else -math.inf


def loudness_lufs(wav: np.ndarray, sr: int) -> float:
    """Integrated loudness (ITU-R BS.1770 via pyloudnorm), or RMS dBFS when that is unavailable.

    pyloudnorm needs at least 0.4 s of audio; very short clips fall back to RMS.
    """
    if wav.size >= int(0.4 * sr):
        try:
            import pyloudnorm  # installed with chatterbox-tts

            value = float(
                pyloudnorm.Meter(sr).integrated_loudness(wav.astype(np.float64))
            )
            if math.isfinite(value):
                return value
        except Exception:  # noqa: BLE001 - fall back to RMS
            pass
    return rms_dbfs(wav)


def limit_peaks(wav: np.ndarray, sr: int, ceiling: float) -> np.ndarray:
    """Smooth peak limiter: per-sample gain so |x| <= ceiling, held for ~5 ms and averaged
    over ~8 ms. The averaging window is shorter than the hold window, so the smoothed gain
    never exceeds the gain a sample needs."""
    needed = np.minimum(1.0, ceiling / np.maximum(np.abs(wav), 1e-9)).astype(np.float32)
    if float(needed.min()) >= 1.0:
        return wav
    hold = 2 * int(0.005 * sr) + 1
    smooth = max(1, int(0.008 * sr))
    try:
        from scipy.ndimage import (
            minimum_filter1d,
            uniform_filter1d,
        )  # installed with librosa

        gain = minimum_filter1d(needed, size=hold, mode="nearest")
        gain = uniform_filter1d(gain, size=smooth, mode="nearest")
    except Exception:  # noqa: BLE001 - hard clip below is the fallback
        gain = needed
    out = (wav * np.minimum(gain, needed)).astype(np.float32)
    np.clip(out, -ceiling, ceiling, out=out)
    return out


def normalise(
    wav: np.ndarray,
    sr: int,
    target_lufs: float = TARGET_LUFS,
    ceiling_dbfs: float = PEAK_CEILING_DBFS,
    max_limit_db: float = MAX_LIMIT_DB,
) -> tuple[np.ndarray, float, float]:
    """Gain toward target_lufs; peaks above ceiling_dbfs go through a smooth limiter.

    The gain is capped so the limiter never has to pull peaks down by more than
    max_limit_db, which keeps it from audibly squashing the voice.
    Returns (audio, loudness before, loudness after).
    """
    wav = np.asarray(wav, dtype=np.float32)
    before = loudness_lufs(wav, sr)
    peak = peak_dbfs(wav)
    if not math.isfinite(before) or not math.isfinite(peak):
        return wav, before, before
    gain_db = min(target_lufs - before, ceiling_dbfs - peak + max_limit_db)
    out = (wav * (10.0 ** (gain_db / 20.0))).astype(np.float32)
    out = limit_peaks(out, sr, 10.0 ** (ceiling_dbfs / 20.0))
    return out, before, loudness_lufs(out, sr)


def to_wav_bytes(wav: np.ndarray, sr: int = SAMPLE_RATE) -> bytes:
    pcm = (np.clip(np.asarray(wav, dtype=np.float32), -1.0, 1.0) * 32767.0).astype(
        "<i2"
    )
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(sr)
        out.writeframes(pcm.tobytes())
    return buffer.getvalue()


def parse_speak_body(raw: bytes) -> str:
    """Return the text to speak, or raise ValueError for bad input."""
    try:
        body = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError("body is not JSON") from error
    text = body.get("text") if isinstance(body, dict) else None
    if not isinstance(text, str) or not text.strip():
        raise ValueError("text must be a non-empty string")
    if len(text) > MAX_TEXT_CHARS:
        raise ValueError(f"text longer than {MAX_TEXT_CHARS} characters")
    return text


MIN_TARGET_LUFS = -40.0
MAX_TARGET_LUFS = -12.0


def parse_target_lufs(raw: bytes) -> float:
    """Optional "lufs" in the /speak body (the client's volume), clamped; TARGET_LUFS when absent or invalid."""
    try:
        body = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return TARGET_LUFS
    value = body.get("lufs") if isinstance(body, dict) else None
    if (
        isinstance(value, bool)
        or not isinstance(value, (int, float))
        or not math.isfinite(value)
    ):
        return TARGET_LUFS
    return float(min(MAX_TARGET_LUFS, max(MIN_TARGET_LUFS, value)))


def gpu_memory_mb() -> int | None:
    """GPU memory torch has allocated in this process, in MiB; None before torch is loaded
    or without CUDA. Never imports torch itself, so /health stays cheap."""
    torch = sys.modules.get("torch")
    if torch is None:
        return None
    try:
        if not torch.cuda.is_available():
            return None
        return int(round(torch.cuda.memory_allocated() / (1024 * 1024)))
    except Exception:  # noqa: BLE001 - status only
        return None


def where(error: BaseException) -> str:
    """Exception type and the innermost frame, without the message (it could quote the text)."""
    frames = traceback.extract_tb(error.__traceback__)
    if not frames:
        return type(error).__name__
    last = frames[-1]
    return f"{type(error).__name__} at {os.path.basename(last.filename)}:{last.lineno}"


def request_problem(
    method: str, headers: Message, port: int, token: str | None
) -> tuple[int, str] | None:
    """Why a request must be refused, as (status, message), or None when it may proceed.

    Host pins the request to this loopback port, which defeats DNS rebinding (the browser
    would send the attacker's host name). Browsers send Origin on every POST and on
    cross-origin fetches; the plugin's fetch (Node and Bun) sends none. Requiring
    application/json makes a browser preflight a cross-site POST, which this server never
    answers. The token proves the caller can read the server's token file.
    """
    hosts = headers.get_all("Host") or []
    allowed = {f"127.0.0.1:{port}", f"localhost:{port}"}
    if len(hosts) != 1 or hosts[0].strip().lower() not in allowed:
        return 403, "bad host"
    if headers.get_all("Origin"):
        return 403, "browser requests are not allowed"
    if method == "POST":
        content_type = (headers.get("Content-Type") or "").split(";", 1)[0]
        if content_type.strip().lower() != "application/json":
            return 415, "content type must be application/json"
        if token is not None:
            sent = (headers.get(TOKEN_HEADER) or "").strip()
            if not hmac.compare_digest(
                sent.encode("utf-8", "replace"), token.encode("utf-8")
            ):
                return 403, "bad token"
    return None


class Cancelled(Exception):
    """The client went away, so generation stopped early."""


def client_gone(sock: socket.socket) -> bool:
    """True when the peer has closed or reset the connection. Never blocks.

    The client sends nothing after its request body, so a readable socket that peeks
    zero bytes is an orderly close, and an error is a reset.
    """
    try:
        readable, _, _ = select.select([sock], [], [], 0)
        if not readable:
            return False
        return sock.recv(1, socket.MSG_PEEK) == b""
    except (BlockingIOError, InterruptedError):
        return False
    except (OSError, ValueError):
        return True


class CancelProbe:
    """Callable that says whether to stop. Runs `check` at most every `interval` seconds and
    stays True once it has been True."""

    def __init__(
        self,
        check: Callable[[], bool],
        interval: float = CANCEL_POLL_SECONDS,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._check = check
        self._interval = interval
        self._clock = clock
        self._next = -math.inf
        self.cancelled = False

    def __call__(self) -> bool:
        if self.cancelled:
            return True
        now = self._clock()
        if now < self._next:
            return False
        self._next = now + self._interval
        self.cancelled = bool(self._check())
        return self.cancelled


class DeadlineReader(io.RawIOBase):
    """Socket reader with one deadline for the whole request, so a client that trickles
    bytes cannot hold a connection longer than that."""

    def __init__(self, sock: socket.socket, deadline: float) -> None:
        super().__init__()
        self._sock = sock
        self._deadline = deadline

    def readable(self) -> bool:
        return True

    def readinto(self, buffer) -> int:  # noqa: ANN001 - io signature
        remaining = self._deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("request not received in time")
        self._sock.settimeout(remaining)
        return self._sock.recv_into(buffer)


def write_token_file(path: str) -> str:
    """Write a fresh random token to `path` (replacing any old one) and return it."""
    token = secrets.token_urlsafe(32)
    folder = os.path.dirname(os.path.abspath(path))
    os.makedirs(folder, exist_ok=True)
    temp = f"{path}.{os.getpid()}.tmp"
    with open(temp, "w", encoding="ascii") as out:
        out.write(token)
    os.replace(temp, path)
    return token


def remove_token_file(path: str, token: str) -> None:
    """Delete the token file if it still holds our token. Never raises."""
    try:
        with open(path, encoding="ascii") as handle:
            if handle.read().strip() != token:
                return
        os.remove(path)
    except (OSError, UnicodeDecodeError):
        pass


# ---------------------------------------------------------------- model


BUILT_IN_VOICE = "built-in"


def voice_name(path: str | None) -> str:
    """The name a voice file is known by (its file name without extension)."""
    return os.path.splitext(os.path.basename(path))[0] if path else BUILT_IN_VOICE


class Voice:
    def __init__(self, voice_path: str | None = None) -> None:
        self.model = None
        self.ready = False
        # The reference clip asked for (--voice), and the voice actually in use.
        self.voice_path = voice_path
        self.requested_voice = voice_name(voice_path)
        self.voice = BUILT_IN_VOICE
        self.tags: tuple[str, ...] = KNOWN_TAGS
        self.gpu = threading.Lock()
        # The running request's cancel check; only set while self.gpu is held.
        self._cancelled: Callable[[], bool] | None = None
        self.stops_mid_chunk = False

    def _before_token(self, _module, _args) -> None:  # noqa: ANN001 - torch hook signature
        """Forward pre-hook on Turbo's speech-token embedding, which runs once before each
        speech token is sampled. Raising here abandons the rest of the chunk."""
        check = self._cancelled
        if check is not None and check():
            raise Cancelled()

    def _use_voice(self, model) -> None:  # noqa: ANN001
        """Prepare the reference clip once, so every request speaks with it. When the file is
        missing or cannot be used, the built-in voice stays. Logs the path, never audio."""
        path = self.voice_path
        if not path:
            return
        if not os.path.isfile(path):
            log.error("voice file %s not found; using the built-in voice", path)
            return
        built_in = model.conds
        started = time.perf_counter()
        try:
            model.prepare_conditionals(path)
        except Exception as error:  # noqa: BLE001 - includes Turbo's length assertion
            model.conds = built_in
            log.error(
                "could not use voice file %s (%s); using the built-in voice",
                path,
                where(error),
            )
            return
        self.voice = self.requested_voice
        log.info(
            "voice %s prepared in %.1f s", self.voice, time.perf_counter() - started
        )

    def _install_cancel_hook(self, model) -> None:  # noqa: ANN001
        try:
            model.t3.speech_emb.register_forward_pre_hook(self._before_token)
            self.stops_mid_chunk = True
        except Exception as error:  # noqa: BLE001
            log.warning(
                "could not hook token generation (%s); a gone client only stops "
                "generation between chunks",
                where(error),
            )

    def load(self) -> None:
        import torch
        from chatterbox.tts_turbo import ChatterboxTurboTTS

        if not torch.cuda.is_available():
            raise RuntimeError("CUDA is not available")
        started = time.perf_counter()
        model = ChatterboxTurboTTS.from_pretrained(device="cuda")
        self._use_voice(model)
        if model.conds is None:
            raise RuntimeError("Turbo has no built-in voice (conds.pt missing)")
        try:
            vocab = {k.lower() for k in model.tokenizer.get_added_vocab()}
            missing = [t for t in KNOWN_TAGS if t not in vocab]
            if missing:
                log.warning(
                    "tokenizer lacks tags %s; dropping them", ", ".join(missing)
                )
            self.tags = tuple(t for t in KNOWN_TAGS if t in vocab)
        except Exception as error:  # noqa: BLE001
            log.warning(
                "could not read tokenizer tags (%s); keeping the built-in list",
                where(error),
            )
        self._install_cancel_hook(model)
        self.model = model
        log.info(
            "model loaded in %.1f s with the %s voice",
            time.perf_counter() - started,
            self.voice,
        )
        started = time.perf_counter()
        self._generate(WARM_UP_TEXT)
        log.info("warm-up generation took %.1f s", time.perf_counter() - started)
        self.ready = True

    def _generate(self, text: str) -> np.ndarray:
        import torch

        with torch.inference_mode():
            wav = self.model.generate(text)
        return wav.squeeze(0).detach().cpu().numpy().astype(np.float32)

    def synthesize(
        self,
        text: str,
        target_lufs: float = TARGET_LUFS,
        cancelled: Callable[[], bool] | None = None,
    ) -> tuple[bytes, dict]:
        """Raises Cancelled when `cancelled()` turns True: checked once the GPU is free,
        before every chunk, and (with the hook installed) before every speech token."""
        cleaned = strip_unknown_tags(text, self.tags)
        chunks = split_chunks(cleaned)
        if not chunks:
            raise ValueError("nothing to say after removing unknown tags")
        gap = np.zeros(int(GAP_SECONDS * SAMPLE_RATE), dtype=np.float32)
        with self.gpu:
            self._cancelled = cancelled
            try:
                started = time.perf_counter()
                parts: list[np.ndarray] = []
                for index, chunk in enumerate(chunks):
                    if cancelled is not None and cancelled():
                        raise Cancelled()
                    if index:
                        parts.append(gap)
                    parts.append(self._generate(chunk))
                gen_s = time.perf_counter() - started
            finally:
                self._cancelled = None
        audio, before, after = normalise(
            np.concatenate(parts), SAMPLE_RATE, target_lufs
        )
        stats = dict(
            chunks=len(chunks),
            gen_s=gen_s,
            audio_s=audio.size / SAMPLE_RATE,
            lufs_before=before,
            lufs_after=after,
            peak_after=peak_dbfs(audio),
        )
        return to_wav_bytes(audio), stats


# ---------------------------------------------------------------- HTTP


class VoiceHTTPServer(ThreadingHTTPServer):
    # On Windows SO_REUSEADDR lets a second process bind the same port, which would
    # defeat the single-instance guard; use an exclusive bind instead.
    allow_reuse_address = False
    daemon_threads = True
    max_connections = MAX_CONNECTIONS

    def __init__(self, *args, **kwargs) -> None:  # noqa: ANN002, ANN003
        self._slots = threading.BoundedSemaphore(self.max_connections)
        super().__init__(*args, **kwargs)

    def server_bind(self) -> None:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()

    def process_request(self, request, client_address) -> None:  # noqa: ANN001
        # Runs on the accept thread: refuse without reading anything when every slot is taken.
        if not self._slots.acquire(blocking=False):
            log.warning("%d connections open; refusing another", self.max_connections)
            try:
                request.settimeout(1.0)
                request.sendall(BUSY_RESPONSE)
            except OSError:
                pass
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self._slots.release()
            raise

    def process_request_thread(self, request, client_address) -> None:  # noqa: ANN001
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._slots.release()

    def handle_error(self, request, client_address) -> None:  # noqa: ANN001
        # The stdlib prints a full traceback to stderr; one line is enough.
        error = sys.exc_info()[1]
        log.info("connection ended with %s", where(error) if error else "an error")


class State:
    def __init__(self, voice: Voice, token: str | None = None) -> None:
        self.voice = voice
        # When set, POST /speak must carry it in TOKEN_HEADER.
        self.token = token
        self.last_activity = time.monotonic()
        self.busy = 0
        self.lock = threading.Lock()
        # Set by POST /shutdown; the main loop then lets a running line finish and exits.
        self.stop_requested = threading.Event()

    def touch(self, delta: int = 0) -> None:
        with self.lock:
            self.busy += delta
            self.last_activity = time.monotonic()

    def idle_seconds(self) -> float:
        with self.lock:
            return 0.0 if self.busy else time.monotonic() - self.last_activity

    def is_busy(self) -> bool:
        with self.lock:
            return self.busy > 0


def wait_for_exit(
    state: State, idle_limit: float, poll: float, drain_limit: float = 30.0
) -> str:
    """Block until the server should exit: "idle" after idle_limit seconds without speaking,
    or "shutdown" once asked to (after a line in progress has finished, up to drain_limit)."""
    while True:
        if state.stop_requested.wait(poll):
            deadline = time.monotonic() + drain_limit
            while state.is_busy() and time.monotonic() < deadline:
                time.sleep(0.05)
            return "shutdown"
        if state.idle_seconds() >= idle_limit:
            return "idle"


def make_handler(state: State):
    class Handler(BaseHTTPRequestHandler):
        server_version = "opencode-voice"
        protocol_version = "HTTP/1.1"

        def setup(self) -> None:
            super().setup()
            # One request per connection (every response says Connection: close), so one
            # deadline covers the request line, headers and body.
            self.rfile.close()
            self.rfile = io.BufferedReader(
                DeadlineReader(self.connection, time.monotonic() + REQUEST_READ_SECONDS)
            )

        def log_message(self, format: str, *args) -> None:  # noqa: A002 - stdlib signature
            # Method, path and status only; never bodies.
            log.debug("%s %s", self.address_string(), format % args)

        def _send(self, status: int, body: bytes, content_type: str) -> None:
            self.connection.settimeout(SEND_TIMEOUT_SECONDS)
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)

        def _json(self, status: int, value: dict) -> None:
            self._send(status, json.dumps(value).encode("utf-8"), "application/json")

        def _refused(self, method: str) -> bool:
            """Answer and return True when the request must not be served."""
            problem = request_problem(
                method, self.headers, self.server.server_address[1], state.token
            )
            if problem is None:
                return False
            status, message = problem
            log.warning("refused a %s request: %s", method, message)
            self._json(status, {"error": message})
            return True

        def do_GET(self) -> None:  # noqa: N802 - stdlib name
            if self._refused("GET"):
                return
            if self.path.split("?", 1)[0] != "/health":
                self._json(404, {"error": "not found"})
                return
            voice = state.voice
            self._json(
                200,
                {
                    "ready": voice.ready,
                    "model": "turbo",
                    "pid": os.getpid(),
                    "tags": list(voice.tags),
                    "voice": voice.voice,
                    "requestedVoice": voice.requested_voice,
                    "gpuMemoryMB": gpu_memory_mb(),
                },
            )

        def _read_body(self, allow_empty: bool) -> bytes | None:
            """The request body, or None after answering or dropping the request."""
            try:
                length = int(self.headers.get("Content-Length") or "0")
            except ValueError:
                length = -1
            if (
                length < 0
                or length > MAX_BODY_BYTES
                or (length == 0 and not allow_empty)
            ):
                self._json(400, {"error": "missing or oversized body"})
                return None
            try:
                raw = self.rfile.read(length) if length else b""
            except TimeoutError:
                log.warning("request body not received in time; closing")
                self.close_connection = True
                return None
            if len(raw) < length:
                self.close_connection = True
                return None
            return raw

        def _shutdown(self) -> None:
            if self._read_body(allow_empty=True) is None:
                return
            log.info("asked to exit by a client")
            state.stop_requested.set()
            self._json(200, {"stopping": True})

        def do_POST(self) -> None:  # noqa: N802 - stdlib name
            if self._refused("POST"):
                return
            route = self.path.split("?", 1)[0]
            if route == "/shutdown":
                self._shutdown()
                return
            if route != "/speak":
                self._json(404, {"error": "not found"})
                return
            raw = self._read_body(allow_empty=False)
            if raw is None:
                return
            try:
                text = parse_speak_body(raw)
            except ValueError as error:
                self._json(400, {"error": str(error)})
                return
            if not state.voice.ready or state.stop_requested.is_set():
                self._json(503, {"error": "not ready"})
                return
            probe = CancelProbe(lambda: client_gone(self.connection))
            state.touch(+1)
            started = time.perf_counter()
            try:
                audio, stats = state.voice.synthesize(
                    text, parse_target_lufs(raw), probe
                )
                log.info(
                    "spoke %d chars in %d chunk(s): gen %.2f s, audio %.2f s, total %.2f s, "
                    "loudness %.1f -> %.1f LUFS, peak %.1f dBFS",
                    len(text),
                    stats["chunks"],
                    stats["gen_s"],
                    stats["audio_s"],
                    time.perf_counter() - started,
                    stats["lufs_before"],
                    stats["lufs_after"],
                    stats["peak_after"],
                )
            except Cancelled:
                log.info(
                    "client went away; stopped generating after %.2f s",
                    time.perf_counter() - started,
                )
                self.close_connection = True
                return
            except ValueError as error:
                self._json(400, {"error": str(error)})
                return
            except Exception as error:  # noqa: BLE001
                log.error("generation failed: %s", where(error))
                self._json(500, {"error": "generation failed"})
                return
            finally:
                state.touch(-1)
            try:
                self._send(200, audio, "audio/wav")
            except OSError:  # includes TimeoutError, resets and broken pipes
                log.info("client went away before the audio was sent")
                self.close_connection = True

    return Handler


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Chatterbox Turbo voice server for opencode-voice (127.0.0.1 only)."
    )
    parser.add_argument(
        "--port",
        type=int,
        default=DEFAULT_PORT,
        help=f"TCP port (default {DEFAULT_PORT})",
    )
    parser.add_argument(
        "--idle-minutes",
        type=float,
        default=DEFAULT_IDLE_MINUTES,
        help=f"exit after this many minutes without a /speak request (default {DEFAULT_IDLE_MINUTES:g})",
    )
    parser.add_argument(
        "--allow-download",
        action="store_true",
        help="allow fetching the model from Hugging Face (default: use the local cache only)",
    )
    parser.add_argument(
        "--voice",
        default=None,
        help="reference WAV (10-15 s of clean speech) to speak with; the built-in voice "
        "is used without it, or when the file cannot be used",
    )
    parser.add_argument(
        "--token-file",
        default=None,
        help="write a random token here at start and require it on POST /speak "
        f"in the {TOKEN_HEADER} header (default: no token)",
    )
    args = parser.parse_args(argv)
    if not 1 <= args.port <= 65535:
        parser.error("--port must be between 1 and 65535")
    if args.idle_minutes <= 0:
        parser.error("--idle-minutes must be positive")
    return args


def main(argv: list[str] | None = None) -> int:
    # pythonw has no console; give logging somewhere harmless to write.
    if sys.stderr is None:
        sys.stderr = open(os.devnull, "w")  # noqa: SIM115
    args = parse_args(argv)
    logging.basicConfig(
        level=logging.INFO,
        stream=sys.stderr,
        format=f"%(asctime)s voice_server[{os.getpid()}] %(levelname)s %(message)s",
    )
    # No progress bars in the log, and no network unless asked for.
    os.environ.setdefault("TQDM_DISABLE", "1")
    if not args.allow_download:
        os.environ.setdefault("HF_HUB_OFFLINE", "1")

    voice = Voice(args.voice)
    state = State(voice)
    try:
        server = VoiceHTTPServer(("127.0.0.1", args.port), make_handler(state))
    except OSError as error:
        log.info(
            "port %d is already in use (%s); another server is running, exiting",
            args.port,
            error,
        )
        return 0

    # Only the process that owns the port writes the token, so a second server that lost
    # the bind can never replace the token of the one that is running.
    if args.token_file:
        try:
            state.token = write_token_file(args.token_file)
        except OSError as error:
            log.error("could not write the token file: %s", where(error))
            server.server_close()
            return 1

    def stop_serving() -> None:
        server.shutdown()
        server.server_close()
        if args.token_file and state.token:
            remove_token_file(args.token_file, state.token)

    log.info(
        "listening on 127.0.0.1:%d, idle exit after %g min%s",
        args.port,
        args.idle_minutes,
        ", token required" if state.token else "",
    )
    threading.Thread(target=server.serve_forever, name="http", daemon=True).start()

    started = time.perf_counter()
    try:
        voice.load()
    except Exception as error:  # noqa: BLE001
        log.error("could not load Chatterbox Turbo: %s: %s", where(error), error)
        stop_serving()
        return 1
    log.info("ready after %.1f s", time.perf_counter() - started)
    state.touch()

    idle_limit = args.idle_minutes * 60.0
    try:
        reason = wait_for_exit(state, idle_limit, min(5.0, max(0.5, idle_limit / 10)))
    except KeyboardInterrupt:
        log.info("interrupted")
    else:
        if reason == "idle":
            log.info("idle for %g min, exiting", args.idle_minutes)
        else:
            log.info("exiting on request")
    stop_serving()
    return 0


if __name__ == "__main__":
    code = main()
    logging.shutdown()
    # Skip interpreter and CUDA teardown, which can hang with live worker threads.
    os._exit(code)
