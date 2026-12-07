#!/usr/bin/env python3
"""장보기 앱 브라우저 점검. 개발 전용 — 앱은 이 파일을 로드하지 않는다.

    python3 -B tools/check_browser.py

빈 포트에 정적 서버를 띄우고, 새 프로필의 headless Chromium을 CDP로 조종해
추가·체크·정렬·검색·편집·삭제·되돌리기·새로고침 후 유지·localStorage 이전 데이터 옮기기를 확인한다.
새 프로필이라 앱이 익명 계정을 새로 만들고, RLS 때문에 그 계정의 행만 보고 고친다 — 다른 사람의
목록은 건드리지 않는다. 끝나면 이 계정의 행을 지운다(익명 계정 자체는 Supabase에 남는다).
익명 로그인·사용자별 분리·토큰 갱신도 점검한다. config.js가 있어야 한다. 표준 라이브러리만 쓴다.
스크린샷과 임시 프로필은 저장소 밖(임시 폴더)에 쓴다. 실패가 하나라도 있으면 종료 코드 1.
"""

from __future__ import annotations

import base64
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WORK = Path(tempfile.gettempdir()) / "std07-browser-check"
DEVNULL = subprocess.DEVNULL


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_http(url: str, timeout: float = 15) -> None:
    end = time.time() + timeout
    while time.time() < end:
        try:
            urllib.request.urlopen(url, timeout=1).read()
            return
        except Exception:
            time.sleep(0.2)
    raise RuntimeError(f"응답 없음: {url}")


def stop(proc) -> None:
    if proc and proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(5)
        except subprocess.TimeoutExpired:
            proc.kill()


