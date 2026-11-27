#!/usr/bin/env bash
# 주말 장보기 리스트 실행기 — 이 폴더를 정적 서버로 띄우고 브라우저를 연다.
#
#   ./run.sh            → 8040번으로 실행 (이 앱이 이미 떠 있으면 브라우저만 연다)
#   ./run.sh 8041       → 다른 포트로
#   NO_OPEN=1 ./run.sh  → 브라우저 자동 실행 없이
#
# 포트를 고정하는 이유: 목록은 브라우저 localStorage에 저장되는데, localStorage는 주소의
# 포트마다 따로 보관된다. 포트를 바꾸면 목록이 사라진 것처럼 보인다(지워진 것은 아니다).

set -euo pipefail
cd "$(dirname "$0")"

PORT="${1:-8040}"

if ! [[ "$PORT" =~ ^[0-9]+$ ]] || (( PORT < 1024 || PORT > 65535 )); then
  echo "포트는 1024~65535 사이의 숫자여야 합니다: ${PORT}" >&2
  exit 1
fi
if ! command -v python3 >/dev/null 2>&1; then
  echo "python3이 없습니다." >&2
  exit 1
fi

URL="http://127.0.0.1:${PORT}/"

open_browser() {
  if [ -z "${NO_OPEN:-}" ] && [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] && command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$URL" >/dev/null 2>&1 || true
  fi
}

# free / ours(이 앱이 이미 떠 있음) / other. 이 앱인지는 첫 화면의 <title>로 가린다.
port_state() {
  python3 - "$PORT" <<'PY'
import socket, sys, urllib.request
port = int(sys.argv[1])
with socket.socket() as s:
    # http.server와 같은 조건으로 본다. 이 옵션이 없으면 방금 끈 서버의 TIME_WAIT 연결만
    # 남아 있어도 bind가 실패해 "다른 프로그램이 쓰는 중"으로 잘못 판단한다.
    # (Linux에서는 이 옵션을 켜도 실제로 LISTEN 중인 포트에는 bind가 실패한다.)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        s.bind(("127.0.0.1", port))
        print("free")
        sys.exit(0)
    except OSError:
        pass
try:
    body = urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=2).read(4096).decode("utf-8", "replace")
except Exception:
    body = ""
print("ours" if "<title>주말 장보기</title>" in body else "other")
PY
}

case "$(port_state)" in
  ours)
    echo "장보기 앱이 이미 ${URL} 에서 실행 중입니다. 브라우저만 엽니다."
    open_browser
    exit 0
    ;;
  other)
    echo "포트 ${PORT}번은 다른 프로그램이 쓰고 있습니다." >&2
    echo "  사용 중인 프로세스 확인:  ss -ltnp | grep :${PORT}" >&2
    echo "  다른 포트로 실행:         ./run.sh $((PORT + 1))  (목록은 포트마다 따로입니다)" >&2
    exit 1
    ;;
esac

echo "장보기 앱: ${URL}  (끄려면 Ctrl+C)"
( sleep 0.7; open_browser ) &
# 127.0.0.1에만 묶어 같은 네트워크의 다른 기기에서는 열리지 않게 한다.
exec python3 -m http.server "$PORT" --bind 127.0.0.1
