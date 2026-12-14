"""Unit tests for voice_server.py. No GPU or model needed: the HTTP tests run the real
server and handler around a fake voice.

uv run python -m unittest test_voice_server -v
"""

import io
import json
import logging
import os
import select
import socket
import tempfile
import threading
import time
import unittest
import wave
from types import SimpleNamespace

import numpy as np

import voice_server as vs

# Refusals and cut-offs are logged as warnings; keep the test output readable.
vs.log.setLevel(logging.CRITICAL)


class TagTests(unittest.TestCase):
    def test_known_tags_are_kept_and_normalised(self):
        self.assertEqual(
            vs.strip_unknown_tags(
                "Fixed it [Chuckle] on the third try.", vs.KNOWN_TAGS
            ),
            "Fixed it [chuckle] on the third try.",
        )
        self.assertEqual(
            vs.strip_unknown_tags("[clear  throat] Right.", vs.KNOWN_TAGS),
            "[clear throat] Right.",
        )

    def test_unknown_tags_are_removed_cleanly(self):
        self.assertEqual(vs.strip_unknown_tags("Done [wink].", vs.KNOWN_TAGS), "Done.")
        self.assertEqual(
            vs.strip_unknown_tags("[wink] Done and [smile] dusted.", vs.KNOWN_TAGS),
            "Done and dusted.",
        )
        self.assertEqual(
            vs.strip_unknown_tags("Keep [1] and [x-y].", vs.KNOWN_TAGS),
            "Keep [1] and [x-y].",
        )


class ChunkTests(unittest.TestCase):
    def test_short_text_is_one_chunk(self):
        self.assertEqual(vs.split_chunks("  Hello   there.  "), ["Hello there."])
        self.assertEqual(vs.split_chunks("   "), [])

    def test_sentences_are_packed_under_the_limit(self):
        text = " ".join(f"Sentence number {i} is here." for i in range(20))
        chunks = vs.split_chunks(text, 80)
        self.assertTrue(all(len(c) <= 80 for c in chunks))
        self.assertEqual(" ".join(chunks), text)

    def test_long_sentence_is_split_at_words(self):
        chunks = vs.split_chunks("word " * 100, 60)
        self.assertTrue(all(0 < len(c) <= 60 for c in chunks))
        self.assertEqual(" ".join(chunks).split(), ["word"] * 100)


class LoudnessTests(unittest.TestCase):
    def test_quiet_speech_like_audio_is_raised_without_clipping(self):
        rng = np.random.default_rng(0)
        sr = vs.SAMPLE_RATE
        t = np.arange(sr * 2) / sr
        quiet = (
            0.02 * np.sin(2 * np.pi * 220 * t) * (0.5 + 0.5 * rng.random(t.size))
        ).astype(np.float32)
        out, before, after = vs.normalise(quiet, sr)
        self.assertLess(before, -25)
        self.assertGreater(after, before + 6)
        self.assertLessEqual(vs.peak_dbfs(out), vs.PEAK_CEILING_DBFS + 0.01)

    def test_peak_ceiling_wins_over_loudness_target(self):
        sr = vs.SAMPLE_RATE
        spiky = np.zeros(sr, dtype=np.float32)
        spiky[::4800] = 0.5
        out, _, _ = vs.normalise(spiky, sr)
        self.assertLessEqual(vs.peak_dbfs(out), vs.PEAK_CEILING_DBFS + 0.01)

    def test_silence_is_left_alone(self):
        silent = np.zeros(1000, dtype=np.float32)
        out, _, _ = vs.normalise(silent, vs.SAMPLE_RATE)
        self.assertFalse(out.any())


class WavTests(unittest.TestCase):
    def test_wav_is_16_bit_mono_24k(self):
        data = vs.to_wav_bytes(np.array([0.0, 0.5, -0.5, 2.0], dtype=np.float32))
        with wave.open(io.BytesIO(data)) as w:
            self.assertEqual(
                (w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()),
                (1, 2, 24_000, 4),
            )


