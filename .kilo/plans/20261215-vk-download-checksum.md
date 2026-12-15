chore(vk): log downloaded attachment size and SHA-256

## План

- Добавить размер и SHA-256 в `download-complete`, вычисляя хэш во время загрузки.
- Проверить запись журнала в тесте медиатеки.

## Отчёт

- `download-complete` пишет `bytes` и `sha256` до конвертации, не раскрывая URL или содержимое вложения. Хэш вычисляется в потоке без повторного чтения файла.
- `PATH=/usr/bin:/bin node dev/vk-voice-library-check.mjs --ffmpeg`: 42 теста прошли, включая проверку полей журнала в сценарии с кнопкой «Как звукозапись». `node dev/sync-check.mjs` и `git diff --check` также прошли.
