/**
 * DeepSeek Balance — shows the DeepSeek API balance in the VS Code status bar.
 *
 * Balance is fetched from GET {baseUrl}/user/balance and refreshed on a
 * timer, on window focus and manually. The API key lives in SecretStorage
 * (fallback: DEEPSEEK_API_KEY env var) and is never written to settings.
 *
 * Both currencies (CNY and USD) are shown when non-zero. The low-balance
 * threshold is in CNY and compares against the total with USD converted at
 * the current rate (open.er-api.com, cached for 12h).
 */
import * as vscode from 'vscode';

const SECTION = 'deepseekBalance';
const SECRET_KEY = 'deepseekApiKey';
const RATE_CACHE_TTL_MS = 12 * 60 * 60_000;
const DEFAULT_USD_CNY_RATE = 7.2;

type AlertLevel = 'none' | 'low' | 'critical';

interface BalanceInfo {
  is_available: boolean;
  balance_infos: Array<{
    currency: string;
    total_balance: string;
    granted_balance: string;
    topped_up_balance: string;
  }>;
}

interface Row {
  currency: string;
  total: number;
  granted: number;
  topped: number;
}

interface Config {
  baseUrl: string;
  intervalMs: number;
  lowThreshold: number;
  criticalThreshold: number;
  usdCnyRate: number;
  timeoutMs: number;
}

let extContext: vscode.ExtensionContext;
let statusBar: vscode.StatusBarItem;
let refreshTimer: NodeJS.Timeout | undefined;
let lastLevel: AlertLevel = 'none';
let lastUpdate: Date | undefined;
let cachedRate: { rate: number; ts: number } | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  extContext = context;

  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.name = 'DeepSeek Balance';
  context.subscriptions.push(statusBar);

  context.subscriptions.push(
    vscode.commands.registerCommand('deepseekBalance.refresh', () => update(true)),
    vscode.commands.registerCommand('deepseekBalance.setApiKey', setApiKey),
    vscode.commands.registerCommand('deepseekBalance.clearApiKey', clearApiKey),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(SECTION)) restartTimer();
    }),
    vscode.window.onDidChangeWindowState((state) => {
      if (state.focused) void update(false);
    }),
    context.secrets.onDidChange(() => void update(false)),
  );

  restartTimer();
  await update(false);
}

export function deactivate(): void {
  if (refreshTimer) clearInterval(refreshTimer);
}

function getConfig(): Config {
  const cfg = vscode.workspace.getConfiguration(SECTION);
  return {
    baseUrl: (cfg.get<string>('baseUrl') || 'https://api.deepseek.com').replace(/\/+$/, ''),
    intervalMs: Math.max(1, cfg.get<number>('refreshIntervalMinutes') || 5) * 60_000,
    lowThreshold: cfg.get<number>('lowBalanceThreshold') ?? 10,
    criticalThreshold: cfg.get<number>('criticalBalanceThreshold') ?? 1,
    usdCnyRate: cfg.get<number>('usdCnyRate') ?? 0,
    timeoutMs: 10_000,
  };
}

function restartTimer(): void {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(() => void update(false), getConfig().intervalMs);
}

async function getApiKey(): Promise<string | undefined> {
  const stored = await extContext.secrets.get(SECRET_KEY);
  if (stored) return stored;
  return process.env.DEEPSEEK_API_KEY;
}

async function update(interactive: boolean): Promise<void> {
  const key = await getApiKey();
  if (!key) {
    setStatus(
      '$(credit-card) DS: задайте ключ',
      'warn',
      'API-ключ DeepSeek не задан.\nНажмите, чтобы задать его (хранится в SecretStorage).',
      'deepseekBalance.setApiKey',
    );
    if (interactive) {
      const choice = await vscode.window.showWarningMessage('API-ключ DeepSeek не задан.', 'Задать ключ');
      if (choice) void vscode.commands.executeCommand('deepseekBalance.setApiKey');
    }
    return;
  }

  try {
    const cfg = getConfig();
    const [info, rate] = await Promise.all([fetchBalance(cfg, key), fetchUsdCnyRate(cfg)]);
    lastUpdate = new Date();
    renderBalance(info, rate, interactive);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    setStatus(
      '$(credit-card) DS: ⚠',
      'error',
      `Ошибка получения баланса: ${message}\nНажмите, чтобы повторить.`,
      'deepseekBalance.refresh',
    );
    if (interactive) void vscode.window.showErrorMessage(`Не удалось получить баланс DeepSeek: ${message}`);
  }
}

