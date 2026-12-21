#!/usr/bin/env bash
# 텔레그램으로 한 줄 알림을 보낸다. 본문은 TEXT 환경변수로 받는다.
#
# TELEGRAM_BOT_TOKEN·TELEGRAM_CHAT_ID 는 저장소 Actions 시크릿에서 받는다.
# 시크릿이 없으면 실패하지 않고 경고만 남긴다. 알림 설정이 빠졌다고 검사 결과까지 가려지면 안 되므로.
set -euo pipefail

if [ -z "${TELEGRAM_BOT_TOKEN:-}" ] || [ -z "${TELEGRAM_CHAT_ID:-}" ]; then
  echo "::warning::TELEGRAM_BOT_TOKEN 또는 TELEGRAM_CHAT_ID 시크릿이 없어 텔레그램 알림을 보내지 않았습니다."
  exit 0
fi

# --fail 실패 메시지에는 URL(토큰 포함)이 찍히지 않는다. 토큰은 시크릿이라 로그에서도 가려진다.
curl -sS --fail --max-time 20 -o /dev/null \
  -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage" \
  --data-urlencode "chat_id=${TELEGRAM_CHAT_ID}" \
  --data-urlencode "text=${TEXT}" \
  --data-urlencode "disable_web_page_preview=true"
echo "텔레그램 알림을 보냈습니다."
