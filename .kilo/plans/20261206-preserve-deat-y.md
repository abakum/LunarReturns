fix(gedcom): preserve undated deaths across export and import

Reserve a qualifier in `deat_abt` for undated `DEAT Y`; retain the estimated year internally for the diagram, but export `DEAT Y` without DATE. Keep explicit dates (including BEF and BURI fallback) unchanged; do not reinterpret previously imported BEF. Preserve the undated marker in flat text and across `/trim1`, without exposing the computed boundary in exported titles or annotations. Keep a contradictory record undated without discarding the marker. No schema change.

Verify common import, both adapters, and real GED/flat round trips. Append results below after implementation.

## Отчёт

- Для `DEAT Y` без исходной даты используется `deat_abt = 20`. GEDCOM выдаёт `1 DEAT Y` без синтетической `DATE`, а `.ged.txt` использует обратимый сегмент `^Смерть: Y`. Место и причина смерти сохраняются. Внутренняя граница остаётся для диаграммы; при противоречивом ДР хранится только признак. Явные даты, ранее сохранённый `BEF` и схема не менялись.
- Прошли `node dev/event-time-check.mjs` (19 проверок), `node dev/sync-check.mjs`, `node dev/ged-note-check.mjs`, `node dev/trim-import-check.mjs`, `LR_VKOFF=1537 node dev/viewer-repl-check.mjs --hide-only` для обоих ботов и `git diff --check`. Деплой не выполнялся.