async function fetchBalance(cfg: Config, key: string): Promise<BalanceInfo> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  try {
    const res = await fetch(`${cfg.baseUrl}/user/balance`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as BalanceInfo;
    if (!Array.isArray(json.balance_infos)) throw new Error('неожиданный ответ API');
    return json;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchUsdCnyRate(cfg: Config): Promise<number> {
  if (cfg.usdCnyRate > 0) return cfg.usdCnyRate;
  if (cachedRate && Date.now() - cachedRate.ts < RATE_CACHE_TTL_MS) return cachedRate.rate;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  try {
    const res = await fetch('https://open.er-api.com/v6/latest/USD', { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { rates?: { CNY?: number } };
    const rate = Number(data.rates?.CNY);
    if (Number.isFinite(rate) && rate > 0) {
      cachedRate = { rate, ts: Date.now() };
      return rate;
    }
  } catch {
    /* fall through to cache/default */
  }
  return cachedRate?.rate ?? DEFAULT_USD_CNY_RATE;
}

function collectRows(info: BalanceInfo): Row[] {
  const rows = info.balance_infos.map((b) => ({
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

function sumCNY(rows: Row[], rate: number): number {
  return rows.reduce((sum, r) => {
    if (r.currency === 'CNY') return sum + r.total;
    if (r.currency === 'USD') return sum + r.total * rate;
    return sum;
  }, 0);
}

function fmtMoney(total: number, currency: string): string {
  return `${currencySymbol(currency)}${total.toFixed(2)}`;
}

function displayText(rows: Row[]): string {
  // Negative rows (e.g. CNY refunds) are kept in the threshold sum but hidden from display.
  const parts = rows.filter((r) => r.total > 0).map((r) => fmtMoney(r.total, r.currency));
  if (parts.length) return parts.join(' + ');
  return fmtMoney(0, rows[0]?.currency ?? 'CNY');
}

function renderBalance(info: BalanceInfo, rate: number, interactive: boolean): void {
  const cfg = getConfig();
  const rows = collectRows(info);
  const totalCNY = sumCNY(rows, rate);
  const text = displayText(rows);
  const level: AlertLevel =
    !info.is_available || totalCNY <= cfg.criticalThreshold ? 'critical' : totalCNY < cfg.lowThreshold ? 'low' : 'none';

  let tooltip = rows
    .map(
      (r) =>
        `${fmtMoney(r.total, r.currency)} ${r.currency} — пополнено ${fmtMoney(r.topped, r.currency)}, грант ${fmtMoney(r.granted, r.currency)}`,
    )
    .join('\n');
  tooltip += `\nВсего в юанях: ${fmtMoney(totalCNY, 'CNY')} (курс USD→CNY ${rate.toFixed(2)})`;
  if (lastUpdate) tooltip += `\nОбновлено: ${lastUpdate.toLocaleTimeString()}`;
  tooltip += '\nКлик — обновить';

  if (level === 'critical') {
    tooltip += `\n⚠ Баланс на исходе (порог ${cfg.criticalThreshold} CNY)`;
    setStatus(`$(credit-card) DS: ${text}`, 'error', tooltip, 'deepseekBalance.refresh');
  } else if (level === 'low') {
    tooltip += `\n⚠ Баланс ниже порога ${cfg.lowThreshold} CNY`;
    setStatus(`$(credit-card) DS: ${text}`, 'warn', tooltip, 'deepseekBalance.refresh');
  } else {
    setStatus(`$(credit-card) DS: ${text}`, undefined, tooltip, 'deepseekBalance.refresh');
  }

  // One-time notification per level crossing.
  if (level !== 'none' && level !== lastLevel) {
    const msg =
      level === 'critical'
        ? `⚠ Баланс DeepSeek почти исчерпан: ${text} (≈ ${fmtMoney(totalCNY, 'CNY')})`
        : `⚠ Баланс DeepSeek ниже порога: ${text} (≈ ${fmtMoney(totalCNY, 'CNY')}, порог ${cfg.lowThreshold} CNY)`;
    void vscode.window.showWarningMessage(msg);
  }
  lastLevel = level;

  if (interactive) {
    void vscode.window.showInformationMessage(`Баланс DeepSeek: ${text} (≈ ${fmtMoney(totalCNY, 'CNY')})`);
  }
}

function setStatus(text: string, level: 'warn' | 'error' | undefined, tooltip: string, command: string): void {
  statusBar.text = text;
  statusBar.tooltip = tooltip;
  statusBar.command = command;
  statusBar.backgroundColor =
    level === 'error'
      ? new vscode.ThemeColor('statusBarItem.errorBackground')
      : level === 'warn'
        ? new vscode.ThemeColor('statusBarItem.warningBackground')
        : undefined;
  statusBar.show();
}

function currencySymbol(currency: string): string {
  if (currency === 'USD') return '$';
  if (currency === 'CNY') return '¥';
  return `${currency} `;
}

async function setApiKey(): Promise<void> {
  const input = await vscode.window.showInputBox({
    prompt: 'Вставьте API-ключ DeepSeek (sk-...)',
    password: true,
    ignoreFocusOut: true,
  });
  if (!input) return;
  const key = input.trim();
  if (!/^sk-/i.test(key)) {
    const proceed = await vscode.window.showWarningMessage(
      'Ключ не похож на ключ DeepSeek (ожидается sk-...). Сохранить как есть?',
      'Сохранить',
    );
    if (proceed !== 'Сохранить') return;
  }
  await extContext.secrets.store(SECRET_KEY, key);
  lastLevel = 'none';
  void vscode.window.showInformationMessage('Ключ DeepSeek сохранён в SecretStorage VS Code.');
  await update(false);
}

async function clearApiKey(): Promise<void> {
  await extContext.secrets.delete(SECRET_KEY);
  void vscode.window.showInformationMessage('Ключ DeepSeek удалён из SecretStorage.');
  await update(false);
}