class WS:
    """CDP에 필요한 만큼만 구현한 웹소켓 클라이언트."""

    def __init__(self, url: str):
        hostport, path = url.split("://", 1)[1].split("/", 1)
        host, port = hostport.split(":")
        self.sock = socket.create_connection((host, int(port)))
        key = base64.b64encode(os.urandom(16)).decode()
        self.sock.sendall((f"GET /{path} HTTP/1.1\r\nHost: {hostport}\r\nUpgrade: websocket\r\n"
                           f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            buf += self.sock.recv(4096)
        head, self.pending = buf.split(b"\r\n\r\n", 1)
        if b" 101 " not in head.split(b"\r\n")[0]:
            raise RuntimeError(head)

    def _read(self, n: int) -> bytes:
        while len(self.pending) < n:
            chunk = self.sock.recv(1 << 20)
            if not chunk:
                raise ConnectionError("websocket closed")
            self.pending += chunk
        out, self.pending = self.pending[:n], self.pending[n:]
        return out

    def send(self, text: str) -> None:
        data = text.encode()
        hdr = bytearray([0x81])
        n = len(data)
        if n < 126:
            hdr.append(0x80 | n)
        elif n < 65536:
            hdr.append(0x80 | 126); hdr += struct.pack(">H", n)
        else:
            hdr.append(0x80 | 127); hdr += struct.pack(">Q", n)
        mask = os.urandom(4)
        self.sock.sendall(bytes(hdr) + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def recv(self) -> str:
        msg = b""
        while True:
            b1, b2 = self._read(2)
            fin, op, n = b1 & 0x80, b1 & 0x0F, b2 & 0x7F
            if n == 126:
                n = struct.unpack(">H", self._read(2))[0]
            elif n == 127:
                n = struct.unpack(">Q", self._read(8))[0]
            payload = self._read(n)
            if op == 0x8:
                raise ConnectionError("websocket close frame")
            if op in (0x9, 0xA):
                continue
            msg += payload
            if fin:
                return msg.decode("utf-8")


class Browser:
    def __init__(self):
        self.profile = WORK / "chrome-profile"
        self.proc = None
        self.ws: WS | None = None
        self.id = 0
        self.events: list[dict] = []

    def launch(self) -> "Browser":
        binary = next((shutil.which(n) for n in (os.environ.get("CHROMIUM"), "chromium", "chromium-browser", "google-chrome")
                       if n and shutil.which(n)), None)
        if not binary:
            raise SystemExit("Chromium을 찾지 못했습니다. CHROMIUM=<경로> 로 지정하세요.")
        shutil.rmtree(self.profile, ignore_errors=True)
        self.profile.mkdir(parents=True)
        port = free_port()
        self.proc = subprocess.Popen(
            [binary, "--headless=new", f"--remote-debugging-port={port}", f"--user-data-dir={self.profile}",
             "--no-first-run", "--no-default-browser-check", "--disable-gpu", "about:blank"],
            stdout=DEVNULL, stderr=DEVNULL)
        page = None
        for _ in range(150):
            try:
                targets = json.load(urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=1))
                page = next((t for t in targets if t["type"] == "page"), None)
                if page:
                    break
            except Exception:
                pass
            time.sleep(0.2)
        if not page:
            raise RuntimeError("Chromium 페이지에 연결하지 못했습니다")
        self.ws = WS(page["webSocketDebuggerUrl"])
        for dom in ("Page", "Runtime", "Log"):
            self.call(f"{dom}.enable")
        return self

    def call(self, method: str, **params):
        self.id += 1
        my = self.id
        self.ws.send(json.dumps({"id": my, "method": method, "params": params}))
        while True:
            m = json.loads(self.ws.recv())
            if m.get("id") == my:
                if "error" in m:
                    raise RuntimeError(f"{method}: {m['error']}")
                return m.get("result", {})
            if "method" in m:
                self.events.append(m)

    def js(self, expr: str):
        r = self.call("Runtime.evaluate", expression=expr, returnByValue=True, awaitPromise=True)
        if "exceptionDetails" in r:
            d = r["exceptionDetails"]
            raise RuntimeError(f"JS 오류: {d.get('text')} {d.get('exception', {}).get('description')}")
        return r["result"].get("value")

    def wait(self, expr: str, timeout: float = 5.0):
        end = time.time() + timeout
        while time.time() < end:
            v = self.js(expr)
            if v:
                return v
            time.sleep(0.1)
        return self.js(expr)

    def goto(self, url: str) -> None:
        self.call("Page.navigate", url=url)
        self.wait("document.readyState === 'complete' && !!document.querySelector('#list')", 10)

    def reload(self) -> None:
        self.js("window.__old = true")
        self.call("Page.reload", ignoreCache=True)
        self.wait("!window.__old && document.readyState === 'complete'", 10)

    def viewport(self, width: int, height: int = 900, dark: bool = False) -> None:
        self.call("Emulation.setDeviceMetricsOverride", width=width, height=height, deviceScaleFactor=1, mobile=False)
        self.call("Emulation.setEmulatedMedia", features=[{"name": "prefers-color-scheme", "value": "dark" if dark else "light"}])

    def key(self, key: str, code: str, vk: int, text: str | None = None) -> None:
        extra = {"text": text} if text else {}
        self.call("Input.dispatchKeyEvent", type="keyDown", key=key, code=code, windowsVirtualKeyCode=vk, **extra)
        self.call("Input.dispatchKeyEvent", type="keyUp", key=key, code=code, windowsVirtualKeyCode=vk)

    def mouse_click(self, selector_js: str) -> None:
        """진짜 마우스 누름·뗌을 보낸다. element.click()과 달리 포커스 이동(blur)이 누름과 뗌 사이에 일어난다."""
        x, y = self.js(f"(() => {{ const r = ({selector_js}).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; }})()")
        self.call("Input.dispatchMouseEvent", type="mouseMoved", x=x, y=y)
        self.call("Input.dispatchMouseEvent", type="mousePressed", x=x, y=y, button="left", clickCount=1)
        self.call("Input.dispatchMouseEvent", type="mouseReleased", x=x, y=y, button="left", clickCount=1)
        time.sleep(0.1)

    def shot(self, name: str) -> Path:
        data = self.call("Page.captureScreenshot", format="png", captureBeyondViewport=True)["data"]
        p = WORK / name
        p.write_bytes(base64.b64decode(data))
        return p

    def errors(self) -> list[str]:
        out = []
        for e in self.events:
            if e["method"] == "Runtime.exceptionThrown":
                d = e["params"]["exceptionDetails"]
                out.append(d.get("exception", {}).get("description") or d.get("text", ""))
            elif e["method"] == "Log.entryAdded" and e["params"]["entry"]["level"] == "error":
                out.append(e["params"]["entry"].get("text", ""))
            elif e["method"] == "Runtime.consoleAPICalled" and e["params"]["type"] == "error":
                out.append(" ".join(str(a.get("value", a.get("description", ""))) for a in e["params"]["args"]))
        return out

    def close(self) -> None:
        stop(self.proc)


# 페이지 안에서 쓰는 도우미. DB 요청은 앱과 같은 익명 세션(localStorage)으로 보낸다.
HELPERS = """
window.T = {
  add(name, price = '', qty = '1') {
    const f = document.querySelector('#add-form');
    document.querySelector('#new-name').value = name;
    document.querySelector('#new-price').value = price;
    document.querySelector('#new-qty').value = qty;
    f.requestSubmit();
  },
  names() { return [...document.querySelectorAll('#list .item .name')].map(b => b.textContent); },
  li(name) { return [...document.querySelectorAll('#list .item')].find(li => li.querySelector('.name')?.textContent === name); },
  sort(v) { const s = document.querySelector('#sort'); s.value = v; s.dispatchEvent(new Event('change')); },
  search(v) { const s = document.querySelector('#search'); s.value = v; s.dispatchEvent(new Event('input')); },
  idle() { return document.body.dataset.loaded === 'true' && document.body.dataset.pending === '0'; },
  auth() { return JSON.parse(localStorage.getItem('std07.auth.v1')); },
  async rest(method, q = '') {
    const c = window.STD07_SUPABASE;
    const headers = { apikey: c.key, Authorization: `Bearer ${T.auth().access_token}` };
    const r = await window.__realFetch(`${c.url}/rest/v1/shopping_items${q}`, { method, headers, cache: 'no-store' });
    return r.status === 204 ? null : r.json();
  },
  // 로그인 없이 publishable 키만으로 읽어 본다.
  async anonRead() {
    const c = window.STD07_SUPABASE;
    const r = await window.__realFetch(`${c.url}/rest/v1/shopping_items?select=*`, { headers: { apikey: c.key }, cache: 'no-store' });
    let rows = null; try { rows = await r.json(); } catch {}
    return { status: r.status, rows };
  },
  patchAuth(fields) { localStorage.setItem('std07.auth.v1', JSON.stringify(Object.assign(T.auth(), fields))); return true; },
  db() { return T.rest('GET', '?select=id,name,price,qty,checked&order=id'); },
  clear() { return T.rest('DELETE', '?id=gt.0'); },
  // 연결이 끊긴 상황을 흉내 낸다: T.offline = true 이면 앱의 fetch가 실패한다.
  offline: false,
};
if (!window.__realFetch) {
  window.__realFetch = window.fetch;
  window.fetch = (...a) => T.offline ? Promise.reject(new TypeError('Failed to fetch (점검용 끊김)')) : window.__realFetch(...a);
}
true
"""


def main() -> int:
    WORK.mkdir(parents=True, exist_ok=True)
    results: list[tuple[bool, str, str]] = []

    def check(name: str, ok, evidence) -> None:
        results.append((bool(ok), name, str(evidence)))

    if not (ROOT / "config.js").exists():
        raise SystemExit("config.js가 없습니다. config.example.js를 복사해 Supabase 주소·키를 넣어 주세요.")

    port = free_port()
    server = subprocess.Popen([sys.executable, "-m", "http.server", str(port), "--bind", "127.0.0.1"],
                              cwd=ROOT, stdout=DEVNULL, stderr=DEVNULL)
    b = Browser()
    url = f"http://127.0.0.1:{port}/"

    def settle(cond: str = "true", timeout: float = 10) -> None:
        """DB 쓰기가 끝나고 화면이 다시 그려질 때까지 기다린다."""
        b.wait(f"T.idle() && ({cond})", timeout)
        time.sleep(0.15)

    def fresh(load_helpers: bool = True) -> None:
        b.reload()
        b.js(HELPERS)
        settle()

    try:
        wait_http(f"http://127.0.0.1:{port}/")
        b.launch()
        b.viewport(1000)
        b.goto(url)
        b.js(HELPERS)
        b.wait("document.body.dataset.loaded === 'true' || !document.querySelector('#retry').hidden", 15)
        if not b.js("T.auth()"):
            raise SystemExit("익명 로그인 세션이 만들어지지 않았습니다: "
                             + b.js("document.querySelector('#status-msg').textContent"))
        settle()
        b.js("T.clear()")
        fresh()

        check("처음엔 빈 목록 안내", b.js("!document.querySelector('#empty').hidden && T.names().length === 0"), b.js("T.names()"))
        me = b.js("T.auth()") or {}
        who = b.js("document.querySelector('#who').textContent")
        check("처음 열면 익명 계정이 생기고 ID를 보여 줌", bool(me.get("user_id")) and me["user_id"][:8] in who, who)
        anon = b.js("T.anonRead()")
        check("로그인 없이 키만으로는 목록을 못 읽음", anon["status"] != 200 or anon["rows"] == [], anon)

        b.js("T.add('우유', '3,200', '2'); T.add('계란', '6900원'); T.add('바나나', ''); T.add('Apple', '₩1500'); T.add('감자', '4500', '3')")
        check("입력칸 바로 비움·포커스 복귀",
              b.js("document.querySelector('#new-name').value === '' && document.activeElement.id === 'new-name' && document.querySelector('#new-qty').value === '1'"),
              b.js("document.activeElement.id"))
        settle("T.names().length === 5")
        names = b.js("T.names()")
        check("연달아 추가 → 추가한 순으로 표시", names == ["우유", "계란", "바나나", "Apple", "감자"], names)
        rows = b.js("T.db()")
        check("DB에 저장 + 가격 표기 해석(3,200 / 6900원 / ₩1500)",
              [(r["name"], r["price"], r["qty"]) for r in rows]
              == [("우유", 3200, 2), ("계란", 6900, 1), ("바나나", None, 1), ("Apple", 1500, 1), ("감자", 4500, 3)], rows)

        # 사용자별 분리: 세션을 치우고 열면 새 익명 계정 → 빈 목록. 원래 세션을 돌려놓으면 내 목록.
        saved = b.js("localStorage.getItem('std07.auth.v1')")
        b.js("localStorage.removeItem('std07.auth.v1'); true")
        fresh()
        other = (b.js("T.auth()") or {}).get("user_id")
        check("다른 사용자(새 익명 계정)에게는 내 목록이 안 보임",
              other and other != me["user_id"] and b.js("T.names()") == [] and b.js("T.db()") == [], [other, b.js("T.names()")])
        b.js(f"localStorage.setItem('std07.auth.v1', {json.dumps(saved)}); true")
        fresh()
        check("원래 세션으로 돌아오면 내 목록", len(b.js("T.names()")) == 5, b.js("T.names()"))

        old_token = b.js("T.auth().access_token")
        b.js("T.patchAuth({ expires_at: 0 })")
        fresh()
        a = b.js("T.auth()")
        check("만료된 토큰은 갱신해서 같은 계정으로 계속", a["user_id"] == me["user_id"] and a["access_token"] != old_token
              and len(b.js("T.names()")) == 5, [a["user_id"][:8], b.js("T.names()")])
        b.js("T.patchAuth({ access_token: 'broken.token.value' })")
        fresh()
        a = b.js("T.auth()")
        check("거절된 토큰(401)은 갱신 뒤 다시 보냄", a["user_id"] == me["user_id"] and a["access_token"] != "broken.token.value"
              and len(b.js("T.names()")) == 5, [a["user_id"][:8], b.js("T.names()")])

        b.js("T.add('   ')")
        check("빈 이름은 막고 안내", b.js("!document.querySelector('#form-error').hidden && T.names().length === 5"),
              b.js("document.querySelector('#form-error').textContent"))
        b.js("T.add('두부', '천원')")
        check("숫자 아닌 가격은 막고 안내", b.js("T.names().length === 5 && document.querySelector('#form-error').textContent.includes('가격')"),
              b.js("document.querySelector('#form-error').textContent"))
        b.js("T.add('두부', '1200')")
        settle("T.names().length === 6")
        check("정상 입력 후 오류 문구 사라짐", b.js("document.querySelector('#form-error').hidden && T.names().length === 6"), b.js("T.names()"))

        summary = b.js("document.querySelector('#summary').textContent")
        # 3200*2 + 6900 + 1500 + 4500*3 + 1200 = 29500, 바나나 가격 미정
        check("요약: 담은 수·남은 금액·가격 미정", "0/6 담음" in summary and "29,500원" in summary and "가격 미정 1개" in summary, summary)

        b.js("T.sort('name')")
        names = b.js("T.names()")
        check("가나다순", names[:5] == ["감자", "계란", "두부", "바나나", "우유"], names)
        b.js("T.sort('priceAsc')")
        names = b.js("T.names()")
        check("가격 낮은 순(미정은 맨 뒤)", names == ["두부", "Apple", "우유", "감자", "계란", "바나나"], names)
        b.js("T.sort('priceDesc')")
        names = b.js("T.names()")
        check("가격 높은 순(미정은 맨 뒤)", names == ["계란", "감자", "우유", "Apple", "두부", "바나나"], names)

        b.js("T.search('바')")
        check("검색: 이름으로 거르기", b.js("T.names()") == ["바나나"], b.js("T.names()"))
        b.js("T.search('APP')")
        check("검색: 대소문자 무시", b.js("T.names()") == ["Apple"], b.js("T.names()"))
        b.js("T.search('없는것')")
        check("검색: 맞는 품목 없음 안내", b.js("T.names().length === 0 && !document.querySelector('#no-match').hidden && document.querySelector('#empty').hidden"),
              b.js("document.querySelector('#no-match').textContent"))
        b.js("T.search('')")
        check("검색어 지우면 전체", len(b.js("T.names()")) == 6, b.js("T.names()"))

        b.js("T.li('계란').querySelector('.check').click()")
        names = b.js("T.names()")
        check("체크 → 줄긋기 + 아래로", names[-1] == "계란" and b.js("T.li('계란').classList.contains('done')"), names)
        settle()
        check("체크가 DB에 저장", b.js("T.db().then(r => r.find(i => i.name === '계란').checked)") is True, "checked")
        summary = b.js("document.querySelector('#summary').textContent")
        check("체크하면 남은 금액에서 빠짐", "1/6 담음" in summary and "22,600원" in summary, summary)
        b.js("const c = document.querySelector('#checked-last'); c.click()")
        check("'체크한 항목 아래로' 끄면 정렬대로", b.js("T.names()[0]") == "계란", b.js("T.names()"))
        b.js("document.querySelector('#checked-last').click()")

        # 제자리 편집: 가격 버튼 → 입력칸 → 값 입력 → Enter
        b.js("T.li('바나나').querySelector('.price').click()")
        b.wait("document.activeElement.classList.contains('edit-input')")
        b.call("Input.insertText", text="2,500")
        b.key("Enter", "Enter", 13)
        check("가격 편집(Enter 저장) 후 다시 정렬", b.js("T.names()[2]") == "바나나", b.js("T.names()"))
        settle()
        check("편집한 가격이 DB에 저장", b.js("T.db().then(r => r.find(i => i.name === '바나나').price)") == 2500, "price")

        b.js("T.li('두부').querySelector('.name').click()")
        b.wait("document.activeElement.classList.contains('edit-input')")
        b.call("Input.insertText", text="순두부")
        b.key("Escape", "Escape", 27)
        check("편집 중 Esc는 취소", "두부" in b.js("T.names()") and "순두부" not in b.js("T.names()"), b.js("T.names()"))

        b.js("T.li('감자').querySelector('.qty').click()")
        b.wait("document.activeElement.classList.contains('edit-input')")
        b.call("Input.insertText", text="abc")
        b.js("document.activeElement.blur()")
        settle()
        check("잘못된 수량은 바꾸지 않고 알림", b.js("T.db().then(r => r.find(i => i.name === '감자').qty)") == 3
              and not b.js("document.querySelector('#toast').hidden"), b.js("document.querySelector('#toast-msg').textContent"))

        b.js("T.li('감자').querySelector('.name').click()")
        b.wait("document.activeElement.classList.contains('edit-input')")
        b.call("Input.insertText", text="햇감자")
        b.key("Enter", "Enter", 13)
        settle()
        check("이름 편집이 DB에 저장", "햇감자" in [r["name"] for r in b.js("T.db()")], b.js("T.names()"))

        b.js("T.li('우유').querySelector('.delete').click()")
        check("삭제 + 되돌리기 알림", "우유" not in b.js("T.names()") and b.js("!document.querySelector('#toast-undo').hidden"),
              b.js("document.querySelector('#toast-msg').textContent"))
        settle()
        check("삭제가 DB에 반영", "우유" not in [r["name"] for r in b.js("T.db()")], b.js("T.db()"))
        b.js("document.querySelector('#toast-undo').click()")
        settle()
        check("되돌리기 → 원래 자리로(DB에서도 같은 id)", [r["name"] for r in b.js("T.db()")][0] == "우유", b.js("T.db()"))

        # ── 2026-11-27 Playwright 테스트에서 잡은 버그의 회귀 점검 ──
        focus_item = "document.activeElement.closest('.item')?.querySelector('.name')?.textContent ?? document.activeElement.tagName"
        b.js("T.li('바나나').querySelector('.check').focus()")
        b.key(" ", "Space", 32, text=" ")
        check("Space로 체크한 뒤 포커스가 그 항목에 남음", b.js(focus_item) == "바나나" and b.js("T.li('바나나').querySelector('.check').checked"),
              b.js(focus_item))
        b.key(" ", "Space", 32, text=" ")
        check("이어서 Space → 체크 해제", not b.js("T.li('바나나').querySelector('.check').checked"), "checked")
        settle()

        b.js("T.li('두부').querySelector('.name').click()")
        b.wait("document.activeElement.classList.contains('edit-input')")
        b.key("Enter", "Enter", 13)
        check("편집을 Enter로 마친 뒤 포커스가 그 칸의 버튼으로", b.js(focus_item) == "두부"
              and b.js("document.activeElement.dataset.action") == "edit-name", b.js(focus_item))

        # 앞 점검이 실패해 체크된 채로 남았으면 이 점검이 거짓 통과하므로, 먼저 해제 상태로 맞춘다.
        b.js("{ const c = T.li('바나나').querySelector('.check'); if (c.checked) c.click(); } true")
        settle()
        b.js("T.li('우유').querySelector('.name').click()")
        b.wait("document.activeElement.classList.contains('edit-input')")
        before = b.js("T.li('바나나').querySelector('.check').checked")
        b.mouse_click("T.li('바나나').querySelector('.check')")
        settle()
        after = b.js("T.db().then(r => r.find(i => i.name === '바나나').checked)")
        check("편집 중 다른 항목 체크박스를 한 번 눌러 체크", before is False and after is True, {"전": before, "후": after})
        b.mouse_click("T.li('바나나').querySelector('.check')")
        settle()

        order = [r["name"] for r in b.js("T.db()")]
        b.js("T.li('바나나').querySelector('.delete').click(); T.li('햇감자').querySelector('.delete').click()")
        msg = b.js("document.querySelector('#toast-msg').textContent")
        settle()
        b.js("document.querySelector('#toast-undo').click()")
        settle()
        check("연달아 2개 지운 뒤 되돌리기 → 둘 다 원래 자리로", [r["name"] for r in b.js("T.db()")] == order and "2개" in msg,
              [msg, b.js("T.db()")])

        b.js("T.li('Apple').querySelector('.check').click()")
        settle()
        b.js("document.querySelector('#clear-checked').click()")
        names = b.js("T.names()")
        check("체크한 항목 한꺼번에 지우기", "계란" not in names and "Apple" not in names and len(names) == 4, names)
        check("다 지우면 버튼 비활성", b.js("document.querySelector('#clear-checked').disabled"), "disabled")
        settle()

        before_rows = b.js("T.db()")
        before_names = b.js("T.names()")
        fresh()
        check("새로고침해도 DB 목록·정렬 유지", b.js("T.names()") == before_names and len(before_rows) == 4
              and b.js("document.querySelector('#sort').value") == "priceDesc", [before_names, b.js("T.names()")])

        b.js("T.add('<img src=x onerror=window.__xss=1>', '100')")
        settle("T.names().length === 5")
        check("이름의 HTML은 글자로만 표시", not b.js("!!window.__xss") and b.js("!document.querySelector('#list img')"), "img 태그 없음")

        # 연결이 끊겼을 때: 화면은 바로 바뀌지만 저장 실패를 알리고, 다시 연결되면 DB 목록으로 맞춘다.
        b.js("T.offline = true; T.li('두부').querySelector('.check').click()")
        b.wait("document.querySelector('#toast-msg').textContent.includes('저장하지 못했습니다')", 10)
        b.wait("!document.querySelector('#retry').hidden", 10)
        check("연결 끊김 → 저장 실패 알림·다시 시도 버튼", b.js("!document.querySelector('#retry').hidden"),
              [b.js("document.querySelector('#toast-msg').textContent"), b.js("document.querySelector('#status').textContent")])
        b.js("T.offline = false; document.querySelector('#retry').click()")
        # 다시 시도 버튼은 누르자마자 숨으므로, DB 목록이 실제로 다시 그려질 때(체크 해제)까지 기다린다.
        settle("document.querySelector('#retry').hidden && !T.li('두부')?.querySelector('.check').checked")
        check("다시 시도 → DB 목록으로 복구(체크 안 된 상태)", not b.js("T.li('두부').querySelector('.check').checked")
              and len(b.js("T.names()")) == 5, b.js("T.names()"))

        # 예전 버전이 localStorage에 남긴 목록 → 처음 열 때 DB로 옮긴다
        old = {"items": [{"id": 7, "name": "옛 품목 B", "price": 500, "qty": 1, "checked": True},
                         {"id": 3, "name": "옛 품목 A", "price": None, "qty": 2, "checked": False},
                         {"id": 9, "name": "", "price": 1}],
               "sort": "name", "checkedLast": True, "nextId": 10}
        b.js(f"localStorage.removeItem('std07.prefs.v2'); localStorage.setItem('std07.shopping.v1', {json.dumps(json.dumps(old, ensure_ascii=False))}); true")
        fresh()
        rows = b.js("T.db()")
        moved = [(r["name"], r["price"], r["qty"], r["checked"]) for r in rows][-2:]
        check("localStorage의 이전 목록을 DB로 옮김(옛 순서·체크 유지, 이상한 값은 버림)",
              moved == [("옛 품목 A", None, 2, False), ("옛 품목 B", 500, 1, True)] and len(rows) == 7, rows)
        check("옮긴 뒤 원본은 백업 키로, 정렬 설정도 이어받음",
              b.js("localStorage.getItem('std07.shopping.v1') === null && !!localStorage.getItem('std07.shopping.v1.migrated')")
              and b.js("document.querySelector('#sort').value") == "name", b.js("Object.keys(localStorage)"))
        fresh()
        check("다시 열어도 두 번 옮기지 않음", len(b.js("T.db()")) == 7, len(b.js("T.db()")))

        b.js("localStorage.setItem('std07.prefs.v2', '{망가진 json'); true")
        fresh()
        check("설정값이 깨져도 기본 정렬로 목록 표시", b.js("document.querySelector('#sort').value") == "added" and len(b.js("T.names()")) == 7,
              b.js("T.names()"))

        # 목록을 받기 전에 추가해도 들어가고, 늦게 온 목록 응답이 그 항목을 지우지 않는다.
        b.reload()
        b.js(HELPERS)
        b.js("T.add('빵', '2000')")
        settle("T.names().includes('빵')")
        time.sleep(1)
        check("불러오는 중에 추가해도 저장·표시", "빵" in b.js("T.names()") and "빵" in [r["name"] for r in b.js("T.db()")]
              and len(b.js("T.names()")) == 8, b.js("T.names()"))

        # 화면 모양: 데스크톱 라이트·모바일 다크
        b.js("['양파','대파 한 단','삼겹살'].forEach((n,i) => T.add(n, String((i+1)*2300), String(i%2+1))); true")
        settle("T.names().length === 11")
        b.js("T.li('양파').querySelector('.check').click()")
        settle()
        b.js("window.scrollTo(0,0)")
        b.viewport(1000, 700)
        shots = [b.shot("desktop-light.png")]
        b.viewport(390, 760, dark=True)
        overflow = b.js("document.documentElement.scrollWidth > window.innerWidth")
        check("모바일 폭(390px)에서 가로 넘침 없음", not overflow, f"scrollWidth={b.js('document.documentElement.scrollWidth')}")
        shots.append(b.shot("mobile-dark.png"))

        # 401 두 번은 일부러 만든 것이다: '로그인 없이 읽기'(막혀야 정상)와 '거절된 토큰' 시험(갱신 전 첫 요청).
        # 브라우저가 실패한 요청을 콘솔 오류로 찍으므로 이 둘만 빼고 본다.
        errs = b.errors()
        expected = [e for e in errs if "status of 401" in e]
        others = [e for e in errs if "status of 401" not in e]
        check("콘솔 오류·예외 없음(일부러 만든 401 두 번 제외)", not others and len(expected) <= 2, errs or "없음")
        b.js("T.clear()")  # 이 점검 계정의 행을 지운다
    finally:
        b.close()
        stop(server)

    failed = [r for r in results if not r[0]]
    for ok, name, ev in results:
        print(f"{'통과' if ok else '실패'}  {name}" + ("" if ok else f"\n      ↳ {ev}"))
    print(f"\n{len(results) - len(failed)}/{len(results)} 통과 · 스크린샷: {WORK}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
