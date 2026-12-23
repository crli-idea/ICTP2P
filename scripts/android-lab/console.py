"""Local-only ADB screen viewer for the isolated Android lab."""
import json
import subprocess
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock

view = Path(__file__).with_name("index.html")
hosts = {"localhost:18007", "127.0.0.1:18007"}
capture = Lock()


def emulator(*args):
    result = subprocess.check_output(
        ["adb", "-s", "emulator-5554", "emu", *map(str,args)], timeout=10, stderr=subprocess.DEVNULL
    )
    if b"OK" not in result:
        raise RuntimeError("Emulator rejected command")


def touch(points):
    x,y = points[:2]
    emulator("event","mouse",x,y,0,1)
    try:
        if len(points)==4:
            for i in range(1,7):
                px=x+(points[2]-x)*i//6
                py=y+(points[3]-y)*i//6
                emulator("event","mouse",px,py,0,1)
                time.sleep(.04)
    finally:
        emulator("event","mouse",*points[-2:],0,0)


class Panel(BaseHTTPRequestHandler):
    def reply(self, code, data=b"", mime="text/plain"):
        self.send_response(code)
        self.send_header("Content-Type", mime)
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.headers.get("Host") not in hosts:
            return self.reply(403)
        if self.path == "/":
            return self.reply(200, view.read_bytes(), "text/html; charset=utf-8")
        if self.path != "/screen":
            return self.reply(404)
        try:
            with capture, TemporaryDirectory() as directory:
                emulator("screenrecord","screenshot",directory)
                image = next(Path(directory).glob("*.png")).read_bytes()
            if image.startswith(b"\x89PNG\r\n\x1a\n"):
                return self.reply(200, image, "image/png")
        except (subprocess.SubprocessError, RuntimeError, StopIteration, OSError):
            pass
        self.reply(503)

    def do_POST(self):
        host = self.headers.get("Host")
        if (host not in hosts or self.headers.get("Origin") != "http://" + host
                or self.path != "/input" or self.headers.get("Content-Type") != "application/json"):
            return self.reply(403)
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 128:
                return self.reply(400)
            action = json.loads(self.rfile.read(length))
            if isinstance(action, str) and action in ("HOME", "BACK", "APP_SWITCH", "WAKEUP"):
                subprocess.run(["adb", "-s", "emulator-5554", "shell", "input", "keyevent",
                                "KEYCODE_" + action], timeout=20, check=True)
            elif (isinstance(action, list) and len(action) in (2, 4)
                  and all(type(i) is int and 0 <= i < 4096 for i in action)):
                touch(action)
            else:
                return self.reply(400)
        except ValueError:
            return self.reply(400)
        except (subprocess.SubprocessError,RuntimeError):
            return self.reply(503)
        self.reply(204)

    def log_message(self, *args):
        pass


ThreadingHTTPServer(("0.0.0.0", 18007), Panel).serve_forever()
