# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 프로젝트 — (아직 정하지 않음)

2026-11-26 현재 이 폴더는 비어 있다. 무엇을 만들지 정해지면 이 절에 목적, 실행 명령, 구조, API 계약을 적는다. 형식은 `../std05/CLAUDE.md`(서버·모델 호출·검증 스크립트가 있는 앱)와 `../std04/CLAUDE.md`(PRD로 단계를 나눈 앱)를 참고한다. 코드 없이 MCP로 문서를 만든 작업이라면 `../std06/CLAUDE.md`의 작업 기록 형식을 따른다.

## 리포지토리 관례 (형제 프로젝트에서 이어지는 것)

git 루트는 두 단계 위(`../..`, `AI-projects`)이고 원격은 공개 GitHub이다. 형제 프로젝트(`../std01`~`../std06`)와 공유하는 코드는 없지만 작업 방식은 이어진다.

- **프레임워크·빌드 도구·번들러·npm 없음.** vanilla로 짜고 바로 실행한다. 실행기가 필요하면 `run.sh`를 둔다.
- **외부 의존성 없음.** Python은 표준 라이브러리만 쓴다(`requests`·`python-dotenv`도 쓰지 않는다).
- **자동화 테스트 러너 없음.** 검증은 수동으로 하거나 `tools/` 아래 검증 스크립트로 한다(`python3 -B tools/<script>.py`).
- **개발 전용 스크립트는 `tools/`에 두고 앱이 로드하지 않게 한다.** 지워도 앱이 돌아야 한다.
- **사양이 있으면 PRD가 원본이다.** 사양과 어긋나게 구현해야 하면 PRD와 이 문서를 함께 고친다.
- **이 문서를 작업 로그로 계속 갱신한다.** 설계 판단, 사양과 어긋난 지점, 그 이유를 남긴다.
- 반복 작업은 `.claude/commands/`에 슬래시 명령어로, 역할별 작업은 `.claude/agents/`에 서브에이전트로 둔다.
- 코드 리뷰는 `.claude/skills/std-review/` 스킬로 한다(`/std-review`). 이 문서의 관례를 기준으로 보므로 관례를 바꾸면 스킬의 점검 항목도 함께 고친다. 기계적 점검만 돌리려면 `python3 -B .claude/skills/std-review/scripts/static_checks.py`.
- 문서는 한국어로 쓴다.
- 커밋은 `main`에 바로 하고, 메시지는 `std07: ...` 형식으로 시작한다. push는 요청할 때만 한다.

## 포트 — 겹치지 않게 고른다

브라우저 앱은 정해진 포트에서 `run.sh`로 띄운다. localStorage가 포트마다 따로라서 포트를 바꾸면 저장한 데이터가 사라진 것처럼 보인다.

| 이미 쓰는 포트 | 프로젝트 |
|---|---|
| 8000 | std03 `quiz-game` |
| 8010 | std04 |
| 8020 | std05 |
| 8030 (검증 스크립트 8031·8033) | std05 `std05_sub` |

std07의 앱은 **8040**번대를 쓴다(정하면 이 표에 적는다).

## LLM을 부르게 되면 — OpenRouter 키는 std04·std05와 같은 것을 쓴다

- 키는 저장소 **밖** `~/.config/openrouter/env` 한 곳에 있다. 저장소 안에 키를 두지 않는다.
- 키를 읽는 통로는 `config.py` 하나로 한다. `../std05/config.py`를 그대로 복사하고 경로 주석만 고친다. 호출 헤더는 `config.auth_header()`로 만들고, 로그로 찍을 때는 `config.redact()`를 거친다. 키는 서버에서만 쓰고 브라우저로 내려보내지 않는다.
- `python3 -B config.py`로 키를 진단한다. 출처·형식·마스킹만 찍는다.
- **이 계정은 크레딧이 있어 유료 모델을 부르면 실제로 과금된다.** std05는 `:free` 모델만 쓰도록 막아 두었다. 무료 모델은 계정 전체로 하루 50회 한도이고(매일 09:00 KST 초기화), 개발과 시험 중의 호출도 이 한도에서 빠진다. 자세한 내용은 `../std05/CLAUDE.md`를 본다.

## 이 환경 (Raspberry Pi, Linux)

- 있는 것: **Python 3.13**, **curl**, **chromium·firefox**.
- 없는 것: **node / npm / jq**. JS 문법 검사(`node --check`)는 못 쓰고, JSON은 `python3 -m json.tool`로 다룬다.
- playwright·selenium이 없다. 화면 확인을 자동화하려면 std04의 `tools/check_browser_step*.py`처럼 표준 라이브러리로 CDP를 직접 다룬다.
