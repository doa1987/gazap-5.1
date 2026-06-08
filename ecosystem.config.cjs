module.exports = {
  apps: [{
    name: "api-server",
    script: "/root/artifacts/api-server/dist/index.mjs",
    cwd: "/root/artifacts/api-server",
    node_args: "--enable-source-maps",
    env: {
      NODE_ENV: "production",
      PORT: "8080",
      VPS_HOST: "82.165.180.44",
      EXCHANGE_API_KEY: "Q1KOuSUGXK1kW3TfYfObQCDO3vKzQTdoKkgS0ZJeKXsasiokoXh5ho7Su8v8V8Ld",
      EXCHANGE_SECRET: "BDAnv3mFK3V66xkeCfd8Ljt4VJv0SkXyhQw4KgtkJKHTRRcnQhVAQtnAd0sjdZt5",
      SESSION_SECRET: "botsifre123abc456",
      TELEGRAM_TOKEN: "8720121037:AAFMdKnZIQItLk6jxx-40xOP0WrvcxHJW-I",
      ANTHROPIC_API_KEY: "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"
    }
  }]
};
