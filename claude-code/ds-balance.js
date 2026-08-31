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
 * Key resolution: DEEPSEEK_API_KEY, then ANTHROPIC_AUTH_TOKEN /
 * ANTHROPIC_API_KEY — the latter two only when ANTHROPIC_BASE_URL points at
 * DeepSeek (never send a real Anthropic key to DeepSeek).
 *
 * Env: DEEPSEEK_BASE_URL (defaults to the host of ANTHROPIC_BASE_URL, then
 * https://api.deepseek.com), DEEPSEEK_BALANCE_THRESHOLD (default 10).
 * Responses are cached for 60s to avoid hammering the API.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const CACHE_TTL_MS = 60_000;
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

async function fetchBalance(key) {
  const cached = readCache();
  if (cached) return cached;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${BASE_URL}/user/balance`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    writeCache(data);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function fmt(total, currency) {
  return `${currency === 'USD' ? '$' : '¥'}${Number(total).toFixed(2)}`;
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

  fetchBalance(key)
    .then((data) => {
      const b = (data.balance_infos || [])[0];
      if (!b) throw new Error('пустой balance_infos');
      const total = Number(b.total_balance);
      const available = Boolean(data.is_available);

      if (mode === '--json') {
        console.log(
          JSON.stringify({
            is_available: available,
            currency: b.currency,
            total_balance: b.total_balance,
            granted_balance: b.granted_balance,
            topped_up_balance: b.topped_up_balance,
          }),
        );
        return;
      }

      if (mode === '--statusline') {
        const short = `DS ${fmt(total, b.currency)}`;
        if (!available || total <= 0) console.log(`\x1b[31m${short} ⚠\x1b[0m`);
        else if (total < THRESHOLD) console.log(`\x1b[33m${short} ⚠\x1b[0m`);
        else console.log(short);
        return;
      }

      if (mode === '--hook') {
        if (!available || total <= 0) {
          console.log(`⚠️ Баланс DeepSeek: ${fmt(total, b.currency)} — остаток исчерпан, пополните счёт.`);
        } else if (total < THRESHOLD) {
          console.log(`⚠️ Баланс DeepSeek: ${fmt(total, b.currency)} — ниже порога ${THRESHOLD}, скоро закончится.`);
        } else if (HOOK_ALWAYS) {
          console.log(`Баланс DeepSeek: ${fmt(total, b.currency)}`);
        }
        return;
      }

      console.log(`DS ${fmt(total, b.currency)}`);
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
