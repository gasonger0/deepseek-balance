#!/usr/bin/env node
/**
 * DeepSeek API balance — used by the Claude Code statusLine and Stop hook.
 *
 * Usage:
 *   ds-balance.js --json         compact JSON of the raw balance
 *   ds-balance.js --statusline   one short line for the Claude Code statusLine
 *   ds-balance.js --hook         warning text for the Stop hook transcript
 *                                (silent unless the balance is low; set
 *                                DEEPSEEK_BALANCE_HOOK_ALWAYS=1 to always print)
 *
 * Both currencies (CNY and USD) are shown when their balance is non-zero.
 * The low-balance threshold is in CNY and compares against the total with
 * USD converted at the current rate (override: DEEPSEEK_USD_CNY_RATE).
 *
 * Key resolution: DEEPSEEK_API_KEY, then ANTHROPIC_AUTH_TOKEN /
 * ANTHROPIC_API_KEY — the latter two only when ANTHROPIC_BASE_URL points at
 * DeepSeek (never send a real Anthropic key to DeepSeek).
 *
 * Env: DEEPSEEK_BASE_URL (defaults to the host of ANTHROPIC_BASE_URL, then
 * https://api.deepseek.com), DEEPSEEK_BALANCE_THRESHOLD in CNY (default 10).
 * Responses are cached for 60s, the exchange rate for 12h.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const CACHE_TTL_MS = 60_000;
const RATE_CACHE_TTL_MS = 12 * 60 * 60_000;
const DEFAULT_USD_CNY_RATE = 7.2;
const THRESHOLD = parseFloat(process.env.DEEPSEEK_BALANCE_THRESHOLD || '10');
const HOOK_ALWAYS = process.env.DEEPSEEK_BALANCE_HOOK_ALWAYS === '1';

function usesDeepSeek() {
  return (process.env.ANTHROPIC_BASE_URL || '').toLowerCase().includes('deepseek');
}

function resolveBaseUrl() {
  if (process.env.DEEPSEEK_BASE_URL) return process.env.DEEPSEEK_BASE_URL.replace(/\/+$/, '');
  const ab = process.env.ANTHROPIC_BASE_URL;
  if (ab) {
    try {
      return new URL(ab).origin;
    } catch {
      /* fall through */
    }
  }
  return 'https://api.deepseek.com';
}

function resolveKey() {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY;
  if (usesDeepSeek()) {
    return process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY || '';
  }
  return '';
}

const BASE_URL = resolveBaseUrl();
const cacheFile = path.join(os.tmpdir(), `ds-balance-${Buffer.from(BASE_URL).toString('hex').slice(0, 8)}.json`);
const rateCacheFile = path.join(os.tmpdir(), 'ds-usd-cny-rate.json');

function readCache() {
  try {
    const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (Date.now() - c.ts < CACHE_TTL_MS) return c.data;
  } catch {
    /* ignore */
  }
  return null;
}

function writeCache(data) {
  try {
    fs.writeFileSync(cacheFile, JSON.stringify({ ts: Date.now(), data }));
  } catch {
    /* ignore */
  }
}

function readRateCache() {
  try {
    const c = JSON.parse(fs.readFileSync(rateCacheFile, 'utf8'));
    if (Date.now() - c.ts < RATE_CACHE_TTL_MS && c.rate > 0) return c.rate;
  } catch {
    /* ignore */
  }
  return null;
}

function writeRateCache(rate) {
  try {
    fs.writeFileSync(rateCacheFile, JSON.stringify({ ts: Date.now(), rate }));
  } catch {
    /* ignore */
  }
}

