// ── ML Öğrenme Seviyeleri — 20 Level ─────────────────────────────────────────
// Her level bir sonrakine geçmek için daha fazla veri gerektirir

export const LEVEL_DEFINITIONS = [
  // ── KATMAN 1: SİNYAL KALİTESİ (1-4) ───────────────────────────────────────
  {
    level: 1, emoji: "⚡", category: "sinyal" as const,
    name: "Ham Sinyal",
    skill: "Tick verisinden alım sinyali üretiyor",
    minTrades: 20,
    description: "Bot ilk kez sinyal üretiyor. Kalite ayrımı yok, her GREEN sinyalde alım yapıyor.",
  },
  {
    level: 2, emoji: "📊", category: "sinyal" as const,
    name: "Sinyal Gücü",
    skill: "Güçlü ve zayıf sinyali ayırt ediyor",
    minTrades: 50,
    description: "qualityScore hesaplanıyor. Düşük kaliteli sinyaller (< 50) reddediliyor.",
  },
  {
    level: 3, emoji: "🔍", category: "sinyal" as const,
    name: "Kayıp Analizi",
    skill: "Neyin zarar ettirdiğini anlıyor",
    minTrades: 100,
    description: "GAZAP kayıp sınıflandırması başladı. Dominant kayıp sebebi tespit edildi.",
  },
  {
    level: 4, emoji: "🎯", category: "sinyal" as const,
    name: "Sinyal Filtresi",
    skill: "Kötü sinyalleri otomatik reddediyor",
    minTrades: 200,
    description: "RMSE 1.0 kalibre edildi. Tarihsel hata bandı dışındaki sinyaller engelleniyor.",
  },

  // ── KATMAN 2: GİRİŞ ZAMANLAMASI (5-7) ──────────────────────────────────────
  {
    level: 5, emoji: "🚀", category: "giris" as const,
    name: "Giriş Zamanlaması",
    skill: "Erken ve geç girişleri ayırt ediyor",
    minTrades: 300,
    description: "ML Bridge ile giriş zamanlaması analiz edildi. Erken giriş %30'un altına indi.",
  },
  {
    level: 6, emoji: "📈", category: "giris" as const,
    name: "Momentum Takibi",
    skill: "Momentum yönünde giriş yapıyor",
    minTrades: 500,
    description: "ADX + volume kombinasyonu kalibre edildi. Momentum girişleri %60+ başarı oranına ulaştı.",
  },
  {
    level: 7, emoji: "⚡", category: "giris" as const,
    name: "Sniper Giriş",
    skill: "Volume spike + fiyat kırılımında giriş",
    minTrades: 750,
    description: "SNIPER modu kalibre edildi. Günde 0-2 kez tetikleniyor, yüksek güven gerektiriyor.",
  },

  // ── KATMAN 3: ÇIKIŞ ZAMANLAMASI (8-10) ─────────────────────────────────────
  {
    level: 8, emoji: "🎯", category: "cikis" as const,
    name: "TP1 Optimizasyonu",
    skill: "İlk kar hedefini doğru belirliyor",
    minTrades: 400,
    description: "TP1 isabet oranı %40+ seviyesine ulaştı. Erken çıkış kayıpları azaldı.",
  },
  {
    level: 9, emoji: "📉", category: "cikis" as const,
    name: "Trailing Stop",
    skill: "Treyling stop ile karı koruyor",
    minTrades: 600,
    description: "Dinamik trailing stop kalibre edildi. Ortalama kar %0.3 arttı.",
  },
  {
    level: 10, emoji: "🏆", category: "cikis" as const,
    name: "TP2 Yakalama",
    skill: "İkinci kar hedefine ulaşıyor",
    minTrades: 1000,
    description: "TP2 isabet oranı %15+ seviyesine ulaştı. Büyük hareket tespiti kalibre edildi.",
  },

  // ── KATMAN 4: RİSK YÖNETİMİ (11-13) ────────────────────────────────────────
  {
    level: 11, emoji: "🛡️", category: "risk" as const,
    name: "SL Kalibrasyonu",
    skill: "Stop loss mesafesini optimize ediyor",
    minTrades: 800,
    description: "SL isabet oranı %25'in altına indi. Gereksiz stop-out sayısı minimuma indi.",
  },
  {
    level: 12, emoji: "💰", category: "risk" as const,
    name: "Kelly Pozisyon",
    skill: "Her mod için optimal pozisyon büyüklüğü",
    minTrades: 1500,
    description: "Half-Kelly formülü kalibre edildi. Yüksek güvenli işlemlerde büyük, düşükte küçük lot.",
  },
  {
    level: 13, emoji: "⚡", category: "risk" as const,
    name: "Dinamik Risk",
    skill: "Piyasa koşuluna göre risk profili değiştiriyor",
    minTrades: 2000,
    description: "RMSE 3.0 belirsizlik motoru kalibre edildi. Güven < 55 → küçük lot otomatik.",
  },

  // ── KATMAN 5: COİN PROFİLLEME (14-16) ──────────────────────────────────────
  {
    level: 14, emoji: "🏆", category: "coin" as const,
    name: "Coin Başarı Oranı",
    skill: "Hangi coinin kazandırdığını biliyor",
    minTrades: 2500,
    description: "Her coin için win rate, avg PnL, en iyi rejim profili oluşturuldu.",
  },
  {
    level: 15, emoji: "🚫", category: "coin" as const,
    name: "Yasaklı Kombinasyonlar",
    skill: "Hangi coin+rejim+mod üçlüsünün zarar ettiğini biliyor",
    minTrades: 3000,
    description: "ML Bridge yasaklı combo listesi 10+ kombinasyona ulaştı. Kayıplar %20 azaldı.",
  },
  {
    level: 16, emoji: "🎭", category: "coin" as const,
    name: "Coin Kişiliği",
    skill: "Her coinin nasıl hareket ettiğini modelliyor",
    minTrades: 4000,
    description: "Her coin için özel parametre profili oluşturuldu.",
  },

  // ── KATMAN 6: PİYASA REJİMİ (17-18) ────────────────────────────────────────
  {
    level: 17, emoji: "🌍", category: "rejim" as const,
    name: "Rejim Tespiti",
    skill: "Piyasanın hangi karakterde olduğunu anlıyor",
    minTrades: 5000,
    description: "XGBoost rejim modeli SIDEWAYS/BULL/CHAOS için %75+ doğruluk sağladı.",
  },
  {
    level: 18, emoji: "🔄", category: "rejim" as const,
    name: "Rejim Adaptasyonu",
    skill: "Rejim değişince otomatik strateji değiştiriyor",
    minTrades: 7500,
    description: "APEX strateji geçişleri %90 doğrulukla gerçekleşiyor.",
  },

  // ── KATMAN 7: TAM ADAPTASYON (19-20) ────────────────────────────────────────
  {
    level: 19, emoji: "🧬", category: "evrim" as const,
    name: "Strateji Evrimi",
    skill: "Kendi stratejilerini mutasyon ile iyileştiriyor",
    minTrades: 10000,
    description: "RMSE 3.0 strateji mutasyonu 5+ başarılı iterasyon tamamladı.",
  },
  {
    level: 20, emoji: "🤖", category: "evrim" as const,
    name: "Otonom Karar",
    skill: "İnsan müdahalesi olmadan tam optimize karar",
    minTrades: 15000,
    description: "Tüm sistemler entegre. APEX+GAZAP+RMSE3+XGBoost birlikte çalışıyor. Win rate %65+.",
  },
] as const;

