# DeepSeek Balance

Отслеживание баланса API DeepSeek в VS Code и Claude Code.

## Состав

```
deepseek-balance/
├── extension/                  # расширение VS Code
│   ├── src/extension.ts        # статус-бар, поллинг, SecretStorage
│   └── deepseek-balance-0.1.0.vsix
└── claude-code/
    └── ds-balance.js           # один скрипт для statusLine и Stop-хука
```

## Расширение VS Code

1. Установка: VS Code → Extensions → `⋯` → *Install from VSIX…* → `extension/deepseek-balance-0.1.0.vsix`
   (или открыть `extension/` в VS Code и нажать F5 — режим разработки)
2. `Cmd+Shift+P` → **DeepSeek Balance: Set API Key** — ключ хранится в SecretStorage
   (альтернатива: переменная окружения `DEEPSEEK_API_KEY`)
3. Баланс появится в статус-баре: `$(credit-card) DS: $4.18`

Поведение:
- обновление каждые `deepseekBalance.refreshIntervalMinutes` (по умолчанию 5), при фокусе окна, по клику на строку и командой **Refresh**
- показываются обе валюты, если их баланс ненулевой: `DS: ¥110.00 + $4.18` (отрицательные строки валют скрываются, но учитываются в сумме)
- пороги — в юанях, сравниваются с суммой балансов (USD конвертируется по курсу): ниже `lowBalanceThreshold` (10) — жёлтая подсветка + разовое уведомление; ниже `criticalBalanceThreshold` (1) или `is_available: false` — красная
- курс USD→CNY: автоматически (open.er-api.com, кэш 12 ч) или вручную через `deepseekBalance.usdCnyRate`
- tooltip: разбивка по валютам, сумма в юанях, курс и время обновления

Пересборка после правок: `cd extension && npm run compile && npx vsce package`.

## Интеграция с Claude Code

Уже настроено в `~/.claude/settings.json`:

- **statusLine** — строка `DS $4.18` внизу интерфейса Claude Code.
  Видна в терминальном режиме (TUI): в обычном терминале и в VS Code через
  «Claude Code: Open in Terminal». В графической панели расширения
  не отображается (такого API у расширения нет).
- **Stop-хук** — после каждого ответа проверяет баланс и пишет в чат
  предупреждение, если он ниже порога. Работает и в терминале,
  и в графической панели.

Ключ скрипт берёт из окружения Claude Code: `DEEPSEEK_API_KEY`, либо
`ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_API_KEY`, если `ANTHROPIC_BASE_URL`
указывает на DeepSeek (реальный ключ Anthropic в DeepSeek не уйдёт).

Настройка переменными окружения:

| Переменная | По умолчанию | Назначение |
|---|---|---|
| `DEEPSEEK_BASE_URL` | хост из `ANTHROPIC_BASE_URL` | Базовый URL API |
| `DEEPSEEK_BALANCE_THRESHOLD` | 10 | Порог предупреждений, в CNY (сумма валют, USD конвертируется) |
| `DEEPSEEK_USD_CNY_RATE` | автоматически | Зафиксировать курс USD→CNY вместо автообновления |
| `DEEPSEEK_BALANCE_HOOK_ALWAYS=1` | выкл | Показывать баланс после каждого ответа, а не только при низком |

Чтобы переменные подхватились хуками, добавьте их в `env`-блок
`~/.claude/settings.json`. Ответы API кэшируются на 60 секунд.

Режимы скрипта: `--json` (данные), `--statusline` (короткая строка
с ANSI-цветами), `--hook` (предупреждение для транскрипта).

## Ограничения

- у DeepSeek есть только эндпоинт суммарного баланса: истории расходов
  и стоимости отдельной сессии в API нет
- обновление по таймеру — push-уведомлений у DeepSeek нет
- курс USD→CNY обновляется раз в 12 часов; если API курсов недоступен,
  используется последний известный курс или 7.2 (переопределяется
  через `DEEPSEEK_USD_CNY_RATE` / `deepseekBalance.usdCnyRate`)
