# 2.5 Zone Climate — Standalone BMW MGU (ID7) App

Полностью автономное приложение **2.5 Zone Climate** (`v0.3.4`) для **BMW MGU iDrive 7 (`1920×720`, `mgu-render/1`, Node.js 8)** с визуальным слоем MGU22 OEM, одноэкранным интерфейсом управления климатом (плюс временная вкладка `Debug` для предрелизного тестирования) и рабочим управлением задней заслонкой стратификации (`IHKA4` `0x78` / `IHKA_G05` `0F2830`, PN `64115B3ED63` / `64115B79352`) через сервис-программу UDS `RoutineControl 0x31` (`A122/0x17`).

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
- `dist/mgu-custom-apps.tar.gz` и `dist/mgu-custom-apps/` — готовый установочный комплект на ГУ (`deploy-car.sh`, `mgu-app-install.sh`, `mgu-renderd`, `mgu-inputgate.so`, `extract_sdk.js`, `apps/santtiaga_25ihka@0.3.4.mgu`, проверенный `KIT_SUMS`);
- `dist/santtiaga_25ihka@0.3.4.mgu` — пакет приложения для `mgu-app-install.sh`;
- `dist/santtiaga_25ihka@0.3.4.tgz` — пакет формата OAP/npm.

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

## Принцип работы и интерфейс (`v0.3.4`)

- **Концепция single-tab + временная вкладка `Debug`:** боковая панель `SelectionBar` содержит только основную вкладку **Climate** и временную предрелизную вкладку **Debug** (VIN, инвентарь ЭБУ, живые SOME/IP сигналы, UDS TX/RX аудит с таймстампами `receivedAt`, `Read Result (31 03)`, `Keep-Alive`, `Grab Catalog`, `Stop / Auto (31 02)`). Нижняя панель кнопок полностью убрана (`barH = 0`), верхняя полоса содержит только заголовок `2.5 Zone Climate` (без `Settings` и лишних вкладок).
- **Режим ожидания (`REAR CLIMA` выкл / `ARM IHKA` неактивна):** при запуске выполняется только чтение `22 F1 50` (проверка `0x78 IHKA_G05 / 0F2830`) и `22 F1 90` (VIN) без записи. В заголовке отображается `raw cabin temperature` (`Climate2.statusTemperatureInside`), шкала неактивна, а указатель показывает текущую температуру салона на диапазоне `16–28 °C`.
- **Сегментная градиентная шкала и управление шайбой iDrive (ZBE4):** 25 сегментов-параллелограммов несут цветовой градиент холод → нейтраль → тепло без боковых `-`/`+` и без нижней полосы. При активном `REAR CLIMA` шкала является **первым доступным для выбора элементом** фокуса шайбы iDrive и выделяется нативной безрамочной подсветкой MGU22 (`fx_buttonbarslider` / `id8_cursor`). При вращении шайбой действует скользящая задержка **1.2 с** (`ROTARY_DEBOUNCE_MS = 1200`), сбрасываемая на каждый щелчок — пока пользователь продолжает крутить, промежуточные команды `31 01` не отправляются (повторное нажатие шайбы подтверждает и отправляет выбор немедленно).
- **4 основные кнопки управления (отправка без задержки — 0 мс, с немедленной отменой отложенного таймера шайбы):**
  1. **MAX A/C** — заслонка в `0%` (`16.0 °C`, `0x00`).
  2. **MAX HEAT** — заслонка в `70%` (`28.0 °C`, `0x46`).
  3. **SYNC** — заслонка в `100%` (`0x64`).
  4. **REAR CLIMA** — включает и отключает `ARM IHKA` (перехват управления; выключение немедленно отправляет `31 02 A1 22 17` + `10 01` DefaultSession и возвращает управление колёсику `B58`). Отсутствие положительного UDS ACK не блокирует дальнейшее управление.

## Документация и тесты

- [Принцип работы задней заслонки и аудит `64115B3ED63` / `64115B79352`](docs/rear-stratification-damper.md)
- [Диагностика и сервис-программа `IHKA4` `A122/0x17`](docs/ihka-diagnostics.md)
- [Архитектура рендеринга MGU / ID7 / MGU22](docs/mgu-ui-architecture.md)
- [Отчёт реального E2E-теста `mgu-renderd` `1920×720`](docs/id7-real-test-report.md)
- [Происхождение и лицензия встроенного `kit/` (MIT)](kit/UPSTREAM.md)