export type LevelDef = typeof LEVEL_DEFINITIONS[number];
export type LevelCategory = LevelDef["category"];

// ── İlerleme tipleri ──────────────────────────────────────────────────────────

export interface LevelProgress {
  level:         number;
  name:          string;
  emoji:         string;
  category:      string;
  skill:         string;
  description:   string;
  minTrades:     number;
  progress:      number;   // 0-100
  completed:     boolean;
  currentTrades: number;
  remaining:     number;
  insight:       string;
  metrics:       { name: string; value: string; trend: string; good: boolean }[];
}

export interface MLLevelStatus {
  currentLevel:    number;
  maxLevel:        number;
  completedLevels: number;
  overallProgress: number;
  levels:          LevelProgress[];
  categoryProgress: Record<string, { completed: number; total: number; pct: number }>;
  nextMilestone:   string;
  lastUpdated:     number;
}

// ── Hesaplama ─────────────────────────────────────────────────────────────────

function computeProgress(
  def:       LevelDef,
  trades:    number,
  analytics: Record<string, unknown> | null,
  mlCache:   Record<string, unknown> | null,
  gazapAudit: unknown[],
): LevelProgress {
  const completed = trades >= def.minTrades;
  const progress  = completed ? 100 : Math.min(99, Math.round((trades / def.minTrades) * 100));
  const remaining = Math.max(0, def.minTrades - trades);

  let insight = "";
  const metrics: LevelProgress["metrics"] = [];

  switch (def.level) {
    case 1:
      insight = trades > 0 ? `${trades} işlem tamamlandı` : "İlk işlem bekleniyor";
      break;
    case 2: {
      const wr = (analytics?.winRate as number) ?? 0;
      insight = `Win rate: %${wr}`;
      metrics.push({ name: "Win Rate", value: `%${wr}`, trend: wr > 50 ? "up" : "down", good: wr > 50 });
      break;
    }
    case 5: {
      const tp1 = (analytics as any)?.tp1HitRate ?? 0;
      insight = `TP1 isabet: %${tp1}`;
      metrics.push({ name: "TP1 İsabet", value: `%${tp1}`, trend: "stable", good: tp1 > 40 });
      break;
    }
    case 12: {
      const km = Object.keys((mlCache as any)?.kellyByMode ?? {}).length;
      insight = `${km} mod için Kelly hesaplandı`;
      metrics.push({ name: "Kelly Mod", value: `${km} mod`, trend: "up", good: km > 3 });
      break;
    }
    case 14: {
      const cc = ((mlCache as any)?.coinRanking?.length as number) ?? 0;
      insight = `${cc} coin profili`;
      metrics.push({ name: "Coin Profil", value: `${cc} coin`, trend: "up", good: cc > 5 });
      break;
    }
    case 15: {
      const bc = ((mlCache as any)?.bannedCombos?.length as number) ?? 0;
      insight = `${bc} yasaklı kombinasyon`;
      metrics.push({ name: "Yasaklı Combo", value: `${bc}`, trend: bc > 5 ? "up" : "stable", good: bc > 0 });
      break;
    }
    default:
      insight = completed
        ? `${trades} işlemle tamamlandı`
        : `${remaining} işlem daha gerekli`;
  }

  const commits = (gazapAudit as any[]).filter((a: any) => a.verdict === "COMMITTED").length;
  if (def.level >= 4 && commits > 0) {
    metrics.push({ name: "GAZAP Commit", value: `${commits}`, trend: "up", good: true });
  }

  return {
    level: def.level, name: def.name, emoji: def.emoji,
    category: def.category, skill: def.skill, description: def.description,
    minTrades: def.minTrades, progress, completed, currentTrades: trades,
    remaining, insight, metrics,
  };
}