class BodyTests(unittest.TestCase):
    def test_parse_speak_body(self):
        self.assertEqual(vs.parse_speak_body(b'{"text": "Hi."}'), "Hi.")
        for bad in (b"nope", b"[]", b'{"text": ""}', b'{"text": 3}', b"\xff"):
            with self.assertRaises(ValueError):
                vs.parse_speak_body(bad)
        with self.assertRaises(ValueError):
            vs.parse_speak_body(
                ('{"text": "%s"}' % ("a" * (vs.MAX_TEXT_CHARS + 1))).encode()
            )

    def test_parse_target_lufs(self):
        self.assertEqual(vs.parse_target_lufs(b'{"text": "Hi."}'), vs.TARGET_LUFS)
        self.assertEqual(vs.parse_target_lufs(b'{"text": "Hi.", "lufs": -20.5}'), -20.5)
        self.assertEqual(
            vs.parse_target_lufs(b'{"text": "Hi.", "lufs": -99}'), vs.MIN_TARGET_LUFS
        )
        self.assertEqual(
            vs.parse_target_lufs(b'{"text": "Hi.", "lufs": 0}'), vs.MAX_TARGET_LUFS
        )
        for bad in (b'{"lufs": "loud"}', b'{"lufs": true}', b"nope", b"[]"):
            self.assertEqual(vs.parse_target_lufs(bad), vs.TARGET_LUFS)


class BindTests(unittest.TestCase):
    def test_second_bind_on_the_same_port_fails(self):
        first = vs.VoiceHTTPServer(
            ("127.0.0.1", 0), vs.make_handler(vs.State(vs.Voice()))
        )
        try:
            port = first.server_address[1]
            with self.assertRaises(OSError):
                vs.VoiceHTTPServer(
                    ("127.0.0.1", port), vs.make_handler(vs.State(vs.Voice()))
                )
        finally:
            first.server_close()
        self.assertEqual(first.socket.fileno(), -1)
        self.assertIsInstance(socket.SOL_SOCKET, int)


STATS = dict(
    chunks=1,
    gen_s=0.0,
    audio_s=0.01,
    lufs_before=-20.0,
    lufs_after=-16.0,
    peak_after=-1.0,
)


class FakeVoice:
    """Stands in for Voice: 'generates' for `hold` seconds unless cancelled first."""

    def __init__(self) -> None:
        self.ready = True
        self.tags = vs.KNOWN_TAGS
        self.voice = "narrator"
        self.requested_voice = "narrator"
        self.gpu = threading.Lock()
        self.calls: list[tuple[str, float]] = []
        self.hold = 0.0
        self.cancelled_after: float | None = None
        self.finished = threading.Event()

    def synthesize(self, text, target_lufs=vs.TARGET_LUFS, cancelled=None):
        with self.gpu:
            self.calls.append((text, target_lufs))
            started = time.monotonic()
            try:
                while time.monotonic() - started < self.hold:
                    if cancelled is not None and cancelled():
                        self.cancelled_after = time.monotonic() - started
                        raise vs.Cancelled()
                    time.sleep(0.01)
            finally:
                self.finished.set()
        return vs.to_wav_bytes(np.zeros(240, dtype=np.float32)), dict(STATS)


def status_of(response: bytes) -> int:
    return int(response.split(b" ", 2)[1]) if response else 0


