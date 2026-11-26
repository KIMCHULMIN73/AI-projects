#!/usr/bin/env python3
"""std 프로젝트 관례에 맞춘 기계적 점검. 표준 라이브러리만 쓴다.

    python3 -B static_checks.py                 # 커밋 안 된 변경(+새 파일)
    python3 -B static_checks.py --base HEAD~1   # 그 커밋 이후 바뀐 파일
    python3 -B static_checks.py a.py b.html     # 파일을 직접 지정

현재 디렉터리(프로젝트 폴더)를 기준으로 돈다. 결과는 `[오류|경고|정보] 파일:줄 — 내용`.
오류가 하나라도 있으면 종료 코드 1. 이 점검은 리뷰의 출발점일 뿐 판단을 대신하지 않는다.
"""

from __future__ import annotations

import argparse
import ast
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path.cwd()
findings: list[tuple[str, str, int, str]] = []

SEVERITY_ORDER = {"오류": 0, "경고": 1, "정보": 2}
TEXT_EXT = {".py", ".sh", ".html", ".htm", ".js", ".css", ".json", ".md", ".txt", ".env", ".toml", ".yaml", ".yml"}

SECRET_RES = [
    (re.compile(r"sk-or-v1-[A-Za-z0-9\-_]{16,}"), "OpenRouter 키로 보이는 문자열"),
    (re.compile(r"sk-ant-[A-Za-z0-9\-_]{16,}"), "Anthropic 키로 보이는 문자열"),
    (re.compile(r"sk-[A-Za-z0-9]{32,}"), "API 키로 보이는 문자열"),
]
# "vendor/model" 형태의 모델 ID. ':free'가 붙지 않으면 과금될 수 있다.
MODEL_RE = re.compile(r"""["']((?:[a-z0-9][a-z0-9\-_.]*)/(?:[a-z0-9][a-z0-9\-_.]*)(?::[a-z\-]+)?)["']""")
MODEL_VENDORS = (
    "openai", "anthropic", "google", "meta-llama", "mistralai", "deepseek", "qwen",
    "x-ai", "microsoft", "nvidia", "cohere", "z-ai", "moonshotai", "openrouter", "nousresearch",
)
PORT_RE = re.compile(r"""\bPORT\b\s*[:=]\s*["'{]?\$?\{?\d?:?-?(\d{4,5})""")
EXTERNAL_SCRIPT_RE = re.compile(r"""<(?:script|link)[^>]+(?:src|href)=["'](https?:)?//""", re.I)


def add(sev: str, path: Path | str, line: int, msg: str) -> None:
    findings.append((sev, str(path), line, msg))


def git(*args: str) -> list[str]:
    r = subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True)
    if r.returncode != 0:
        sys.exit(f"git {' '.join(args)} 실패: {r.stderr.strip()}")
    return [x for x in r.stdout.splitlines() if x.strip()]


def changed_files(base: str | None) -> list[Path]:
    if base:
        names = git("diff", "--name-only", "--relative", "--diff-filter=ACMR", base)
    else:
        names = git("diff", "--name-only", "--relative", "--diff-filter=ACMR", "HEAD")
        names += git("ls-files", "--others", "--exclude-standard")
    seen, out = set(), []
    for n in names:
        p = Path(n)
        if n not in seen and (ROOT / p).is_file():
            seen.add(n)
            out.append(p)
    return out


def local_modules() -> set[str]:
    mods = set()
    for p in ROOT.rglob("*.py"):
        mods.add(p.stem)
    for p in ROOT.rglob("__init__.py"):
        mods.add(p.parent.name)
    return mods


def check_python(path: Path, text: str, locals_: set[str]) -> None:
    try:
        tree = ast.parse(text, filename=str(path))
    except SyntaxError as e:
        add("오류", path, e.lineno or 0, f"파이썬 문법 오류: {e.msg}")
        return
    stdlib = set(sys.stdlib_module_names)
    in_tools = "tools" in path.parts
    for node in ast.walk(tree):
        names: list[str] = []
        if isinstance(node, ast.Import):
            names = [a.name for a in node.names]
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
            names = [node.module]
        for name in names:
            top = name.split(".")[0]
            if top == "tools" and not in_tools:
                add("오류", path, node.lineno, f"앱 코드가 개발 전용 `tools/`를 불러옴 ({name})")
            elif top not in stdlib and top not in locals_ and top != "__future__":
                add("오류", path, node.lineno, f"표준 라이브러리가 아닌 모듈 `{top}` — 외부 의존성 금지")


