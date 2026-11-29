"""Local browser recorder launcher. Stop the server with Ctrl+C."""

import argparse
import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
import webbrowser
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from itertools import count
from pathlib import Path
from urllib.parse import unquote


RECORDER_PAGE = Path(__file__).with_name("recorder.html")
OUTPUT_DIR = Path.home() / "Downloads" / "AI Tab Recorder"
MAX_AUDIO_BYTES = 1024 * 1024 * 1024
MAX_UPLOAD_SECONDS = 30 * 60
MAX_TRANSCRIBE_SECONDS = 4 * 60 * 60


class InvalidRecording(ValueError):
    pass


def filename_part(value, max_units, *, retain_ending=False):
    if not isinstance(value, str):
        return ""
    text = unicodedata.normalize("NFKC", value)
    text = "".join(" " if unicodedata.category(ch).startswith("C") else ch for ch in text)
    text = re.sub(r'[<>:"/\\|?*]+', " ", text)
    text = " ".join(text.split()).strip(" .")
    # Windows counts UTF-16 units towards the filename limit.
    encoded = text.encode("utf-16-le")
    if len(encoded) > max_units * 2:
        if retain_ending:
            end_units = max_units // 3
            head = encoded[:(max_units - end_units - 1) * 2].decode("utf-16-le", errors="ignore")
            tail = encoded[-end_units * 2:].decode("utf-16-le", errors="ignore")
            text = head.rstrip() + "…" + tail.lstrip()
        else:
            text = encoded[:max_units * 2].decode("utf-16-le", errors="ignore").rstrip(" .")
    if re.match(r"^(CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|COM[0-9]|LPT[0-9]) *(?:\.|$)", text, re.I):
        text = "_" + text
    return text


def recording_stem(header):
    metadata = {}
    if header and len(header) <= 8192 and header.isascii():
        try:
            metadata = json.loads(unquote(header, errors="strict"))
        except (ValueError, RecursionError):
            pass
    if isinstance(metadata, dict):
        lesson = filename_part(metadata.get("lesson"), 72, retain_ending=True)
        if lesson:
            end = filename_part(metadata.get("endLesson"), 52, retain_ending=True)
            if end and metadata.get("endLesson") != metadata.get("lesson"):
                lesson = f"{filename_part(metadata.get('lesson'), 48, retain_ending=True)} through {end}"
            components = [filename_part(metadata.get("course"), 42), filename_part(metadata.get("section"), 36), lesson]
            return " - ".join(dict.fromkeys(p for p in components if p))
    return datetime.now().strftime("Lesson %Y-%m-%d %H-%M-%S")


def publish_recording(partial, stem):
    # Do not claim a stem already used by either half of an audio/transcript pair.
    for number in count(1):
        candidate = stem if number == 1 else f"{stem} ({number})"
        audio = partial.parent / (candidate + ".webm")
        if os.path.lexists(partial.parent / (candidate + ".txt")):
            continue
        try:
            if os.name == "nt":
                partial.rename(audio)
            else:
                os.link(partial, audio)
            return audio
        except FileExistsError:
            continue


def ebml_integer(stream, *, keep_marker=False):
    first = stream.read(1)
    if not first or first[0] == 0:
        raise InvalidRecording("Choose a WebM audio recording.")
    length = 9 - first[0].bit_length()
    tail = stream.read(length - 1)
    if len(tail) != length - 1:
        raise InvalidRecording("The WebM header is incomplete.")
    value = first[0] if keep_marker else first[0] ^ (1 << (8 - length))
    return int.from_bytes(bytes([value]) + tail, "big")


def check_webm_header(stream, file_size):
    # The Matroska demuxer also accepts other EBML documents. Require WebM's DocType.
    stream.seek(0)
    if stream.read(4) != b"\x1a\x45\xdf\xa3":
        raise InvalidRecording("Choose a WebM audio recording.")
    header_size = ebml_integer(stream)
    end = stream.tell() + header_size
    if header_size > 65536 or end > file_size:
        raise InvalidRecording("The WebM header is invalid.")
    while stream.tell() < end:
        tag = ebml_integer(stream, keep_marker=True)
        size = ebml_integer(stream)
        if stream.tell() + size > end:
            break
        if tag == 0x4282:
            if size == 4 and stream.read(4) == b"webm":
                return
            break
        stream.seek(size, os.SEEK_CUR)
    raise InvalidRecording("Choose a WebM audio recording.")