class HttpTests(unittest.TestCase):
    token = "test-token-123"

    def setUp(self) -> None:
        self.voice = FakeVoice()
        self.state = vs.State(self.voice, self.token)
        self.server = vs.VoiceHTTPServer(("127.0.0.1", 0), vs.make_handler(self.state))
        self.port = self.server.server_address[1]
        threading.Thread(
            target=self.server.serve_forever,
            kwargs={"poll_interval": 0.05},
            daemon=True,
        ).start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def connect(self) -> socket.socket:
        return socket.create_connection(("127.0.0.1", self.port), timeout=5)

    def exchange(self, request: bytes) -> bytes:
        """Send a raw request and read until the server closes the connection."""
        with self.connect() as sock:
            sock.sendall(request)
            data = b""
            while chunk := sock.recv(65536):
                data += chunk
            return data

    def request(
        self, method="POST", path="/speak", headers=None, body=b'{"text": "Hi."}'
    ):
        base = {
            "Host": f"127.0.0.1:{self.port}",
            "Content-Type": "application/json",
            vs.TOKEN_HEADER: self.token,
            "Content-Length": str(len(body)),
        }
        if method == "GET":
            base = {"Host": base["Host"]}
            body = b""
        base.update(headers or {})
        lines = [f"{method} {path} HTTP/1.1"]
        lines += [f"{k}: {v}" for k, v in base.items() if v is not None]
        return self.exchange(("\r\n".join(lines) + "\r\n\r\n").encode() + body)

    def test_a_plugin_shaped_request_is_served_and_closed(self):
        response = self.request(body=b'{"text": "Hi.", "lufs": -20}')
        self.assertEqual(status_of(response), 200)
        self.assertIn(b"Content-Type: audio/wav", response)
        self.assertIn(b"Connection: close", response)
        self.assertEqual(self.voice.calls, [("Hi.", -20.0)])
        response = self.request(headers={"Host": f"LocalHost:{self.port}"})
        self.assertEqual(status_of(response), 200)

    def test_health_needs_the_right_host_but_no_token(self):
        response = self.request("GET", "/health")
        self.assertEqual(status_of(response), 200)
        health = json.loads(response.split(b"\r\n\r\n", 1)[1])
        self.assertTrue(health["ready"])
        self.assertEqual(
            (health["voice"], health["requestedVoice"]), ("narrator", "narrator")
        )
        bad = self.request("GET", "/health", headers={"Host": "evil.example"})
        self.assertEqual(status_of(bad), 403)

    def test_health_reports_gpu_memory_from_torch_when_loaded(self):
        fake = SimpleNamespace(
            cuda=SimpleNamespace(
                is_available=lambda: True,
                memory_allocated=lambda: 3 * 1024 * 1024 * 1024 + 400_000,
            )
        )
        saved = vs.sys.modules.get("torch")
        vs.sys.modules["torch"] = fake
        try:
            response = self.request("GET", "/health")
        finally:
            if saved is None:
                del vs.sys.modules["torch"]
            else:
                vs.sys.modules["torch"] = saved
        health = json.loads(response.split(b"\r\n\r\n", 1)[1])
        self.assertEqual(health["gpuMemoryMB"], 3072)

    def test_gpu_memory_is_none_without_torch_or_cuda(self):
        saved = vs.sys.modules.get("torch")
        try:
            vs.sys.modules.pop("torch", None)
            self.assertIsNone(vs.gpu_memory_mb())
            vs.sys.modules["torch"] = SimpleNamespace(
                cuda=SimpleNamespace(is_available=lambda: False)
            )
            self.assertIsNone(vs.gpu_memory_mb())
        finally:
            if saved is None:
                vs.sys.modules.pop("torch", None)
            else:
                vs.sys.modules["torch"] = saved

    def test_foreign_or_missing_host_is_refused(self):
        for host in (
            "evil.example",
            f"evil.example:{self.port}",
            "127.0.0.1:1",
            "127.0.0.1",
        ):
            self.assertEqual(status_of(self.request(headers={"Host": host})), 403, host)
        no_host = self.exchange(
            b"POST /speak HTTP/1.0\r\nContent-Type: application/json\r\n"
            + f"{vs.TOKEN_HEADER}: {self.token}\r\nContent-Length: 15\r\n\r\n".encode()
            + b'{"text": "Hi."}'
        )
        self.assertEqual(status_of(no_host), 403)
        twice = self.request(
            headers={"Host": f"127.0.0.1:{self.port}\r\nHost: evil.example"}
        )
        self.assertEqual(status_of(twice), 403)
        self.assertEqual(self.voice.calls, [])

    def test_any_origin_header_is_refused(self):
        for origin in ("http://evil.example", "null", f"http://127.0.0.1:{self.port}"):
            self.assertEqual(status_of(self.request(headers={"Origin": origin})), 403)
        self.assertEqual(
            status_of(self.request("GET", "/health", headers={"Origin": "null"})), 403
        )
        self.assertEqual(self.voice.calls, [])

    def test_speak_needs_json_content_type(self):
        for content_type in ("text/plain", "application/x-www-form-urlencoded", None):
            response = self.request(headers={"Content-Type": content_type})
            self.assertEqual(status_of(response), 415, content_type)
        self.assertEqual(self.voice.calls, [])
        ok = self.request(headers={"Content-Type": "application/json; charset=utf-8"})
        self.assertEqual(status_of(ok), 200)

    def test_speak_needs_the_token(self):
        for token in (None, "", "wrong", self.token + "x"):
            self.assertEqual(
                status_of(self.request(headers={vs.TOKEN_HEADER: token})), 403
            )
        self.assertEqual(self.voice.calls, [])

    def wait_closed(self, sock: socket.socket, trickle: bytes, seconds: float) -> float:
        """Send `trickle` every 0.1 s until the server closes; return how long that took."""
        started = time.monotonic()
        while time.monotonic() - started < seconds:
            try:
                readable, _, _ = select.select([sock], [], [], 0.1)
                if readable and sock.recv(1024) == b"":
                    return time.monotonic() - started
                sock.sendall(trickle)
            except OSError:
                return time.monotonic() - started
        self.fail(f"connection still open after {seconds} s")

    def test_a_trickling_client_is_cut_off_at_the_deadline(self):
        old = vs.REQUEST_READ_SECONDS
        vs.REQUEST_READ_SECONDS = 0.6
        try:
            with self.connect() as sock:
                sock.sendall(
                    f"POST /speak HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\n".encode()
                )
                self.assertLess(self.wait_closed(sock, b"X-Pad: a\r\n", 5), 2.0)
            with self.connect() as sock:
                sock.sendall(
                    (
                        f"POST /speak HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\n"
                        f"Content-Type: application/json\r\n{vs.TOKEN_HEADER}: {self.token}\r\n"
                        "Content-Length: 1000\r\n\r\n"
                    ).encode()
                )
                self.assertLess(self.wait_closed(sock, b" ", 5), 2.0)
        finally:
            vs.REQUEST_READ_SECONDS = old
        self.assertEqual(self.voice.calls, [])

    def test_connections_beyond_the_cap_are_refused_at_once(self):
        holders = [self.connect() for _ in range(vs.MAX_CONNECTIONS)]
        try:
            with self.connect() as extra:
                started = time.monotonic()
                data = b""
                while chunk := extra.recv(4096):
                    data += chunk
                self.assertLess(time.monotonic() - started, 1.0)
            self.assertEqual(status_of(data), 503)
        finally:
            for sock in holders:
                sock.close()
        deadline = time.monotonic() + 3
        while True:
            response = self.request()
            if status_of(response) == 200 or time.monotonic() > deadline:
                break
            time.sleep(0.05)
        self.assertEqual(status_of(response), 200)

    def test_a_client_that_goes_away_stops_generation_and_frees_the_voice(self):
        self.voice.hold = 30.0
        body = b'{"text": "A long line."}'
        with self.connect() as sock:
            sock.sendall(
                (
                    f"POST /speak HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\n"
                    f"Content-Type: application/json\r\n{vs.TOKEN_HEADER}: {self.token}\r\n"
                    f"Content-Length: {len(body)}\r\n\r\n"
                ).encode()
                + body
            )
            while not self.voice.calls:
                time.sleep(0.01)
            time.sleep(0.2)
        closed = time.monotonic()
        self.assertTrue(self.voice.finished.wait(3))
        self.assertLess(time.monotonic() - closed, 1.0)
        self.assertIsNotNone(self.voice.cancelled_after)
        self.voice.hold = 0.0
        started = time.monotonic()
        self.assertEqual(status_of(self.request()), 200)
        self.assertLess(time.monotonic() - started, 1.0)

    def test_shutdown_follows_the_same_rules_then_stops_new_lines(self):
        refusals = [
            ({"Host": "evil.example"}, 403),
            ({"Origin": "http://evil.example"}, 403),
            ({"Content-Type": "text/plain"}, 415),
        ]
        if self.token:
            refusals.append(({vs.TOKEN_HEADER: "wrong"}, 403))
        for headers, expected in refusals:
            response = self.request(path="/shutdown", headers=headers, body=b"{}")
            self.assertEqual(status_of(response), expected, headers)
        self.assertFalse(self.state.stop_requested.is_set())
        self.assertEqual(status_of(self.request()), 200)
        response = self.request(path="/shutdown", body=b"")
        self.assertTrue(self.state.stop_requested.is_set())
        self.assertEqual(status_of(response), 200)
        self.assertIn(b'"stopping": true', response)
        self.assertEqual(status_of(self.request()), 503)
        self.assertEqual(len(self.voice.calls), 1)