async function fetchJson(url, headers, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchBalance(key) {
  const cached = readCache();
  if (cached) return cached;
  const data = await fetchJson(`${BASE_URL}/user/balance`, { Authorization: `Bearer ${key}` }, 8000);
  writeCache(data);
  return data;
}

async function getUsdCnyRate() {
  const manual = parseFloat(process.env.DEEPSEEK_USD_CNY_RATE || '');
  if (Number.isFinite(manual) && manual > 0) return manual;
  const cached = readRateCache();
  if (cached) return cached;
  try {
    const data = await fetchJson('https://open.er-api.com/v6/latest/USD', undefined, 5000);
    const rate = Number(data && data.rates && data.rates.CNY);
    if (Number.isFinite(rate) && rate > 0) {
      writeRateCache(rate);
      return rate;
    }
  } catch {
    /* fall through */
  }
  return cached || DEFAULT_USD_CNY_RATE;
}

function symbol(currency) {
  if (currency === 'USD') return '$';
  if (currency === 'CNY') return '¥';
  return `${currency} `;
}

function fmt(total, currency) {
  return `${symbol(currency)}${Number(total).toFixed(2)}`;
}

function collectBalances(data) {
  const rows = (data.balance_infos || []).map((b) => ({
    currency: b.currency,
    total: Number(b.total_balance),
    granted: Number(b.granted_balance),
    topped: Number(b.topped_up_balance),
  }));
  rows.sort((a, b) => {
    if (a.currency === 'CNY') return -1;
    if (b.currency === 'CNY') return 1;
    if (a.currency === 'USD') return -1;
    if (b.currency === 'USD') return 1;
    return a.currency.localeCompare(b.currency);
  });
  return rows;
}

function sumCNY(rows, rate) {
  return rows.reduce((sum, r) => {
    if (r.currency === 'CNY') return sum + r.total;
    if (r.currency === 'USD') return sum + r.total * rate;
    return sum;
  }, 0);
}

function displayParts(rows) {
  // Negative rows (e.g. CNY refunds) are kept in the threshold sum but hidden from display.
  const parts = rows.filter((r) => r.total > 0).map((r) => fmt(r.total, r.currency));
  if (parts.length) return parts;
  return [fmt(0, (rows[0] || { currency: 'CNY' }).currency)];
}

function main() {
  const mode = process.argv[2] || '--json';
  const key = resolveKey();

  if (!key) {
    if (mode === '--hook') process.exit(0); // stay silent in the transcript
    if (mode === '--statusline') {
      console.log('DS: нет ключа');
      return;
    }
    console.error('DEEPSEEK_API_KEY не задан (или ANTHROPIC_AUTH_TOKEN при base URL DeepSeek)');
    process.exit(1);
  }

  Promise.all([fetchBalance(key), getUsdCnyRate()])
    .then(([data, rate]) => {
      const rows = collectBalances(data);
      if (!rows.length) throw new Error('пустой balance_infos');
      const totalCNY = sumCNY(rows, rate);
      const available = Boolean(data.is_available);
      const text = displayParts(rows).join(' + ');

      if (mode === '--json') {
        console.log(
          JSON.stringify({
            is_available: available,
            usd_cny_rate: rate,
            total_cny: Number(totalCNY.toFixed(2)),
            balances: rows,
          }),
        );
        return;
      }

      if (mode === '--statusline') {
        const short = `DS ${text}`;
        if (!available || totalCNY <= 0) console.log(`\x1b[31m${short} ⚠\x1b[0m`);
        else if (totalCNY < THRESHOLD) console.log(`\x1b[33m${short} ⚠\x1b[0m`);
        else console.log(short);
        return;
      }

      if (mode === '--hook') {
        if (!available || totalCNY <= 0) {
          console.log(`⚠️ Баланс DeepSeek: ${text} — остаток исчерпан, пополните счёт.`);
        } else if (totalCNY < THRESHOLD) {
          const showCNY = rows.some((r) => r.total > 0 && r.currency !== 'CNY');
          console.log(
            `⚠️ Баланс DeepSeek: ${text}${showCNY ? ` (≈ ${fmt(totalCNY, 'CNY')})` : ''} — ниже порога ${fmt(THRESHOLD, 'CNY')}, скоро закончится.`,
          );
        } else if (HOOK_ALWAYS) {
          console.log(`Баланс DeepSeek: ${text}`);
        }
        return;
      }

      console.log(`DS ${text}`);
    })
    .catch((err) => {
      if (mode === '--statusline') {
        console.log('DS: ⚠ ошибка');
        return;
      }
      if (mode === '--hook') {
        console.log(`⚠️ Не удалось проверить баланс DeepSeek (${err.message}).`);
        return;
      }
      console.error(err.message);
      process.exit(1);
    });
}

main();
