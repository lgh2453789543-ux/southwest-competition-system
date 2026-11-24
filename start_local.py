"""Start the competition dashboard on this computer."""

import argparse
import json
import os
import socket
import sys
import threading
import time
from urllib.error import URLError
from urllib.request import urlopen
import webbrowser

HOST = "127.0.0.1"
PORT = 8000
URL = f"http://{HOST}:{PORT}/"


def open_when_ready(server):
    while not server.started and not server.should_exit:
        time.sleep(0.1)
    if server.started:
        webbrowser.open(URL, new=2)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()
    try:
        import uvicorn
    except ModuleNotFoundError:
        print("缺少运行依赖。请在项目目录执行 python -m pip install -r requirements.txt。")
        return 1

    os.environ.setdefault("APP_ENV", "development")
    with socket.socket() as listener:
        if sys.platform == "win32":
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        try:
            listener.bind((HOST, PORT))
        except OSError:
            try:
                with urlopen(URL + "api/config", timeout=2) as response:
                    existing = json.load(response)
            except (URLError, OSError, ValueError):
                existing = {}
            if isinstance(existing, dict) and existing.get("app") == "southwest-competition":
                print(f"赛事后台已启动：{URL}")
                if not args.no_browser:
                    webbrowser.open(URL, new=2)
                return 0
            print(f"端口 {PORT} 已被占用。请关闭占用它的程序，再启动赛事后台。")
            return 1

        print(f"赛事后台地址：{URL}  ·  保持此窗口打开，按 Ctrl+C 关闭。", flush=True)
        server = uvicorn.Server(uvicorn.Config("src.app:app", host=HOST, port=PORT))
        if not args.no_browser:
            threading.Thread(target=open_when_ready, args=(server,), daemon=True).start()
        server.run(sockets=[listener])
        return 0 if server.started else 1


if __name__ == "__main__":
    raise SystemExit(main())
