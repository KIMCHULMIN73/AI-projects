#!/bin/sh
# Vercel 배포용 빌드 — 앱 파일만 dist/로 복사하고, 환경 변수로 config.js를 만든다.
# Vercel 프로젝트 설정: Root Directory = claude/std07 (나머지는 vercel.json이 정한다)
# 환경 변수: SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY(sb_publishable_…). secret 키는 넣지 않는다.
# 로컬에서 시험: SUPABASE_URL=… SUPABASE_PUBLISHABLE_KEY=… sh build.sh
set -eu
cd "$(dirname "$0")"

# 붙여 넣을 때 섞이기 쉬운 앞뒤 공백·줄바꿈은 떼어 낸다(grep은 줄 단위라 줄바꿈이 섞여도 통과해 config.js가 깨진다).
SUPABASE_URL=$(printf '%s' "${SUPABASE_URL-}" | tr -d ' \t\r\n')
SUPABASE_PUBLISHABLE_KEY=$(printf '%s' "${SUPABASE_PUBLISHABLE_KEY-}" | tr -d ' \t\r\n')
SUPABASE_URL=${SUPABASE_URL%/}
[ -n "$SUPABASE_URL" ] || unset SUPABASE_URL
[ -n "$SUPABASE_PUBLISHABLE_KEY" ] || unset SUPABASE_PUBLISHABLE_KEY

: "${SUPABASE_URL:?환경 변수 SUPABASE_URL이 없습니다 (Vercel → Settings → Environment Variables)}"
: "${SUPABASE_PUBLISHABLE_KEY:?환경 변수 SUPABASE_PUBLISHABLE_KEY가 없습니다 (Vercel → Settings → Environment Variables)}"

# 브라우저로 내려가는 값이므로 형식을 좁게 확인한다(따옴표가 섞여 JS가 깨지거나 secret 키가 새는 것을 막는다).
if ! printf '%s' "$SUPABASE_URL" | grep -Eq '^https://[A-Za-z0-9.-]+$'; then
  echo "SUPABASE_URL 형식이 이상합니다: https://<ref>.supabase.co 꼴이어야 합니다" >&2; exit 1
fi
case "$SUPABASE_PUBLISHABLE_KEY" in
  sb_secret_*) echo "SUPABASE_PUBLISHABLE_KEY에 secret 키를 넣으면 안 됩니다(브라우저로 공개됩니다)" >&2; exit 1 ;;
esac
if ! printf '%s' "$SUPABASE_PUBLISHABLE_KEY" | grep -Eq '^[A-Za-z0-9._-]+$'; then
  echo "SUPABASE_PUBLISHABLE_KEY 형식이 이상합니다" >&2; exit 1
fi

rm -rf dist
mkdir dist
cp index.html app.js style.css dist/
printf "window.STD07_SUPABASE = { url: '%s', key: '%s' };\n" "$SUPABASE_URL" "$SUPABASE_PUBLISHABLE_KEY" > dist/config.js
echo "dist/ 준비됨: $(ls dist | tr '\n' ' ')"