class NoTokenHttpTests(HttpTests):
    token = None

    def test_speak_needs_the_token(self):
        response = self.request(headers={vs.TOKEN_HEADER: None})
        self.assertEqual(status_of(response), 200)


class RequestProblemTests(unittest.TestCase):
    def headers(self, **values):
        message = vs.Message()
        for name, value in values.items():
            message[name.replace("_", "-")] = value
        return message

    def test_get_needs_no_content_type_or_token(self):
        self.assertIsNone(
            vs.request_problem("GET", self.headers(Host="127.0.0.1:5"), 5, "t")
        )
        self.assertEqual(
            vs.request_problem("POST", self.headers(Host="127.0.0.1:5"), 5, None)[0],
            415,
        )


class ChunkVoice(vs.Voice):
    def __init__(self) -> None:
        super().__init__()
        self.generated: list[str] = []

    def _generate(self, text: str) -> np.ndarray:
        self.generated.append(text)
        return np.zeros(2400, dtype=np.float32)


LONG_TEXT = " ".join(
    f"Sentence {i} is long enough to pad the line out." for i in range(20)
)


class CancelTests(unittest.TestCase):
    def test_generation_stops_between_chunks_and_releases_the_gpu(self):
        voice = ChunkVoice()
        answers = iter([False, True])
        with self.assertRaises(vs.Cancelled):
            voice.synthesize(LONG_TEXT, cancelled=lambda: next(answers))
        self.assertEqual(len(voice.generated), 1)
        self.assertTrue(voice.gpu.acquire(blocking=False))
        voice.gpu.release()
        self.assertIsNone(voice._cancelled)

    def test_generation_runs_every_chunk_when_not_cancelled(self):
        voice = ChunkVoice()
        audio, stats = voice.synthesize(LONG_TEXT, cancelled=lambda: False)
        self.assertGreater(stats["chunks"], 1)
        self.assertEqual(len(voice.generated), stats["chunks"])
        self.assertGreater(len(audio), 44)

    def test_the_token_hook_aborts_a_forward_pass(self):
        import torch

        voice = vs.Voice()
        embedding = torch.nn.Embedding(8, 2)
        voice._install_cancel_hook(
            SimpleNamespace(t3=SimpleNamespace(speech_emb=embedding))
        )
        self.assertTrue(voice.stops_mid_chunk)
        embedding(torch.tensor([1]))  # no request running: nothing happens
        voice._cancelled = lambda: False
        embedding(torch.tensor([1]))
        voice._cancelled = lambda: True
        with self.assertRaises(vs.Cancelled):
            embedding(torch.tensor([1]))

    def test_a_model_without_the_hook_point_still_loads(self):
        voice = vs.Voice()
        voice._install_cancel_hook(SimpleNamespace())
        self.assertFalse(voice.stops_mid_chunk)

    def test_cancel_probe_polls_at_most_every_interval_and_latches(self):
        now = [0.0]
        answers = iter([False, True])
        calls = []

        def check():
            calls.append(now[0])
            return next(answers)

        probe = vs.CancelProbe(check, interval=0.05, clock=lambda: now[0])
        self.assertFalse(probe())
        now[0] = 0.01
        self.assertFalse(probe())
        now[0] = 0.06
        self.assertTrue(probe())
        now[0] = 1.0
        self.assertTrue(probe())
        self.assertEqual(calls, [0.0, 0.06])

    def test_client_gone_sees_a_close_but_not_pending_data(self):
        ours, theirs = socket.socketpair()
        try:
            self.assertFalse(vs.client_gone(ours))
            theirs.sendall(b"x")
            time.sleep(0.05)
            self.assertFalse(vs.client_gone(ours))
            ours.recv(1)
            theirs.close()
            deadline = time.monotonic() + 2
            while not vs.client_gone(ours) and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertTrue(vs.client_gone(ours))
        finally:
            ours.close()
            theirs.close()


