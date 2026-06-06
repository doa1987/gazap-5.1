#!/bin/bash
# KriptoBot — Kalıcı Recovery Script (self-updating + hash-lock + smoke-test + auto-rollback)
# Kullanım: bash /root/restore.sh [--yes] [--version=TAG] [--dry-run] [--skip-smoke]
set -euo pipefail

REPLIT_URL="https://63c45cff-9196-48c6-b1ed-11a70e287ec9-00-137kq3k22wjt1.janeway.replit.dev"
SELF="/root/restore.sh"

# ── Renk kodları ─────────────────────────────────────────────────────────────
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; NC='\033[0m'
info()    { echo -e "${GREEN}[INFO]${NC} $1"; }
warn()    { echo -e "${YELLOW}[WARN]${NC} $1"; }
error()   { echo -e "${RED}[ERR ]${NC} $1"; exit 1; }
section() { echo -e "\n${CYAN}── $1 ──${NC}"; }

# ── Hash-lock: script kendi bütünlüğünü doğrular ─────────────────────────────
section "Hash-lock kontrolü"
SELF_HASH=$(sha256sum "$SELF" 2>/dev/null | awk '{print $1}' || true)
REMOTE_HASH=$(curl -sf --max-time 10 "$REPLIT_URL/api/restore" 2>/dev/null | sha256sum | awk '{print $1}' || true)
if [ -n "$REMOTE_HASH" ] && [ "$SELF_HASH" != "$REMOTE_HASH" ]; then
  warn "restore.sh değiştirilmiş — güncelleniyor..."
  curl -sf --max-time 10 "$REPLIT_URL/api/restore" -o "$SELF.new" \
    && mv "$SELF.new" "$SELF" && chmod +x "$SELF" \
    && info "Güncelleme tamamlandı → güncel sürümle devam ediliyor." \
    && exec bash "$SELF" "$@"
else
  info "Hash-lock OK ✓"
fi

# ── Parametreler ─────────────────────────────────────────────────────────────
AUTO_YES=false
VERSION_TAG=""
DRY_RUN=false
SKIP_SMOKE=false

for arg in "$@"; do
  case $arg in
    --yes)           AUTO_YES=true ;;
    --version=*)     VERSION_TAG="${arg#*=}" ;;
    --dry-run)       DRY_RUN=true ;;
    --skip-smoke)    SKIP_SMOKE=true ;;
  esac
done

APP_DIR="/root/artifacts/api-server"
DEPLOY_ROOT="/root/deploys"
ENV_FILE="/root/.env"
ECO="/root/ecosystem.config.cjs"
KEEP_VERSIONS=5

echo ""
echo "╔══════════════════════════════════════════════╗"
echo "║        KriptoBot Kurtarma / Deploy            ║"
echo "╚══════════════════════════════════════════════╝"
[ "$DRY_RUN" = true ] && echo -e "${YELLOW}  *** DRY-RUN — hiçbir şey değişmeyecek ***${NC}"
echo ""

# ── .env + credentials kontrolü ─────────────────────────────────────────────
section "Ortam kontrolü"
[ -f "$ENV_FILE" ] || error ".env bulunamadı: $ENV_FILE"
source "$ENV_FILE"
[ -n "${EXCHANGE_API_KEY:-}" ] || error "EXCHANGE_API_KEY boş — $ENV_FILE dosyasını kontrol edin."
[ -n "${EXCHANGE_SECRET:-}"  ] || error "EXCHANGE_SECRET boş — $ENV_FILE dosyasını kontrol edin."
info ".env ✓  |  Credentials mevcut ✓"

# ── Versiyon / rollback seçimi ───────────────────────────────────────────────
section "Versiyon seçimi"
if [ -n "$VERSION_TAG" ]; then
  TARGET_DIR="$DEPLOY_ROOT/$VERSION_TAG"
  [ -d "$TARGET_DIR" ] || error "Versiyon bulunamadı: $TARGET_DIR"
  ROLLBACK=true
  warn "ROLLBACK modu → $VERSION_TAG"
else
  ROLLBACK=false
  VERSION_TAG=$(date +%Y%m%d_%H%M%S)
  TARGET_DIR="$DEPLOY_ROOT/$VERSION_TAG"
  info "Yeni deploy → $VERSION_TAG"
fi

if [ -d "$DEPLOY_ROOT" ] && [ "$(ls -A $DEPLOY_ROOT 2>/dev/null)" ]; then
  echo "  Kayıtlı sürümler:"
  ls -1t "$DEPLOY_ROOT" | while read -r v; do echo "    $v"; done
fi


[ "$DRY_RUN" = true ] && { info "Dry-run tamamlandı — hiçbir değişiklik yapılmadı."; exit 0; }

