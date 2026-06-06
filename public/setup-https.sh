#!/bin/bash
# KriptoBot — HTTPS Kurulum Scripti
# Kullanım: bash /root/setup-https.sh [--domain=alan.adi.com]
set -euo pipefail

DOMAIN=""
APP_PORT=8080
CERT_DIR="/etc/ssl/kriptobot"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; NC='\033[0m'
info()    { echo -e "${GREEN}[INFO]${NC} $1"; }
warn()    { echo -e "${YELLOW}[WARN]${NC} $1"; }
error()   { echo -e "${RED}[ERR ]${NC} $1"; exit 1; }
section() { echo -e "\n${CYAN}── $1 ──${NC}"; }

for arg in "$@"; do
  case $arg in --domain=*) DOMAIN="${arg#*=}" ;; esac
done

echo ""
echo "╔══════════════════════════════════════════════╗"
echo "║        KriptoBot — HTTPS Kurulumu             ║"
echo "╚══════════════════════════════════════════════╝"
echo ""

# ── nginx kur ────────────────────────────────────────────────────────────────
section "nginx kurulumu"
if ! command -v nginx &>/dev/null; then
  apt-get update -qq && apt-get install -y nginx
  info "nginx kuruldu ✓"
else
  info "nginx zaten kurulu ✓"
fi

# ── Sertifika ────────────────────────────────────────────────────────────────
section "Sertifika"
mkdir -p "$CERT_DIR"

if [ -n "$DOMAIN" ]; then
  info "Alan adı: $DOMAIN — Let's Encrypt sertifikası alınıyor..."
  apt-get install -y certbot python3-certbot-nginx -qq
  certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos -m admin@"$DOMAIN" || \
    error "Let's Encrypt başarısız. Alan adı DNS'i bu IP'ye yönlendirilmiş mi?"
  info "Let's Encrypt sertifikası kuruldu ✓"
  CERT_FILE="/etc/letsencrypt/live/$DOMAIN/fullchain.pem"
  KEY_FILE="/etc/letsencrypt/live/$DOMAIN/privkey.pem"
  SERVER_NAME="$DOMAIN"
else
  warn "Domain belirtilmedi — self-signed sertifika oluşturuluyor."
  warn "Tarayıcıda 'Güvensiz bağlantı' uyarısı görünür — ilerle'ye basın."
  openssl req -x509 -nodes -days 3650 -newkey rsa:2048 \
    -keyout "$CERT_DIR/key.pem" \
    -out    "$CERT_DIR/cert.pem" \
    -subj "/C=TR/ST=Istanbul/L=Istanbul/O=KriptoBot/CN=kriptobot" \
    2>/dev/null
  info "Self-signed sertifika oluşturuldu ✓  (geçerlilik: 10 yıl)"
  CERT_FILE="$CERT_DIR/cert.pem"
  KEY_FILE="$CERT_DIR/key.pem"
  SERVER_NAME="_"
fi

# ── iptables: mevcut 80→8080 yönlendirmesini kaldır, nginx alacak ────────────
section "iptables güncelleniyor"
iptables -t nat -D PREROUTING -p tcp --dport 80 -j REDIRECT --to-port 8080 2>/dev/null || true
iptables -t nat -D OUTPUT     -p tcp --dport 80 -j REDIRECT --to-port 8080 2>/dev/null || true
# 443 portunu aç
iptables -C INPUT -p tcp --dport 443 -j ACCEPT 2>/dev/null || \
  iptables -I INPUT -p tcp --dport 443 -j ACCEPT
iptables -C INPUT -p tcp --dport 80  -j ACCEPT 2>/dev/null || \
  iptables -I INPUT -p tcp --dport 80  -j ACCEPT
mkdir -p /etc/iptables && iptables-save > /etc/iptables/rules.v4
info "iptables güncellendi ✓"

# ── nginx konfigürasyonu ─────────────────────────────────────────────────────
section "nginx yapılandırması"
cat > /etc/nginx/sites-available/kriptobot << NGINX
server {
    listen 80;
    server_name $SERVER_NAME;
    return 301 https://\$host\$request_uri;
}

server {
    listen 443 ssl;
    server_name $SERVER_NAME;
    http2 on;

    ssl_certificate     $CERT_FILE;
    ssl_certificate_key $KEY_FILE;
    ssl_protocols       TLSv1.2 TLSv1.3;
    ssl_ciphers         HIGH:!aNULL:!MD5;
    ssl_session_cache   shared:SSL:10m;
    ssl_session_timeout 10m;

    # Güvenlik başlıkları
    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
    add_header X-Frame-Options           SAMEORIGIN                            always;
    add_header X-Content-Type-Options    nosniff                               always;
    add_header X-XSS-Protection          "1; mode=block"                       always;

    # Gzip sıkıştırma
    gzip on;
    gzip_types text/plain application/json application/javascript text/css;

    location / {
        proxy_pass         http://127.0.0.1:$APP_PORT;
        proxy_http_version 1.1;
        proxy_set_header   Upgrade \$http_upgrade;
        proxy_set_header   Connection keep-alive;
        proxy_set_header   Host \$host;
        proxy_set_header   X-Real-IP \$remote_addr;
        proxy_set_header   X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto https;
        proxy_read_timeout 60s;
    }
}
NGINX

ln -sf /etc/nginx/sites-available/kriptobot /etc/nginx/sites-enabled/kriptobot
rm -f /etc/nginx/sites-enabled/default
nginx -t && systemctl enable nginx && systemctl restart nginx
info "nginx başlatıldı ✓"

# ── restore.sh'i güncelle (HTTPS URL ile) ────────────────────────────────────
(crontab -l 2>/dev/null | grep -v "certbot renew") > /tmp/_cron || true
[ -n "$DOMAIN" ] && echo "0 3 * * * certbot renew --quiet" >> /tmp/_cron
crontab /tmp/_cron

# ── Test ─────────────────────────────────────────────────────────────────────
section "Sağlık kontrolü"
sleep 2
HTTP_CODE=$(curl -sk -o /dev/null -w "%{http_code}" https://localhost/api/healthz)
if [ "$HTTP_CODE" = "200" ]; then
  echo ""
  echo -e "${GREEN}╔══════════════════════════════════════════════╗${NC}"
  echo -e "${GREEN}║  ✓  HTTPS AKTİF                               ║${NC}"
  echo -e "${GREEN}╚══════════════════════════════════════════════╝${NC}"
  echo ""
  if [ -n "$DOMAIN" ]; then
    echo "  Dashboard : https://$DOMAIN/"
    echo "  Sağlık    : https://$DOMAIN/api/healthz"
  else
    echo "  Dashboard : https://82.165.180.44/"
    echo "  Sağlık    : https://82.165.180.44/api/healthz"
    echo ""
    warn "Self-signed sertifika kullanılıyor."
    warn "Tarayıcıda 'Güvensiz' uyarısı çıkarsa → 'Gelişmiş → Devam et' seçin."
  fi
else
  error "HTTPS çalışmıyor ($HTTP_CODE). nginx logs: journalctl -u nginx --no-pager | tail -20"
fi
