# 2.5 Zone Climate — Standalone BMW MGU (ID7) App

Полностью автономное приложение **2.5 Zone Climate** (`v0.2.2`) для **BMW MGU iDrive 7 (`1920×720`, `mgu-render/1`, Node.js 8)** с визуальным слоем MGU22 OEM и рабочим управлением задней заслонкой стратификации (`IHKA4` `0x78` / `IHKA_G05` `0F2830`, PN `64115B3ED63` / `64115B79352`) через сервис-программу UDS `RoutineControl 0x31` (`A122/0x17`).

Все зависимости рантайма, сборщика, пресобранного GPU-рендерера `mgu-renderd` и установщика на ГУ уже встроены внутри (`kit/` и `deploy/`) — сторонние репозитории не требуются.

## Быстрый старт на macOS (с нуля)

### 1. Сборка пакета и проверка тестов (1 команда)
Требуются только `python3` и `node` (без Docker):

```bash
./build.sh
```

Для русской локализации интерфейса:

```bash
./build.sh --language ru
```

Сборка создаст в `dist/`:
- `dist/mgu-custom-apps.tar.gz` и `dist/mgu-custom-apps/` — готовый установочный комплект на ГУ (`deploy-car.sh`, `mgu-app-install.sh`, `mgu-renderd`, `mgu-inputgate.so`, `extract_sdk.js`, `apps/santtiaga_25ihka@0.2.2.mgu`, проверенный `KIT_SUMS`);
- `dist/santtiaga_25ihka@0.2.2.mgu` — пакет приложения для `mgu-app-install.sh`;
- `dist/santtiaga_25ihka@0.2.2.tgz` — пакет формата OAP/npm.

> **Как работает BMW `oap-sdk`:** проприетарный `oap-sdk` BMW не хранится в публичном репозитории. При установке на голову `mgu-app-install.sh` автоматически извлекает `oap-sdk` из штатного приложения на вашем ГУ (например, `x_call`) с помощью встроенного Node 8–совместимого `extract_sdk.js`. При желании можно заранее положить локальный `oap-sdk/` в корень репозитория (`node kit/tools/extract_sdk.js /path/to/app.js oap-sdk`) и собрать с `./build.sh --require-sdk`.

### 2. Установка на BMW MGU с Mac (SSH или USB)

**Через SSH (прямо с Mac):**
```bash
HU=root@<IP_ГУ> ./deploy/push-to-car.sh check
HU=root@<IP_ГУ> ./deploy/push-to-car.sh install
```

**Через USB-флешку:** скопируйте папку `dist/mgu-custom-apps/` на флешку и выполните на ГУ от `root`:
```sh
cd /path/to/usb/mgu-custom-apps
sh deploy-car.sh check
sh deploy-car.sh install
```

Откат в сток одной командой: `sh deploy-car.sh restore`.

### 3. Загрузка в новый GitHub-репозиторий с нуля
```bash
git init -b main
git add .
git commit -m "Initial standalone 2.5 Zone Climate (BMW MGU ID7)"
git remote add origin https://github.com/<USER>/<NEW_REPO>.git
git push -u origin main
```

## Принцип работы управления задней заслонкой (`IHKA4` `0x78`)

- При запуске приложение выполняет чтение `22 F1 50` (определение ЭБУ, в т.ч. `0x78 0F2830 -> IHKA_G05`) и `22 F1 90` (VIN) без отправки команд записи.
- Как только подтверждён целевой блок `0x78 IHKA_G05 (0F2830)`, главный экран **Climate · Rear zone** и экран **IHKA service** сразу переходят в **рабочий live-режим (`IHKA4 READY`)**: шкала `16.0–28.0 °C` (`0–70%`), кнопки `-0.5°`, `+0.5°`, `0% Cold`, `35% Mid`, `70% Warm`, `Auto (31 02)` и `Read Result (31 03)` работают напрямую (тач + шайба ZBE4).
- При выборе позиции отправляется `31 01 A1 22 17 XX` (при NRC `0x7E`/`0x7F` автоматически открывается `10 03` Extended Session), а встроенный `3E 00` TesterPresent keep-alive (каждые 2 с, можно выключить на экране `IHKA service`) удерживает заданное положение заслонки до нажатия `Auto (31 02)` (который отправляет `31 02 A1 22 17` и возвращает `10 01` Default Session, отдавая управление колёсику `B58`).
- `SYNC (0x64)` защищён двойной блокировкой: сначала отправляется опорная команда `0%/35%/70%` (положительный ACK не обязателен), затем требуется ручной `Arm SYNC`; любые несовместимые ЭБУ (например, `IHKA_G11` / `0F21B0`) строго заблокированы от `0x31`.

## Документация и тесты

- [Принцип работы задней заслонки и аудит `64115B3ED63` / `64115B79352`](docs/rear-stratification-damper.md)
- [Диагностика и сервис-программа `IHKA4` `A122/0x17`](docs/ihka-diagnostics.md)
- [Архитектура рендеринга MGU / ID7 / MGU22](docs/mgu-ui-architecture.md)
- [Отчёт реального E2E-теста `mgu-renderd` `1920×720`](docs/id7-real-test-report.md)
- [Происхождение и лицензия встроенного `kit/` (MIT)](kit/UPSTREAM.md)
