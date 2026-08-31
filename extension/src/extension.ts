/**
 * DeepSeek Balance — shows the DeepSeek API balance in the VS Code status bar.
 *
 * Balance is fetched from GET {baseUrl}/user/balance and refreshed on a
 * timer, on window focus and manually. The API key lives in SecretStorage
 * (fallback: DEEPSEEK_API_KEY env var) and is never written to settings.
 */
import * as vscode from 'vscode';

const SECTION = 'deepseekBalance';
const SECRET_KEY = 'deepseekApiKey';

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

interface Config {
  baseUrl: string;
  intervalMs: number;
  lowThreshold: number;
  criticalThreshold: number;
  timeoutMs: number;
}

let extContext: vscode.ExtensionContext;
let statusBar: vscode.StatusBarItem;
let refreshTimer: NodeJS.Timeout | undefined;
let lastLevel: AlertLevel = 'none';
let lastUpdate: Date | undefined;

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
    const info = await fetchBalance(getConfig(), key);
    lastUpdate = new Date();
    renderBalance(info, interactive);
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

function renderBalance(info: BalanceInfo, interactive: boolean): void {
  const b = info.balance_infos[0];
  const total = b ? Number(b.total_balance) : 0;
  const cfg = getConfig();
  const symbol = b ? currencySymbol(b.currency) : '';
  const level: AlertLevel =
    !info.is_available || total <= cfg.criticalThreshold ? 'critical' : total < cfg.lowThreshold ? 'low' : 'none';

  let tooltip = b
    ? `Баланс DeepSeek: ${symbol}${total.toFixed(2)} ${b.currency}\n` +
      `— пополненный: ${symbol}${Number(b.topped_up_balance).toFixed(2)}\n` +
      `— грант: ${symbol}${Number(b.granted_balance).toFixed(2)}\n`
    : '';
  if (lastUpdate) tooltip += `Обновлено: ${lastUpdate.toLocaleTimeString()}\n`;
  tooltip += 'Клик — обновить';

  if (level === 'critical') {
    tooltip += `\n⚠ Баланс на исходе (порог ${cfg.criticalThreshold})`;
    setStatus(`$(credit-card) DS: ${symbol}${total.toFixed(2)}`, 'error', tooltip, 'deepseekBalance.refresh');
  } else if (level === 'low') {
    tooltip += `\n⚠ Баланс ниже порога ${cfg.lowThreshold} ${b?.currency ?? ''}`;
    setStatus(`$(credit-card) DS: ${symbol}${total.toFixed(2)}`, 'warn', tooltip, 'deepseekBalance.refresh');
  } else {
    setStatus(`$(credit-card) DS: ${symbol}${total.toFixed(2)}`, undefined, tooltip, 'deepseekBalance.refresh');
  }

  // One-time notification per level crossing.
  if (level !== 'none' && level !== lastLevel) {
    const msg =
      level === 'critical'
        ? `⚠ Баланс DeepSeek почти исчерпан: ${symbol}${total.toFixed(2)}`
        : `⚠ Баланс DeepSeek ниже порога: ${symbol}${total.toFixed(2)} (порог ${cfg.lowThreshold})`;
    void vscode.window.showWarningMessage(msg);
  }
  lastLevel = level;

  if (interactive) {
    void vscode.window.showInformationMessage(`Баланс DeepSeek: ${symbol}${total.toFixed(2)} ${b?.currency ?? ''}`);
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