class FakeModel:
    """Turbo's prepare_conditionals contract: replaces conds only once it has succeeded."""

    def __init__(self, fail: BaseException | None = None) -> None:
        self.conds = "built-in conds"
        self.prepared: list[str] = []
        self.fail = fail

    def prepare_conditionals(self, path, exaggeration=0.5, norm_loudness=True):
        self.prepared.append(path)
        if self.fail:
            raise self.fail
        self.conds = f"conds of {os.path.basename(path)}"


class VoiceFileTests(unittest.TestCase):
    def setUp(self) -> None:
        self.folder = tempfile.TemporaryDirectory()
        self.clip = os.path.join(self.folder.name, "narrator.wav")
        with open(self.clip, "wb") as out:
            out.write(vs.to_wav_bytes(np.zeros(240, dtype=np.float32)))

    def tearDown(self) -> None:
        self.folder.cleanup()

    def test_names(self):
        self.assertEqual(vs.voice_name(None), vs.BUILT_IN_VOICE)
        self.assertEqual(vs.voice_name(self.clip), "narrator")
        self.assertEqual(vs.voice_name("voices/My Voice.wav"), "My Voice")
        self.assertIsNone(vs.parse_args([]).voice)
        self.assertEqual(
            vs.parse_args(["--voice", "voices/narrator.wav"]).voice, "voices/narrator.wav"
        )

    def test_no_voice_keeps_the_built_in_one(self):
        voice, model = vs.Voice(), FakeModel()
        voice._use_voice(model)
        self.assertEqual((voice.voice, voice.requested_voice), ("built-in", "built-in"))
        self.assertEqual(model.prepared, [])

    def test_a_clip_is_prepared_once_and_named(self):
        voice, model = vs.Voice(self.clip), FakeModel()
        voice._use_voice(model)
        self.assertEqual(model.prepared, [self.clip])
        self.assertEqual(model.conds, "conds of narrator.wav")
        self.assertEqual((voice.voice, voice.requested_voice), ("narrator", "narrator"))

    def test_a_missing_or_bad_clip_falls_back_to_the_built_in_voice(self):
        for path, model in (
            (os.path.join(self.folder.name, "missing.wav"), FakeModel()),
            (
                self.clip,
                FakeModel(
                    AssertionError("Audio prompt must be longer than 5 seconds!")
                ),
            ),
            (self.clip, FakeModel(RuntimeError("bad file"))),
        ):
            voice = vs.Voice(path)
            with self.assertLogs("voice_server", "ERROR") as logs:
                voice._use_voice(model)
            self.assertEqual(model.conds, "built-in conds")
            self.assertEqual(voice.voice, "built-in")
            self.assertEqual(voice.requested_voice, vs.voice_name(path))
            self.assertIn(path, logs.output[0])
            self.assertNotIn("seconds", logs.output[0])