class LessonServer(ThreadingHTTPServer):
    daemon_threads = False  # server_close waits for uploads and transcriptions to finish.

    def __init__(self, output_dir=OUTPUT_DIR):
        super().__init__(("127.0.0.1", 0), LessonHandler)
        self.origin = f"http://127.0.0.1:{self.server_port}"
        self.token = secrets.token_urlsafe(32)
        self.output_dir = output_dir
        self.job_slot = threading.BoundedSemaphore(1)
        self.connections = threading.BoundedSemaphore(32)

    def process_request(self, request, client_address):
        if not self.connections.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.connections.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.connections.release()


class LessonHandler(BaseHTTPRequestHandler):
    timeout = 30

    def log_request(self, code="-", size="-"):
        self.log_message("%s %s", self.command, code)

    def respond(self, status, body, content_type):
        try:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("X-Frame-Options", "DENY")
            self.send_header("Referrer-Policy", "no-referrer")
            self.end_headers()
            self.wfile.write(body)
        except (ConnectionError, TimeoutError):
            # The lesson and transcript are saved even if the tab closes.
            pass

    def json(self, status, **fields):
        self.respond(status, json.dumps(fields).encode("utf-8"), "application/json; charset=utf-8")

    def local_host(self):
        return self.headers.get_all("Host") == [f"127.0.0.1:{self.server.server_port}"]

    def do_GET(self):
        if not self.local_host():
            self.json(403, error="Open the recorder using the address in the launcher.")
            return
        route = self.path.partition("?")[0]
        pages = {"/lesson": RECORDER_PAGE.with_name("website.html"), "/recorder.html": RECORDER_PAGE}
        if route not in pages:
            self.json(404, error="Page unavailable.")
            return
        try:
            page = pages[route].read_bytes()
        except OSError as error:
            self.json(500, error=f"Could not open the local page. {error}")
            return
        self.respond(200, page, "text/html; charset=utf-8")

    def do_POST(self):
        tokens = self.headers.get_all("X-Lesson-Token", [])
        if (not self.local_host() or self.headers.get_all("Origin") != [self.server.origin]
                or self.headers.get_all("X-Lesson-Recorder") != ["1"]
                or len(tokens) != 1 or not tokens[0].isascii()
                or not secrets.compare_digest(tokens[0], self.server.token)):
            self.json(403, error="Send recordings from the local recorder page.")
            return
        if self.path not in ("/lessons", "/transcribe"):
            self.json(404, error="Unknown recording endpoint.")
            return
        if len(self.headers.get_all("Content-Type", [])) != 1 or self.headers.get_content_type() != "audio/webm":
            self.json(415, error="Choose a WebM audio recording.")
            return
        lengths = self.headers.get_all("Content-Length", [])
        if (self.headers.get("Transfer-Encoding") or len(lengths) != 1
                or not lengths[0].isascii() or not lengths[0].isdigit()):
            self.json(411, error="A recording with a known byte length is required.")
            return
        if len(lengths[0]) > 10 or int(lengths[0]) > MAX_AUDIO_BYTES:
            self.json(413, error="The recording exceeds the 1 GiB limit.")
            return
        size = int(lengths[0])
        if not size:
            self.json(400, error="The recording is empty.")
            return
        self.process_lesson(size)

    def process_lesson(self, size):
        audio = None
        try:
            audio = self.receive_audio(size)
            print(f"Saved {audio}", flush=True)
            # Initialize the native speech runtime on the worker's main thread.
            # Publish each lesson immediately, even while the speech worker is busy.
            with self.server.job_slot:
                worker = subprocess.run(
                    [sys.executable, "-X", "utf8", str(RECORDER_PAGE.with_name("transcribe.py")), "--webm", str(audio)],
                    stdin=subprocess.DEVNULL, capture_output=True, encoding="utf-8", errors="replace",
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                    timeout=MAX_TRANSCRIBE_SECONDS,
                )
            if worker.returncode:
                raise RuntimeError(worker.stderr.strip().splitlines()[-1] if worker.stderr.strip()
                                   else "The speech worker stopped before saving a transcript.")
            transcript = Path(worker.stdout.strip()).resolve(strict=True)
            if (transcript.parent != audio.parent.resolve() or not transcript.is_file()
                    or not re.fullmatch(re.escape(audio.stem) + r"(?: \(\d+\))?\.txt", transcript.name)):
                raise RuntimeError("The speech worker returned an unexpected transcript path.")
            text = transcript.read_text(encoding="utf-8-sig")
            print(f"Saved {transcript}", flush=True)
        except InvalidRecording as error:
            self.json(415, error=str(error))
        except subprocess.TimeoutExpired:
            self.json(504, error="Local transcription reached its four-hour time limit.", audioPath=str(audio))
        except (TimeoutError, EOFError, ConnectionResetError) as error:
            if audio is None:
                self.json(400, error=f"Incomplete recording upload. {error}")
                return
            self.json(500, error=f"Could not finish transcription. {error}", audioPath=str(audio))
        except Exception as error:
            if audio is None:
                self.json(500, error=f"Could not save the recording. {error}")
            else:
                self.json(500, error=f"Could not finish transcription. {error}", audioPath=str(audio))
        else:
            self.json(200, audioPath=str(audio), textPath=str(transcript), text=text)

    def receive_audio(self, size):
        folder = self.server.output_dir
        folder.mkdir(parents=True, exist_ok=True)
        stem = recording_stem(self.headers.get("X-Lesson-Titles"))
        stream = tempfile.NamedTemporaryFile(dir=folder, prefix=".recording-", suffix=".part", delete=False)
        partial = Path(stream.name)
        try:
            with stream:
                deadline = time.monotonic() + MAX_UPLOAD_SECONDS
                remaining = size
                while remaining:
                    if time.monotonic() >= deadline:
                        raise TimeoutError("The upload exceeded thirty minutes.")
                    block = self.rfile.read1(min(remaining, 1024 * 1024))
                    if not block:
                        raise EOFError("The upload ended early.")
                    stream.write(block)
                    remaining -= len(block)
                check_webm_header(stream, size)
            return publish_recording(partial, stem)
        finally:
            partial.unlink(missing_ok=True)


