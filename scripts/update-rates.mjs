/**
 * 台灣最低工資、勞保、健保、勞退費率與級距自動更新腳本
 *
 * 資料來源（均為台灣政府官方公開資料）：
 * 1. 衛生福利部中央健康保險署 Open Data API (info.nhi.gov.tw)
 *    - 健保費負擔金額表（公、民營事業及有一定雇主受僱者）
 *    - 取得：最低工資、健保完整分級表、健保上限、健保費率、雇主平均眷口數
 * 2. 勞動部勞工保險局官方試算頁 (bli.gov.tw/0014162.html)
 *    - 取得：最新勞保普通事故費率、就業保險費率、全時勞保投保級距與上限
 * 3. 勞退月提繳分級表
 *    - 保留低薪部分工時級距 (1,500 起)，並與最新健保級距銜接至勞退上限 (150,000)
 *
 * 執行方式：node scripts/update-rates.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RATES_PATH = path.resolve(__dirname, '..', 'rates.json');

const NHI_PREFIX = 'A21030000I-B10006-';
const NHI_API_BASE = 'https://info.nhi.gov.tw/api/iode0000s01/Dataset?rId=';
const BLI_CALC_URL = 'https://www.bli.gov.tw/0014162.html';

function nextBase36Suffix(suffix, step = 1) {
  const num = parseInt(suffix, 36);
  if (Number.isNaN(num)) return null;
  return (num + step).toString(36).toUpperCase().padStart(suffix.length, '0');
}

function parseNhiCsv(csvText) {
  const lines = csvText
    .replace(/^\uFEFF/, '')
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length < 30 || !lines[0].includes('月投保金額')) {
    return null;
  }

  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',').map((c) => Number(c.replace(/[^0-9.]/g, '')));
    if (cols.length >= 7 && cols[1] >= 15000 && cols[2] > 0 && cols[6] > 0) {
      rows.push({
        level: cols[0],
        bracket: cols[1],
        empFee: cols[2],
        bossFee: cols[6]
      });
    }
  }

  if (rows.length < 30) return null;

  const first = rows[0];
  const last = rows[rows.length - 1];
  const minWage = first.bracket;
  const healthMax = last.bracket;
  const healthBrackets = rows.map((r) => r.bracket);

  // 用最高級距反推費率與平均眷口數，四捨五入誤差最小
  const healthRatePct = Math.round((last.empFee / (last.bracket * 0.3)) * 10000) / 100;
  const healthAvgDep =
    Math.round((last.bossFee / (last.bracket * (healthRatePct / 100) * 0.6)) * 100) / 100;

  // 基本合理性檢查，避免官網異常改版導致資料毀損
  if (
    minWage < 20000 ||
    minWage > 100000 ||
    healthMax < 150000 ||
    healthRatePct < 2 ||
    healthRatePct > 15 ||
    healthAvgDep < 1 ||
    healthAvgDep > 3
  ) {
    return null;
  }

  return {
    minWage,
    healthMax,
    healthBrackets,
    healthRatePct,
    healthAvgDep
  };
}

async function fetchLatestNhi(currentResourceId) {
  const baseSuffix = (currentResourceId || 'A21030000I-B10006-00V').replace(NHI_PREFIX, '');
  let latest = null;
  let latestId = currentResourceId || `${NHI_PREFIX}${baseSuffix}`;

  // 從目前已知資源代碼開始，往後探測最多 6 個序號（例如 00V -> 00W -> 00X）
  for (let step = 0; step <= 6; step++) {
    const suffix = nextBase36Suffix(baseSuffix, step);
    if (!suffix) break;
    const rId = `${NHI_PREFIX}${suffix}`;
    try {
      const res = await fetch(`${NHI_API_BASE}${rId}`, {
        headers: { 'User-Agent': 'tw-salary-calculator-updater/1.0' }
      });
      if (!res.ok) {
        if (step > 0) break; // 往後找不到更新的年度就停止
        continue;
      }
      const text = await res.text();
      const parsed = parseNhiCsv(text);
      if (parsed) {
        latest = parsed;
        latestId = rId;
        console.log(`[NHI] 讀取成功：${rId}（最低工資 ${parsed.minWage}，費率 ${parsed.healthRatePct}%，共 ${parsed.healthBrackets.length} 級）`);
      } else if (step > 0) {
        break;
      }
    } catch (err) {
      console.warn(`[NHI] 抓取 ${rId} 失敗：${err.message}`);
      if (step > 0) break;
    }
  }

  return latest ? { ...latest, nhiResourceId: latestId } : null;
}

async function fetchLatestBli(minWage, fallbackLaborMax) {
  try {
    const res = await fetch(BLI_CALC_URL, {
      headers: { 'User-Agent': 'tw-salary-calculator-updater/1.0' }
    });
    if (!res.ok) {
      console.warn(`[BLI] HTTP ${res.status}`);
      return null;
    }
    const html = await res.text();
    const text = html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ');

    // 1. 擷取最新年度的勞保普通事故費率（例：「自114年1月1日起為11.5%」「自116年1月1日起為12%」）
    const rateMatches = [...text.matchAll(/自\s*(\d{3})\s*年\s*1\s*月\s*1\s*日起為\s*(\d+(?:\.\d+)?)\s*[%％]/g)];
    let latestRocYear = 0;
    let ordinaryRatePct = null;
    for (const m of rateMatches) {
      const rocYear = Number(m[1]);
      const rate = Number(m[2]);
      if (rocYear >= latestRocYear && rate >= 7 && rate <= 20) {
        latestRocYear = rocYear;
        ordinaryRatePct = rate;
      }
    }

    // 2. 擷取就業保險費率（例：「就業保險費率為1%」）
    const empInsMatch = text.match(/就業保險費率為\s*(\d+(?:\.\d+)?)\s*[%％]/);
    const empInsRatePct = empInsMatch ? Number(empInsMatch[1]) : 1;

    const laborRatePct =
      ordinaryRatePct !== null ? Math.round((ordinaryRatePct + empInsRatePct) * 100) / 100 : null;

    // 3. 擷取全時勞保級距上限（例：「勞（就）保投保薪資落在29,500元至45,800元」）
    const rangeMatch = text.match(/勞[（(]就[）)]保投保薪資落在\s*([\d,]+)\s*元至\s*([\d,]+)\s*元/);
    const laborMinFromBli = rangeMatch ? Number(rangeMatch[1].replace(/,/g, '')) : minWage;
    const laborMax = rangeMatch ? Number(rangeMatch[2].replace(/,/g, '')) : fallbackLaborMax;

    // 4. 從頁面 <option> 取出所有投保薪資級距，並過濾出全時勞保範圍
    const effectiveMin = Math.max(minWage, laborMinFromBli);
    const optionValues = [...html.matchAll(/<option[^>]*>\s*([\d,]+)\s*<\/option>/gi)]
      .map((m) => Number(m[1].replace(/,/g, '')))
      .filter((n) => n >= effectiveMin && n <= laborMax);

    const uniqueBrackets = Array.from(new Set(optionValues)).sort((a, b) => a - b);
    const laborBrackets = uniqueBrackets.length >= 6 ? uniqueBrackets : null;

    console.log(
      `[BLI] 讀取成功：普通事故 ${ordinaryRatePct ?? '未解析'}% + 就保 ${empInsRatePct}% = ${laborRatePct ?? '未解析'}%，勞保上限 ${laborMax}，級距 ${laborBrackets ? laborBrackets.length : 0} 級`
    );

    return {
      laborRatePct,
      laborMax,
      laborBrackets,
      latestRocYear
    };
  } catch (err) {
    console.warn(`[BLI] 抓取失敗：${err.message}`);
    return null;
  }
}

function rebuildPensionBrackets(oldPensionBrackets, healthBrackets, minWage, pensionMax) {
  // 保留低薪（部分工時）級距（< minWage），再加上最新健保級距中 minWage ~ pensionMax 的部分
  const lowWage = oldPensionBrackets.filter((b) => b < minWage);
  const upper = healthBrackets.filter((b) => b >= minWage && b <= pensionMax);
  const merged = new Set([...lowWage, minWage, ...upper, pensionMax]);
  return Array.from(merged)
    .filter((b) => b >= 1500 && b <= pensionMax)
    .sort((a, b) => a - b);
}

function getTaipeiDateInfo() {
  const now = new Date();
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  const dateStr = fmt.format(now); // YYYY-MM-DD
  const adYear = Number(dateStr.slice(0, 4));
  const rocYear = adYear - 1911;
  return { dateStr, adYear, rocYear };
}

function stripMeta(obj) {
  const copy = { ...obj };
  delete copy.updatedAt;
  return copy;
}

async function main() {
  const current = JSON.parse(fs.readFileSync(RATES_PATH, 'utf8'));
  const next = structuredClone(current);

  // 1. 抓取健保署最新 CSV
  const nhi = await fetchLatestNhi(current.nhiResourceId);
  if (nhi) {
    next.nhiResourceId = nhi.nhiResourceId;
    next.minWage = nhi.minWage;
    next.healthMax = nhi.healthMax;
    next.healthBrackets = nhi.healthBrackets;
    next.healthRatePct = nhi.healthRatePct;
    next.healthAvgDep = nhi.healthAvgDep;
  } else {
    console.warn('[NHI] 未取得新資料，沿用現有健保與最低工資設定。');
  }

  // 2. 抓取勞保局最新費率與級距
  const bli = await fetchLatestBli(next.minWage, current.laborMax);
  if (bli) {
    if (bli.laborRatePct !== null) next.laborRatePct = bli.laborRatePct;
    if (bli.laborMax >= next.minWage) next.laborMax = bli.laborMax;
    if (bli.laborBrackets) next.laborBrackets = bli.laborBrackets;
  } else {
    console.warn('[BLI] 未取得新資料，沿用現有勞保設定。');
  }

  // 3. 確保勞保級距下限與最新最低工資一致（若健保已公布新年度但勞保頁尚未同步）
  if (next.laborBrackets[0] < next.minWage) {
    next.laborBrackets = [
      next.minWage,
      ...next.laborBrackets.filter((b) => b > next.minWage && b <= next.laborMax)
    ];
  }

  // 4. 同步更新勞退月提繳分級表
  next.pensionBrackets = rebuildPensionBrackets(
    current.pensionBrackets || [],
    next.healthBrackets,
    next.minWage,
    next.pensionMax
  );

  // 5. 檢查是否有任何實質資料變更
  const changed = JSON.stringify(stripMeta(current)) !== JSON.stringify(stripMeta(next));
  if (!changed) {
    console.log('✅ 目前 rates.json 已是最新官方標準，無需更新。');
    return;
  }

  const { dateStr, adYear, rocYear } = getTaipeiDateInfo();
  next.yearLabel = `${rocYear}年（${adYear}）`;
  next.updatedAt = dateStr;

  fs.writeFileSync(RATES_PATH, JSON.stringify(next, null, 2) + '\n', 'utf8');
  console.log(`🎉 已更新 rates.json！`);
  console.log(`   - 年度標準：${current.yearLabel} -> ${next.yearLabel}`);
  console.log(`   - 最低工資：${current.minWage} -> ${next.minWage}`);
  console.log(`   - 勞保費率：${current.laborRatePct}% -> ${next.laborRatePct}%`);
  console.log(`   - 健保費率：${current.healthRatePct}% -> ${next.healthRatePct}%`);
  console.log(`   - 雇主眷口：${current.healthAvgDep} -> ${next.healthAvgDep}`);
}

main().catch((err) => {
  console.error('❌ 更新腳本發生未預期錯誤：', err);
  process.exit(1);
});
