chore(vk): log HTTP metadata and attachment signatures

## План

- Добавить в `download-complete` статус, тип, длину, диапазон и сигнатуру ответа без записи URL и исходных байтов.
- Проверить в тесте частичный MP4 и HTML-ответ; не менять обработку скачивания.

## Отчёт

- `download-complete` включает HTTP-статус, нормализованные `Content-Type`, `Content-Length`, `Content-Range` и метку сигнатуры (`mp4`, `ebml`, `html`, `unknown`). Исходные байты и URL не пишутся, скачивание и конвертация не изменены.
- Все 43 теста VK-медиатеки с системным ffmpeg/ffprobe прошли, включая `206` с частичным MP4 и `200` с HTML. Проверка синхронности, `/start` и `/today` в обоих офлайн-REPL и `git diff --check` прошли.