def check_json(path: Path, text: str) -> None:
    try:
        json.loads(text)
    except json.JSONDecodeError as e:
        add("오류", path, e.lineno, f"JSON 형식 오류: {e.msg}")


def check_shell(path: Path, shown: Path) -> None:
    r = subprocess.run(["bash", "-n", str(path)], cwd=ROOT, capture_output=True, text=True,
                       env={"LC_ALL": "C", "PATH": "/usr/bin:/bin"})
    if r.returncode != 0:
        m = re.search(r"line (\d+)", r.stderr)
        msg = r.stderr.strip().splitlines()[-1].replace(str(path), "").lstrip(": ")
        add("오류", shown, int(m.group(1)) if m else 0, f"셸 문법 오류: {msg}")


def check_text(path: Path, text: str) -> None:
    mentions_openrouter = "openrouter" in text.lower()
    is_browser = path.suffix in {".html", ".htm", ".js"}
    for i, line in enumerate(text.splitlines(), 1):
        for rx, label in SECRET_RES:
            if rx.search(line):
                add("오류", path, i, f"{label} — 키는 `~/.config/openrouter/env`에만 둔다")
        if is_browser and EXTERNAL_SCRIPT_RE.search(line):
            add("경고", path, i, "외부 CDN 스크립트·스타일 — 외부 의존성 금지 관례와 맞는지 확인")
        if is_browser and re.search(r"openrouter\.ai/api", line):
            add("오류", path, i, "브라우저 코드가 OpenRouter를 직접 호출 — 키가 브라우저로 내려간다")
        if mentions_openrouter and path.suffix in {".py", ".js", ".html", ".json"}:
            for m in MODEL_RE.finditer(line):
                mid = m.group(1)
                if mid.split("/")[0] in MODEL_VENDORS and not mid.endswith(":free"):
                    add("경고", path, i, f"`:free`가 아닌 모델 `{mid}` — 이 계정은 유료 호출이 실제로 과금된다")


def sibling_ports() -> dict[int, str]:
    used: dict[int, str] = {}
    parent = ROOT.parent
    for proj in parent.glob("std*"):
        if proj.resolve() == ROOT.resolve() or not proj.is_dir():
            continue
        for f in list(proj.rglob("run.sh")) + list(proj.rglob("server.py")):
            if "tools" in f.parts:
                continue
            try:
                for m in PORT_RE.finditer(f.read_text(encoding="utf-8", errors="ignore")):
                    used.setdefault(int(m.group(1)), str(f.relative_to(parent)))
            except OSError:
                pass
    return used


def check_ports(files: list[Path], texts: dict[Path, str]) -> None:
    used = sibling_ports()
    for p in files:
        if p.name not in {"run.sh", "server.py"} or "tools" in p.parts:
            continue
        for i, line in enumerate(texts[p].splitlines(), 1):
            for m in PORT_RE.finditer(line):
                port = int(m.group(1))
                if port in used:
                    add("오류", p, i, f"포트 {port}는 이미 `{used[port]}`가 씀 — localStorage가 섞인다")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("paths", nargs="*")
    ap.add_argument("--base", help="이 ref 이후 바뀐 파일을 점검 (예: HEAD~1, main)")
    args = ap.parse_args()

    files = [Path(p) for p in args.paths] if args.paths else changed_files(args.base)
    files = [p for p in files if "__pycache__" not in p.parts and ".git" not in p.parts]
    if not files:
        print("점검할 파일이 없습니다 (변경 없음).")
        return 0

    locals_ = local_modules()
    texts: dict[Path, str] = {}
    for p in files:
        full = ROOT / p if not p.is_absolute() else p
        if p.suffix not in TEXT_EXT and p.name not in {"run.sh"}:
            continue
        try:
            text = full.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            continue
        except OSError as e:
            add("오류", p, 0, f"읽을 수 없음: {e}")
            continue
        texts[p] = text
        if p.suffix == ".py":
            check_python(p, text, locals_)
        elif p.suffix == ".json":
            check_json(p, text)
        elif p.suffix == ".sh":
            check_shell(full, p)
        check_text(p, text)
    check_ports(list(texts), texts)

    print(f"점검한 파일 {len(texts)}개: " + ", ".join(str(p) for p in texts))
    if not findings:
        print("기계적 점검에서 걸린 것이 없습니다.")
        return 0
    findings.sort(key=lambda f: (SEVERITY_ORDER[f[0]], f[1], f[2]))
    for sev, path, line, msg in findings:
        print(f"[{sev}] {path}:{line} — {msg}")
    return 1 if any(f[0] == "오류" for f in findings) else 0


if __name__ == "__main__":
    sys.exit(main())