# ── Dizinler ─────────────────────────────────────────────────────────────────
mkdir -p "$DEPLOY_ROOT" "$APP_DIR/dist" "$APP_DIR/public" "$APP_DIR/data"

# ── Önceki aktif versiyonu kaydet (rollback ihtiyacında kullanılır) ───────────
PREV_VERSION=$(ls -1t "$DEPLOY_ROOT" 2>/dev/null | head -1 || true)

# ── Yeni deploy: indir + checksum doğrula ────────────────────────────────────
if [ "$ROLLBACK" = false ]; then
  section "İndirme + Checksum"
  cd /tmp
  curl -sf "$REPLIT_URL/api/download-update" -o update.tar.gz \
    || error "İndirme başarısız — Replit'e ulaşılamadı."

  EXPECTED=$(curl -sf "$REPLIT_URL/api/checksum" | grep -o '"sha256":"[^"]*"' | cut -d'"' -f4)
  ACTUAL=$(sha256sum update.tar.gz | awk '{print $1}')
  [ "$EXPECTED" = "$ACTUAL" ] \
    || error "Checksum uyuşmazlığı!\n  Beklenen: $EXPECTED\n  Gelen:    $ACTUAL\n  Deploy iptal edildi."
  info "Checksum OK ✓  ($ACTUAL)"

  section "Dosyalar açılıyor → $TARGET_DIR"
  mkdir -p "$TARGET_DIR/dist" "$TARGET_DIR/public"
  tar -xzf update.tar.gz
  cp -rf artifacts/api-server/dist/*   "$TARGET_DIR/dist/"
  cp -rf artifacts/api-server/public/* "$TARGET_DIR/public/"
fi

# ── Aktif dizine kopyala ─────────────────────────────────────────────────────
section "Aktif sürüm güncelleniyor"
cp -rf "$TARGET_DIR/dist/"*   "$APP_DIR/dist/"
cp -rf "$TARGET_DIR/public/"* "$APP_DIR/public/"
info "Aktif sürüm → $VERSION_TAG"

# ── Eski sürümleri temizle ───────────────────────────────────────────────────
cd "$DEPLOY_ROOT"
ls -1t | tail -n "+$((KEEP_VERSIONS + 1))" | xargs -r rm -rf
info "Son $KEEP_VERSIONS sürüm saklanıyor."

# ── ecosystem.config.cjs ─────────────────────────────────────────────────────
section "pm2 konfigürasyonu"
SSL_CERT_VAL="${SSL_CERT:-/etc/ssl/kriptobot/cert.pem}"
SSL_KEY_VAL="${SSL_KEY:-/etc/ssl/kriptobot/key.pem}"
[ -f "$SSL_CERT_VAL" ] && SSL_BLOCK="      SSL_CERT: \"$SSL_CERT_VAL\",
      SSL_KEY: \"$SSL_KEY_VAL\",
      HTTPS_PORT: \"443\"," || SSL_BLOCK=""

cat > "$ECO" << EOFCJS
module.exports = {
  apps: [{
    name: "api-server",
    script: "$APP_DIR/dist/index.mjs",
    env: {
      PORT: "8080",
      NODE_ENV: "production",
      DEPLOY_VERSION: "$VERSION_TAG",
$SSL_BLOCK
      EXCHANGE_API_KEY: "$EXCHANGE_API_KEY",
      EXCHANGE_SECRET: "$EXCHANGE_SECRET",
      SESSION_SECRET: "${SESSION_SECRET:-botsifre}",
      TELEGRAM_TOKEN: "${TELEGRAM_TOKEN:-}"
    }
  }]
}
EOFCJS
pm2 delete api-server 2>/dev/null || true
pm2 start "$ECO"
pm2 save
info "pm2 başlatıldı ✓"

# ── iptables (idempotent) ────────────────────────────────────────────────────
iptables -I INPUT -p tcp --dport 443 -j ACCEPT 2>/dev/null || true
iptables -I INPUT -p tcp --dport  80 -j ACCEPT 2>/dev/null || true
iptables -t nat -C PREROUTING -p tcp --dport 80 -j REDIRECT --to-port 8080 2>/dev/null || \
  iptables -t nat -A PREROUTING -p tcp --dport 80 -j REDIRECT --to-port 8080
iptables -t nat -C OUTPUT -p tcp --dport 80 -j REDIRECT --to-port 8080 2>/dev/null || \
  iptables -t nat -A OUTPUT -p tcp --dport 80 -j REDIRECT --to-port 8080
mkdir -p /etc/iptables && iptables-save > /etc/iptables/rules.v4
info "iptables ✓"

# ── crontab (reboot kalıcılığı) ──────────────────────────────────────────────
(crontab -l 2>/dev/null | grep -v "iptables-restore" | grep -v "pm2 resurrect") > /tmp/_cron || true
echo "@reboot iptables-restore < /etc/iptables/rules.v4" >> /tmp/_cron
echo "@reboot sleep 5 && pm2 resurrect"                  >> /tmp/_cron
crontab /tmp/_cron

# ── İlk sağlık kontrolü ──────────────────────────────────────────────────────
section "İlk sağlık kontrolü"
sleep 4
HTTP_CODE=$(curl -s -o /dev/null -w "%{http_code}" http://localhost:8080/api/healthz)
[ "$HTTP_CODE" = "200" ] || error "HTTP health 200 beklenirken $HTTP_CODE geldi."
info "HTTP healthz OK ✓"

# ── Smoke test (post-deploy validation) ──────────────────────────────────────
if [ "$SKIP_SMOKE" = false ]; then
  section "Smoke test (post-deploy validation)"
  sleep 2
  SMOKE=$(curl -sf --max-time 30 -X POST http://localhost:8080/api/smoke-test 2>/dev/null || echo '{"health":"FAIL","errors":["endpoint ulaşılamadı"]}')
  SMOKE_HEALTH=$(echo "$SMOKE" | grep -o '"health":"[^"]*"' | cut -d'"' -f4 || echo "FAIL")
  EXCHANGE_ST=$(echo "$SMOKE"  | grep -o '"exchange":"[^"]*"' | cut -d'"' -f4 || echo "?")
  TELEGRAM_ST=$(echo "$SMOKE"  | grep -o '"telegram":"[^"]*"' | cut -d'"' -f4 || echo "?")

  echo "  API      : OK"
  echo "  Exchange : $EXCHANGE_ST"
  echo "  Telegram : $TELEGRAM_ST"
  echo "  Genel    : $SMOKE_HEALTH"

  if [ "$SMOKE_HEALTH" != "OK" ]; then
    warn "Smoke test BAŞARISIZ — hatalar:"
    echo "$SMOKE" | grep -o '"errors":\[[^]]*\]' || true

    if [ -n "$PREV_VERSION" ] && [ -d "$DEPLOY_ROOT/$PREV_VERSION" ]; then
      warn "OTO-ROLLBACK başlatılıyor → $PREV_VERSION"
      bash "$SELF" --yes --skip-smoke --version="$PREV_VERSION"
      exit 1
    else
      warn "Rollback yapılacak önceki sürüm yok — mevcut sürümde devam ediliyor."
    fi
  else
    info "Smoke test BAŞARILI ✓"
  fi
fi

# ── 3 dakika crash monitor (arka planda) ─────────────────────────────────────
if [ "$ROLLBACK" = false ] && [ "$SKIP_SMOKE" = false ] && [ -n "$PREV_VERSION" ]; then
  (
    sleep 180
    PM2_STATUS=$(pm2 jlist 2>/dev/null | grep -o '"name":"api-server".*"status":"[^"]*"' | grep -o '"status":"[^"]*"' | cut -d'"' -f4 || echo "unknown")
    if [ "$PM2_STATUS" != "online" ]; then
      echo "[AUTO-ROLLBACK] 3dk içinde process çöktü ($PM2_STATUS) → $PREV_VERSION geri alınıyor" \
        | tee -a /var/log/kriptobot-deploy.log
      bash "$SELF" --yes --skip-smoke --version="$PREV_VERSION" \
        >> /var/log/kriptobot-deploy.log 2>&1
    else
      echo "[MONITOR] 3dk sonra process sağlıklı ✓ (sürüm: $VERSION_TAG)" \
        >> /var/log/kriptobot-deploy.log
    fi
  ) &
  info "3dk crash monitor arka planda çalışıyor (PID: $!)"
fi

# ── Başarı özeti ─────────────────────────────────────────────────────────────
echo ""
echo -e "${GREEN}╔══════════════════════════════════════════════╗${NC}"
echo -e "${GREEN}║  ✓  BAŞARILI — Sürüm: $VERSION_TAG  ║${NC}"
echo -e "${GREEN}╚══════════════════════════════════════════════╝${NC}"
echo ""
echo "  Dashboard  : https://82.165.180.44/trading-dashboard/"
echo "  Health     : https://82.165.180.44/api/healthz"
echo "  Smoke test : POST https://82.165.180.44/api/smoke-test"
echo "  Log        : tail -f /var/log/kriptobot-deploy.log"
echo ""
echo "  Rollback için:"
echo "    bash /root/restore.sh --version=<TAG>"
echo ""
echo "  Kayıtlı sürümler:"
ls -1t "$DEPLOY_ROOT" | while read -r v; do echo "    $v"; done
