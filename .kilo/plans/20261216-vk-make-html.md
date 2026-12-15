chore(vk): add make target for HTML response diagnostics

## План

- Добавить `make html` для установки и запуска VK-сервиса с HTML-дампом и просмотра журнала. Обычная установка должна выключать дамп.

## Отчёт

- `make html` передаёт `LR_VK_LOG_HTML=1` установщику, который записывает флаг в unit systemd. `make install` возвращает значение `0`.
- `make -n html`, `make -n install`, `bash -n lunarreturns-install.sh` и `git diff --check` прошли. Сервис не перезапускался.