def open_recorder(url):
    if os.name == "nt":
        for key in ("ProgramW6432", "ProgramFiles", "ProgramFiles(x86)", "LocalAppData"):
            folder = os.environ.get(key)
            if folder:
                chrome = Path(folder) / "Google" / "Chrome" / "Application" / "chrome.exe"
                if chrome.is_file():
                    try:
                        subprocess.Popen([str(chrome), url])
                        return True
                    except OSError:
                        continue
    return webbrowser.open_new_tab(url)


def chrome_owns_profile(profile):
    if os.name != "nt":
        return False
    import ctypes
    from ctypes import wintypes

    # Chrome names its message-only singleton window after the user data directory.
    find_window = ctypes.windll.user32.FindWindowExW
    find_window.argtypes = [wintypes.HWND, wintypes.HWND, wintypes.LPCWSTR, wintypes.LPCWSTR]
    find_window.restype = wintypes.HWND
    hwnd_message = wintypes.HWND(-3)
    return bool(find_window(hwnd_message, None, "Chrome_MessageWindow", str(profile.resolve())))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--no-browser", action="store_true", help="Only start the local server.")
    parser.add_argument("--port-file", type=Path, help="Write the listening port to this file.")
    parser.add_argument("--connection-file", type=Path, help="Write the private connection details for the controller.")
    parser.add_argument("--lesson-profile", type=Path, help="Check that Chrome has released this lesson profile.")
    parser.add_argument("--stop-on-stdin-close", action="store_true", help="Stop when the launcher closes its pipe.")
    args = parser.parse_args()
    if args.lesson_profile and chrome_owns_profile(args.lesson_profile):
        sys.exit("The dedicated lesson Chrome window is already open. Finish signing in, "
                 "close the dedicated window, then try again.")
    with LessonServer() as server:
        url = server.origin + "/recorder.html"
        private_url = url + "#key=" + server.token
        fallback = None
        if args.connection_file is not None:
            staged = tempfile.NamedTemporaryFile(mode="w", encoding="ascii", dir=args.connection_file.parent,
                                                  delete=False)
            staged_path = Path(staged.name)
            try:
                with staged:
                    json.dump({"port": server.server_port, "token": server.token}, staged)
                staged_path.replace(args.connection_file)
            finally:
                staged_path.unlink(missing_ok=True)
        if args.port_file is not None:
            args.port_file.write_text(str(server.server_port), encoding="ascii")
        if args.stop_on_stdin_close:
            def watch_launcher():
                # Do not hold BufferedReader's lock while libraries inspect stdin.
                while os.read(sys.stdin.fileno(), 1024):
                    pass
                server.shutdown()
            threading.Thread(target=watch_launcher, daemon=True).start()
        print("Keep this recorder window open. Press Ctrl+C to close.", flush=True)
        try:
            if not args.no_browser:
                if not open_recorder(private_url):
                    with tempfile.NamedTemporaryFile(mode="w", suffix=".url", prefix="Lesson recorder ",
                                                     encoding="ascii", delete=False) as shortcut:
                        fallback = Path(shortcut.name)
                        shortcut.write("[InternetShortcut]\nURL=" + private_url + "\n")
                    print(f"Open this temporary shortcut to start the recorder: {fallback}", flush=True)
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            if fallback:
                fallback.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