class ExitTests(unittest.TestCase):
    def test_idle_exit(self):
        state = vs.State(FakeVoice())
        state.last_activity -= 10
        self.assertEqual(vs.wait_for_exit(state, idle_limit=5, poll=0.01), "idle")

    def test_shutdown_waits_for_the_line_in_progress(self):
        state = vs.State(FakeVoice())
        state.touch(+1)
        threading.Timer(0.3, lambda: state.touch(-1)).start()
        state.stop_requested.set()
        started = time.monotonic()
        self.assertEqual(vs.wait_for_exit(state, idle_limit=60, poll=0.01), "shutdown")
        self.assertGreaterEqual(time.monotonic() - started, 0.25)
        state.touch(+1)
        started = time.monotonic()
        self.assertEqual(
            vs.wait_for_exit(state, idle_limit=60, poll=0.01, drain_limit=0.2),
            "shutdown",
        )
        self.assertLess(time.monotonic() - started, 1.0)


class TokenFileTests(unittest.TestCase):
    def test_write_replace_and_remove(self):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "sub", "server.token")
            first = vs.write_token_file(path)
            self.assertGreaterEqual(len(first), 40)
            second = vs.write_token_file(path)
            self.assertNotEqual(first, second)
            with open(path, encoding="ascii") as handle:
                self.assertEqual(handle.read(), second)
            vs.remove_token_file(path, first)
            self.assertTrue(os.path.exists(path))
            vs.remove_token_file(path, second)
            self.assertFalse(os.path.exists(path))
            vs.remove_token_file(path, second)
            self.assertEqual(os.listdir(os.path.join(folder, "sub")), [])

    def test_parse_args_token_file(self):
        self.assertIsNone(vs.parse_args([]).token_file)
        self.assertEqual(
            vs.parse_args(["--token-file", "x.token"]).token_file, "x.token"
        )


if __name__ == "__main__":
    unittest.main()