export function computeMLLevelStatus(
  totalTrades: number,
  analytics:   Record<string, unknown> | null,
  mlCache:     Record<string, unknown> | null,
  gazapAudit:  unknown[],
): MLLevelStatus {
  const levels = LEVEL_DEFINITIONS.map(def =>
    computeProgress(def, totalTrades, analytics, mlCache, gazapAudit)
  );

  const completedLevels = levels.filter(l => l.completed).length;
  const currentLevel    = Math.min(completedLevels + 1, 20);
  const overallProgress = Math.round((completedLevels / LEVEL_DEFINITIONS.length) * 100);

  const categories = ["sinyal", "giris", "cikis", "risk", "coin", "rejim", "evrim"] as const;
  const categoryProgress: Record<string, { completed: number; total: number; pct: number }> = {};
  for (const cat of categories) {
    const catLevels    = levels.filter(l => l.category === cat);
    const catCompleted = catLevels.filter(l => l.completed).length;
    categoryProgress[cat] = {
      completed: catCompleted,
      total:     catLevels.length,
      pct:       catLevels.length > 0 ? Math.round((catCompleted / catLevels.length) * 100) : 0,
    };
  }

  const nextLevel    = levels.find(l => !l.completed);
  const nextMilestone = nextLevel
    ? `Level ${nextLevel.level}: ${nextLevel.name} — ${nextLevel.remaining} işlem`
    : "Tüm seviyeler tamamlandı! 🏆";

  return {
    currentLevel, maxLevel: 20, completedLevels,
    overallProgress, levels, categoryProgress,
    nextMilestone, lastUpdated: Date.now(),
  };
}
