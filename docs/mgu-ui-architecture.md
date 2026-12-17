# Технические требования и принципы отрисовки интерфейса BMW MGU

Анализ выполнен по двум взаимодополняющим репозиториям экосистемы MGU:
- `cauliflowermossgrape/idrive7-apps` ([README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/README.md)) — SDK-фреймворк, набор прикладных OAP-приложений, эмулятор (WASM/WebGL2) и интеграция GPU-рендерера для центрального дисплея (CID).
- `robertnisipeanu/idrive-apps` ([README.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/README.md)) — общий рендерер приборной панели и HUD (`cluster-render` на RAMSES 19/27 + DCSM), видеоконвейер проекции карт CarPlay/Android Auto (`waze-on-cluster`), эталонное чистое RHMI-приложение (`robertn_waze_cluster`) и инструментарий сборки/упаковки OAP.

---

## 1. Архитектура платформы и системные требования MGU

### 1.1. Аппаратная и ОС-среда

| Параметр | Значение / ограничение | Источник |
|---|---|---|
| **CPU / Архитектура** | Intel Apollo Lake, `x86-64` | [README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/README.md#L472-L474) |
| **GPU (CID)** | Intel HD Graphics 505 (`i915` / Mesa, EGL + OpenGL ES 2 / 3, DRM/GBM `/dev/dri/renderD128`) + аппаратный декодер/VPP Intel Media SDK / VAAPI | [README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/README.md#L474), [README.mgu-render.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/README.mgu-render.md#L120-L124), [README.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/waze-on-cluster/README.md#L35-L37) |
| **ОС и окружение** | Linux 4.14 (`-apl`), `systemd`, BusyBox userland; корневая ФС `/` — **read-only**, записываемые разделы: `/var/opt` (eMMC), `/var/opt/hdshare` (~90 ГБ HDD), `/tmp` и `/dev/shm` (`tmpfs` в RAM) | [README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/README.md#L475-L476), [mgu.js](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/runtime/mgu.js#L49-L53) |
| **Идентификация ГУ** | Параметр ядра `hwvariant=` в `/proc/cmdline` (отсутствие или конфликт двух значений — сервис отказывается работать) | [`head_unit_rule`](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/src/head_unit.cpp#L20-L44) |
| **Композиторы (CID)** | `winston` (`wayland-0`, COVESA `wayland-ivi-extension`) + встроенный композитор `HmiMain3D` (`wayland-1`, только iDrive 7) | [mgu-render.conf](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/mgu-render.conf#L20-L39) |
| **Межпроцессная шина** | **SOME/IP** (`libvsomeip3.so.3.1.34` на ID7, `libvsomeip.so.2` внутри RAMSES 27 на ID8) с включённым `check_credentials` (политики по UID/GID) + **joynr** (порты `4242`/`4243`) для OAP/RHMI; каталог интерфейсов: `/etc/oap/someip/someip-interfaces.json` | [README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/README.md#L499-L505), [DCSM.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/dcsm/DCSM.md#L5), [ABI27.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/abi/ABI27.md#L84-L91) |
| **Медиа/камеры** | Ethernet `socnet0` с VLAN (`vlan73` для тачскрина), аудио/видео по AVB (`igb_avb`, вне стандартного стека Linux) | [README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/README.md#L478), [README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/README.md#L615-L623) |

### 1.2. Требования к нативным бинарникам (C / C++)

1. **Строгий toolchain и ABI:** сборка в контейнере **Ubuntu 18.04 (`linux/amd64`)**, `gcc 7.5`, **glibc <= 2.27**, **`libstdc++` (GLIBCXX <= 3.4.24, CXXABI <= 1.3.11)**, загрузчик `/lib/ld-linux-x86-64.so.2` ([DCSM.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/dcsm/DCSM.md#L205-L236), [README.mgu-render.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/README.mgu-render.md#L312-L313)).
2. **Запрет на `libc++`:** штатная `libvsomeip3` принимает `std::string`, `std::shared_ptr` и `std::function` по виртуальному интерфейсу. У `libc++` и `libstdc++` несовместимы размеры и манглинг (`std::__1` vs `std::__cxx11`), что приводит к молчаливой порче памяти в рантайме ([DCSM.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/dcsm/DCSM.md#L209-L219)).
3. **Линковка через stub-библиотеки без фирменных бинарников в репозитории:** используются списки экспортируемых символов (`abi/*.symbols`) и скрипт `ramses_abi.py` с обязательной проверкой `check-imports` ([ABI.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/abi/ABI.md#L24-L36), [ABI27.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/abi/ABI27.md#L24-L42)).
4. **Раздельные процессы для RAMSES 19 и RAMSES 27:** библиотеки `libramses...so.19.0` (ID7) и `libramses...so.27.0` (ID8) экспортируют одинаковые символы в пространстве имён `ramses::` и не могут сосуществовать в одном процессе; лаунчер `cluster-render` запускает либо `cluster-render-idrive7`, либо `cluster-render-idrive8` ([ABI27.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/abi/ABI27.md#L46-L48), [README.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/README.md#L401-L403)).
5. **Учётные записи (UID/GID) и права:**
   - **OAP-приложения:** индивидуальные UID от `12203` (кастомные `12221..12299`), общая группа `tm_oap_app` (`12202`), позволяющая подключаться к сокетам рендереров ([README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/README.md#L520), [README.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/README.md#L50-L53)).
   - **`mgu-render` / `mgu-renderd`:** `root:mgu_wayland` — `root` нужен для `nftables` (перехват тач-пакетов) и чтения `RemoteHmiApplication` по SOME/IP, `mgu_wayland` — для доступа к сокету композитора `winston` ([README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/README.md#L128)).
   - **`cluster-render` и `waze-on-cluster`:** `User=hmi_5000`, `Group=hmi_5000` (UID/GID `5000`, с дополнительной группой `mgu_someip` = `902`). **Только `hmi_5000`** (и `nav_didui` 6031 на ID8) имеет право по политике vsomeip запрашивать `Dcsm2` (`0xB05F`) и предлагать RAMSES-сервисы (`0xB05A..0xB05E` на ID7, `0xB0BE`/`0xB0A3` на ID8); `root` на ID8 явно запрещён ([DCSM.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/dcsm/DCSM.md#L188-L203), [ABI27.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/abi/ABI27.md#L84-L94)).

### 1.3. Требования к JS-рантайму и упаковке OAP-приложений

1. **Node.js 8 (`>= 8.7.0`, на MGU 2019 встречается `8.9.4`):**
   - Нет `fs.mkdirSync(..., { recursive: true })`, нет `module.builtinModules` (приходится брать `process.binding('natives')`), нет опциональной цепочки `?.`, nullish coalescing `??` и новых методов массивов/строк ([mgu.js](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/runtime/mgu.js#L63), [oap_link.js](https://github.com/robertnisipeanu/idrive-apps/blob/main/tools/oap_link.js#L75-L78), [package.json](https://github.com/robertnisipeanu/idrive-apps/blob/main/apps/robertn_waze_cluster/package/package.json#L35-L37)).
   - Один процесс Node занимает ~10 МБ RAM; рекомендуется минимизировать количество Node-демонов ([README.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/waze-on-cluster/README.md#L323-L324)).
   - Сборщик мусора в Node 8 освобождает буферы PNG/Canvas лениво — при программном рендеринге необходимо принудительно вызывать `global.gc()` каждые несколько кадров, иначе платформа убьёт процесс по лимиту памяти ([mgu.js](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/runtime/mgu.js#L843-L845)).
2. **Структура OAP-пакета (`.tgz` / `.mgu`):**
   - `package.json` — обязателен блок `oapAppSettings`: `maxDiskUsage` (20–25 МБ), `cpuLimit` (50–60%), `memoryThresholdKB` (150–192 МБ), `priority`, `visibility: "FOREGROUND"`, `latencyClass: "FOREGROUND"`, уникальный 4-символьный `loggingId` (у BMW — `OA1x`, у кастомных — например, `OA93..OA9F` или `WOCA`), `someipManifest: "manifest.json"`, а также флаг `"mguLocalOnly": true` (исключает отправку сведений о кастомном приложении на бэкенд BMW) и опционально `"mguAppStartType": "autostart"` ([build.py](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/tools/build.py#L632-L646), [package.json](https://github.com/robertnisipeanu/idrive-apps/blob/main/apps/robertn_waze_cluster/package/package.json#L7-L18), [oap_pack.js](https://github.com/robertnisipeanu/idrive-apps/blob/main/tools/oap_pack.js#L118-L129)).
   - `manifest.json` — декларация запрашиваемых SOME/IP `proxies` и `services`. При установке `MainApp` генерирует по нему `someipInterfaces/*.json` и `acl.json`, сверяя **каждое** поле/метод/событие/инстанс с `/etc/oap/someip/someip-interfaces.json`: запрос `r` (read) на поле без getter или отсутствующее поле приводит к отказу установки всего приложения ([build.py](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/tools/build.py#L413-L422), [README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/README.md#L755-L762)).
   - `permissions.json` — joynr DAC-таблицы (`masterAccessTable` на `OAPController`, `AppStatus`, `AppStart`, `PrivateEntryPoint`; `masterRegistrationTable` на `HeartbeatMonitor`) с шаблоном `${APPNAME}` ([permissions.json](https://github.com/robertnisipeanu/idrive-apps/blob/main/apps/robertn_waze_cluster/package/permissions.json#L1-L75)).
   - `config/base.json` — обязательно включать `rhmiLoadingEnabled: true` и `entryPointLoadingEnabled: true` (в новых `oap-sdk` 27.x без них экраны RHMI не создаются и приложение не открывается) ([build.py](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/tools/build.py#L651-L655), [README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/README.md#L941-L946)).
   - `npm-shrinkwrap.json`, `rhmiData/`, опционально `rhmiDataStartWidget/`, `javascript/` и `oap-sdk` (извлекаемый/линкуемый из донорского пакета на самом ГУ через `extract_sdk.js` или `oap_link.js`, т.к. проприетарный SDK BMW в репозиториях не распространяется) ([oap_link.js](https://github.com/robertnisipeanu/idrive-apps/blob/main/tools/oap_link.js#L4-L53)).
   - **Нюансы архивации (`tar`/`gzip`):** штатный `tar` на ГУ не переносит macOS xattrs (`._*`, `.DS_Store`), нужен чистый формат `ustar` (0:0, права `0644`); в заголовке `gzip` нельзя писать реальный `mtime` (поле 32-битное — на ГУ с часами, ушедшими за 2106 год, сборка падала, поэтому ставят `mtime=0` или фиксированную дату) ([oap_pack.js](https://github.com/robertnisipeanu/idrive-apps/blob/main/tools/oap_pack.js#L5-L25), [`gz_header_free`](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/tools/build.py#L841-L845)).
3. **Provisioning и жизненный цикл OAP:**
   - Без записи в подписанном файле `/var/opt/public/tm/tm_12000/data/prov/ProvSigned.xml` `MainApp` скрывает приложение; обходится через bind-mount пропатченного `main.js` поверх оригинала с fallback на `custom_apps.json` (read-only раздел не модифицируется) ([README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/README.md#L528-L531), [README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/README.md#L695-L705)).
   - **Жёсткий `CorruptAppsHandler`:** аварийный выход OAP-приложения на первый раз **стирает его папку `data/`**, на второй — **удаляет приложение**. Нельзя убивать процесс приложения вручную (`kill`) или делать `process.exit(1)` при некритичных ошибках запуска; перезапуск делается через `systemctl restart oapcontroller` ([README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/README.md#L532-L535), [mgu.js](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/runtime/mgu.js#L683-L689), [robertn_waze_cluster.js](https://github.com/robertnisipeanu/idrive-apps/blob/main/apps/robertn_waze_cluster/src/robertn_waze_cluster.js#L728-L732)).
   - При старте на переднем плане приложение обязано вызвать `registerActive()` до/при `initialized()` и далее репортить `registerHmiVisible()` / `unregisterHmiVisible()` + `registerInactive()`, иначе `MainApp` принудительно остановит процесс ([robertn_waze_cluster.js](https://github.com/robertnisipeanu/idrive-apps/blob/main/apps/robertn_waze_cluster/src/robertn_waze_cluster.js#L196-L201), [robertn_waze_cluster.js](https://github.com/robertnisipeanu/idrive-apps/blob/main/apps/robertn_waze_cluster/src/robertn_waze_cluster.js#L492-L501), [mgu.js](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/runtime/mgu.js#L702-L709)).

---

## 2. Общая схема всех контуров отрисовки интерфейса

В MGU существует **три принципиально разных контура вывода графики**, которые в этих двух репозиториях комбинируются в единую архитектуру:

```mermaid
flowchart LR
    subgraph App["OAP-приложение (Node.js 8, oap-sdk)"]
        JS["Логика UI и данные SOME/IP"]
        Rec["Recorder (векторные draw-ops)"]
        Soft["canvas.js -> PNG (fallback)"]
    end

    subgraph CID["Центральный дисплей (CID: 1920x720 ID7 / 2880x960 ID8)"]
        HMI["HmiMain3D / Hmi8 (RHMI виджеты + skin BMW)"]
        MR["mgu-render / mgu-renderd (C, OpenGL ES 2)"]
        W0["Winston Wayland (wayland-0, ivi layer)"]
        W1["HmiMain3D Wayland (wayland-1, ivi 0x500)"]
    end

    subgraph Cluster["Приборная панель (KOMBI) и HUD"]
        CR["cluster-render (C++, hmi_5000, RAMSES 19/27)"]
        WOC["waze-on-cluster (AVB RTP -> VAAPI H.264)"]
        KOMBI["KOMBI / HUD (GPU приборки, DCSM слоты)"]
    end

    JS -->|"joynr: DataModel/PropertyUpdate"| HMI
    JS -->|"PNG в /tmp + ResourceBundle"| HMI
    JS --> Rec -->|"Unix socket (binary ops)"| MR
    Rec -.->|"fallback без рендерера"| Soft --> HMI
    MR -->|"layer: eglSwapBuffers (60 fps)"| W0
    MR -->|"embed: GBM dmabuf / wl_shm"| W1 --> HMI
    JS -->|"Unix socket (JSON+F+M)"| CR
    WOC -->|"4:2:0 YUV (memfd shm / F)"| CR
    CR -->|"RAMSES сцены + Dcsm2/DCSM (бюджет <= 5500 KB/s)"| KOMBI
```

---

## 3. Контур 1: Штатный Remote HMI (RHMI) и виджеты домашнего экрана

### 3.1. Двухслойная модель RHMI

Приложение **не рисует виджеты само** — оно передаёт декларативное описание экранов, а `HmiMain3D` (ID7) или `Hmi8` (ID8) рендерит их в нативном скине BMW ([rhmi-widgets.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/docs/rhmi-widgets.md#L3-L42)):

1. **Статический слой (`rhmiData/`):**
   - `application.json` — UUID приложения, бандлов строк/ресурсов, пути к `uiDescriptions` (для `ID7` и `ID8`), `variantGroups` (33 локали в `texts/*.json` + иконка `140x140` PNG в `images/`) и массив `entryPoints` (плитка в меню Apps: `insertionStateId: 20974`, `insertionFocusId: 2`, `insertionMode: "INSERT_BELOW"`, `private: false`) ([application.json](https://github.com/robertnisipeanu/idrive-apps/blob/main/apps/robertn_waze_cluster/package/rhmiData/application.json#L1-L54), [build.py](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/tools/build.py#L763-L795)).
   - `uiDescriptions/<HMI>/application.xml` — дерево `<container>` (`state`, `overlay`, `popUp`, `icPopUp`, `hudPopUp`, `logical`...) -> `<layoutGroup>` (`Titlebar`, `List`, `Bar`) -> `<component id type widget>` + `<property id value>`.
   - `uiDescriptions/<HMI>/uiDescription.json` (`schemaVersion: "1.3.0"`) — маппинг тех же ID на имена компонентов, дефолтные свойства, ячейки (`cells`) и строки (`rows`).
2. **Динамический слой (runtime по joynr):**
   - Каждый компонент — это **таблица (строки × именованные ячейки)**. Обновление идёт пакетами `DataModelUpdate` / `PropertyUpdate` через `component.setValue(row, cell, value, valueType)`, `setProperty`, `setRowCount` ([rhmi-widgets.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/docs/rhmi-widgets.md#L38-L41), [rhmi-widgets.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/docs/rhmi-widgets.md#L110-L145)).
   - Типы значений (`ParameterMapValueTypes`): `Text` (0), `Asset` (1), `UInt` (2), `SInt` (3), `Float` (4), `Bool` (5), `Enum` (6), `TextAlignment` (7), `Alignment` (8), `CuttingStyle` (9), `Color` (10), `TextFormat` (11), `FontStyle` (12), `Clear` (13), `Reset` (14) ([rhmi-widgets.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/docs/rhmi-widgets.md#L117-L132)).

### 3.2. Проверенные шаблоны виджетов (`widget="LT_..."`) и различия ID7 / ID8

| Назначение | iDrive 7 (`application.xml`) | iDrive 8 (`Hmi8`) | Ячейки и свойства |
|---|---|---|---|
| Экран с графикой | `LT_State_Laptimer` | `LT_State_Wide_List` | Группы `List` (картинка) + `Bar` (на ID8 нет `Bar`, кнопки идут в `List`) |
| Широкий экран меню/настроек | `LT_State_Wide` | `LT_State_Wide_List` | На ID8 **нельзя** ставить `ParentState` (id `9`), т.к. Hmi8 отклоняет вложенных родителей и BACK закрывает родителя |
| Встраиваемая GPU-страница | `LT_State_A4A_WelcomeApp` | не поддерживается | Сгенерированный шаблон монтируется поверх `/mnt/dataro/data/hmi/bmw/widget` |
| Картинка | `label` + `LT_Label_1Graphic_Scalable` | `label` (без `widget`) | Ячейка `Graphic` (`Asset` / `ResourceId`), `Focusable=0` |
| Кнопка списка / двухстрочная | `button` + `LT_Button_1Row` / `LT_Button_2Row_2Text` / `LT_Button_1Row_2Col7030_2Text` | `button` + `LT_Button_MediaEntry_1Row` | ID7: `Text` / `Text1stRow`+`Text2ndRow` / `Text1stCol`+`Text2ndCol`. ID8: `PrimaryText`, `FrequencyText` (+ булевы `FrequencyVisible`, `IconVisible`, `ProgressVisible`, `IsPlaying`) |
| Кнопка нижней панели | `button` + `LT_Button_1Row_Laptimer` | `LT_Button_MediaEntry_1Row` | **Обязательно `Focusable=3`** (иначе HMI не шлёт события `focus` при вращении шайбы iDrive) |
| Чекбокс | `checkBox` + `LT_CheckBox_1Row` | `LT_Button_MediaEntry_1Row` | ID7: `eParam_RowSelected` (`Bool`); ID8: эмуляция строкой `On`/`Off` в `FrequencyText` |
| Выпадающий список | `dropDownMenu` + `LT_DropDownMenu_1Row_2Col3070` | отсутствует (циклическая кнопка) | `HeaderText`, `SelectedItem` (`UInt`), строки с `ItemText`; `setEnabled` нет — только `setProperty('Enabled', ...)` |
| Ползунок | `slider` + `LT_Slider_LeftJustified_Fill_Steps` | — | `TextDescription`, `Value` (`SInt`, писать через `setStepValue`), событие `changed` |
| Заголовок / обычный текст | `label` + `LT_Label_Header_1Row` / `LT_Label_1Row` / `LT_ScrollLabel_UnlimitedRow_TextDyn` | `label` + `LT_ScrollLabel` | Строка до ~90 символов (`ROW_CHARS`), без переносов |

Источники: [build.py](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/tools/build.py#L94-L141), [build.py](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/tools/build.py#L305-L330), [application.xml](https://github.com/robertnisipeanu/idrive-apps/blob/main/apps/robertn_waze_cluster/package/rhmiData/uiDescriptions/ID7/application.xml#L5-L175), [robertn_waze_cluster.js](https://github.com/robertnisipeanu/idrive-apps/blob/main/apps/robertn_waze_cluster/src/robertn_waze_cluster.js#L516-L557), [rhmi-widgets.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/docs/rhmi-widgets.md#L99-L107).

### 3.3. Критические особенности и «подводные камни» RHMI

- **Ограничение на Unicode в `Text`:** прямая передача не-ASCII строк через `setValue(..., 'Text')` ненадёжна на прошивке MGU. Для кириллицы/CJK и спецсимволов `idrive7-apps` выделяет пул до `256` динамических слотов (`SID_CN_DYNAMIC_0000..0255`) в `StringBundle` (`bundle.setStrings(...)` -> `setValue(..., sid, 'StringId')`). Общий бюджет строк одного приложения в HMI — **не более 1024** (ID7 + ID8 + динамические слоты) ([hmi-text.js](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/runtime/hmi-text.js#L1-L22), [build.py](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/tools/build.py#L626-L627)).
- **Динамические изображения (PNG-путь и QR-коды):**
  1. Писать файлы в RAM (`/tmp/mgu-frames-...` или `/dev/shm/...`) с правами папки `0755` и файла `0644` (иначе HMI вернёт `RESOURCE_ERROR`), с атомарной записью `tmp -> rename`, чтобы не изнашивать eMMC и не отдать битый файл ([mgu.js](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/runtime/mgu.js#L49-L81), [robertn_waze_cluster.js](https://github.com/robertnisipeanu/idrive-apps/blob/main/apps/robertn_waze_cluster/src/robertn_waze_cluster.js#L653-L674)).
  2. Использовать уникальные имена на каждый запуск (`RUN_TAG`) и ротацию из 4 файлов: HMI кэширует состояние по пути файла и загружает PNG асинхронно **после** возврата `setValue`. Удалять старый `ResourceHandle` нужно с задержкой в 2 кадра, иначе экран мигает чёрным на ~0.5 с ([mgu.js](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/runtime/mgu.js#L395-L441)).
  3. Пропускать перекодировку идентичных кадров (`px.equals(st.lastPx)`), но переотправлять при повторном показе экрана или каждые 5 с. На Atom CPU кодирование одного PNG `1600x520` занимает ~60–100 мс, что ограничивает штатный путь до **4–15 fps** ([README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/README.md#L44-L48), [mgu.js](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/runtime/mgu.js#L413-L417)).
- **События и дедупликация:** нажатия могут приходить одновременно в `comp.on('action')` и `rhmi.on('userEvent')` — нужна дедупликация (~400 мс) ([robertn_waze_cluster.js](https://github.com/robertnisipeanu/idrive-apps/blob/main/apps/robertn_waze_cluster/src/robertn_waze_cluster.js#L294-L301), [robertn_waze_cluster.js](https://github.com/robertnisipeanu/idrive-apps/blob/main/apps/robertn_waze_cluster/src/robertn_waze_cluster.js#L382-L387)). При переключении страниц внутри одного приложения старая скрывается раньше показа новой — требуется задержка скрытия (`HIDE_SETTLE_MS = 800 мс`) ([robertn_waze_cluster.js](https://github.com/robertnisipeanu/idrive-apps/blob/main/apps/robertn_waze_cluster/src/robertn_waze_cluster.js#L434-L465)). При `restoreHmi` нужно сбросить кэш отправленных значений и переотправить всю страницу целиком ([robertn_waze_cluster.js](https://github.com/robertnisipeanu/idrive-apps/blob/main/apps/robertn_waze_cluster/src/robertn_waze_cluster.js#L316-L322)).
- **Видимость и `entryPoint`:** приложение **не должно** перезаписывать имя и иконку публичной плитки на свои локальные бандлы — они исчезают при остановке процесса, оставляя пустую плитку в меню ([robertn_waze_cluster.js](https://github.com/robertnisipeanu/idrive-apps/blob/main/apps/robertn_waze_cluster/src/robertn_waze_cluster.js#L396-L414)).
- **Виджет домашнего экрана (`startWidget`):** отдельный каталог `rhmiDataStartWidget/` (`type: "StartWidget"`, `logical` контейнер + компонент `startWidget` с шаблоном, например `LT_Table_OnlineApps_DriveRecorderWidget`, картинка `384x256` в ячейку `BackgroundImage1`). Каждый размещённый виджет — отдельный `spawnId` (`widgetSize === 1` — малый, иначе большой). Доля CPU на кодирование PNG виджета искусственно ограничена `WIDGET_CPU = 15%`, текстовые ячейки виджета — только ASCII (отдельный `StringBundle`) ([build.py](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/tools/build.py#L524-L593), [mgu.js](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/runtime/mgu.js#L451-L621), [mgu.js](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/runtime/mgu.js#L676-L680)).

---

## 4. Контур 2: Аппаратная отрисовка на центральном дисплее (`mgu-render` / `mgu-renderd`)

Чтобы обойти лимит PNG-слайдшоу и получить **60 fps** на Intel HD 505, приложения используют общий системный демон-рендерер на C + OpenGL ES 2 ([README.mgu-render.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/README.mgu-render.md#L1-L65), [README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/README.md#L42-L87)).

### 4.1. Два режима размещения на экране (Placements)

| Режим | Композитор и Wayland-поверхность | Геометрия (ID7 / ID8) | Как работает вывод и взаимодействие с HMI |
|---|---|---|---|
| **`layer`** (универсальный) | `winston` (`wayland-0`), собственный IVI-слой (`0x4d520000+slot` у `mgu-render`, `0x4d470000+slot` у community-версий), `eglSwapBuffers` по vsync (`wl_surface.frame`) | ID7: экран `1920x720`, рабочая область `108,82,1790,638` (левая колонка `x 0..84` и правый угол статуса `x >= 1340, h=76` оставляются прозрачными). ID8: `2880x960`, область `0,76,2880,764` | Поверхность поверх HMI с **пустым input region**; при отсутствии тач-диверта касания и контроллер проходят в штатный экран снизу. Автоматически скрывается, если поверх открыт попап, активна камера (`yield_surfaces`: `0x197, 0x198, 0x19d, 0x19f`), другое приложение на переднем плане (`foreground_gate.js` проверяет `ROOT_APP` в `RemoteHmiApplication`/`RemoteHmiApplication2` по `SO_PEERCRED` UID) или приложение молчит > 3 с (watchdog) |
| **`embed`** (внутри страницы HMI, только ID7) | Встроенный композитор `HmiMain3D` (`wayland-1`), IVI-поверхность `0x500` | ID7: бокс `104,88,1796,632` внутри шаблона `LT_State_A4A_WelcomeApp` | Заголовок HMI, попапы, камера, кнопки BACK и HOME работают полностью нативно. **Два пути буферизации:** 1) **zero-copy**: рендер в 3 линейных `XRGB8888` GBM dmabuf FBO -> `wl_drm.create_prime_buffer` (нужен `EGL_EXT_image_dma_buf_import` + `wl_drm` v2 PRIME); 2) **readback**: offscreen FBO -> PBO (GLES 3) -> `wl_shm` (4 буфера). Смешивать пути в одном запуске HMI нельзя (композитор меняет R и B местами после `wl_shm`) |

Источники: [README.mgu-render.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/README.mgu-render.md#L23-L36), [README.mgu-render.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/README.mgu-render.md#L116-L135), [PROTOCOL.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/PROTOCOL.md#L192-L215), [mgu-render.conf](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/mgu-render.conf#L20-L57), [display.js](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/runtime/display.js#L55-L90).

### 4.2. Принципы графического движка (`gfx.c`) и протокола

1. **Единый мега-шейдер и аналитическое сглаживание (Analytic AA) без MSAA:**
   - Каждый примитив (`RECT`, `RRECT`, `RSTROKE`, `CARD`, `RAMPRECT`, `ARC`, `LINE`, `GLYPHS`, `LAYER`, `QUAD`, `IMAGE`, `VIDEO`) разворачивается в квад (или набор квадов) с вершиной из 24 float-компонент (`a_pos`, `a_a..d`, `a_col`) и рисуется **одним GLES2-шейдером** в порядке команд с выводом в premultiplied alpha ([gfx.c](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/src/gfx.c#L1-L137)).
   - Фрагментный шейдер вычисляет точное покрытие пикселя через SDF (прямоугольник, скруглённый прямоугольник, дуга/кольцевой сектор с круглыми концами, капсула линии, выпуклый квад по 4 полуплоскостям). Это даёт чёткий антиалиасинг без мультисэмплинга и **побитовую/визуальную идентичность** с программным растеризатором `canvas.js` и браузерным WASM/WebGL2-эмулятором ([gfx.c](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/src/gfx.c#L62-L137), [README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/emu/wasm/README.md#L1-L5), [README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/emu/wasm/README.md#L70-L73)).
   - Измеренная производительность на реальной машине: **56–61 fps**, время GPU **1.0–1.3 мс** (при бюджете кадра 16.7 мс), время JS **2–5 мс** ([README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/README.md#L70-L78)).
2. **Бинарный протокол и диалекты (`u32 type, u32 len, payload`, LE, <= 24 MiB):**
   - Поддерживает 4 протокола на одном демоне: **upstream** (`idrive7-apps`), **iterio** (`IterioDev`, proto 4), **native (`mgu-render/1`)** и **display-bridge (`DBR1`)** ([PROTOCOL.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/PROTOCOL.md#L12-L32), [PROTOCOL.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/PROTOCOL.md#L103-L136)).
   - **Кэширование статики:** статичные элементы виджетов (шкалы, рамки, карточки) рисуются один раз через `LAYER` (`G.layer(key, w, h, fn)`) в FBO-текстуру на GPU и затем выводятся одной командой `op 12 LAYER` (`blit`). Нет операций чтения пикселей (`no pixel reads`) ([README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/README.md#L814-L815), [PROTOCOL.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/PROTOCOL.md#L45-L47)).
   - **Цветовые градиенты (`RAMP`):** общая 256×256 RGBA-текстура (256 строк на все приложения, до 64 на приложение) ([gfx.c](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/src/gfx.c#L38-L41), [PROTOCOL.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/PROTOCOL.md#L140-L142)).
   - **Запечённые шрифты и общие атласы глифов (`ATLAS`):** на MGU приложениям недоступен системный растеризатор шрифтов, поэтому глифы (Ubuntu / Barlow / Noto Sans CJK/KR) заранее рендерятся в 8-битные альфа-атласы на этапе сборки (`bake_fonts.py`, `bake_cyrillic.py`, `bake_cjk.py`, `bake_korean.py`) ([bake_fonts.py](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/tools/bake_fonts.py#L1-L36)). На GPU все приложения делят одну `GL_ALPHA`-текстуру **`2048x4096`** (две колонки `1024x4096`, дедупликация по стабильному хэшу `atlasId`). Высокие CJK/корейские атласы (например, `1024x2976`) автоматически **нарезаются на куски по 512 строк** (`PIECE_H = 512`), чтобы не фрагментировать колонки и не вызывать ошибку `glyph atlas texture full` ([gfx.c](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/src/gfx.c#L36-L40), [gfx.c](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/src/gfx.c#L187-L209), [fonts.js](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/runtime/fonts.js#L42-L75)).
   - **Изображения, пиксмапы и видео:**
     - `IMAGE` / `X_PIXMAP` (`RGBA` или `INDEX8` с 768-байтной RGB-палитрой + частичное обновление до 64 прямоугольников через `X_PIXELS` — для игр вроде DOOM): лимит **64 изображения / 32 MiB на приложение, 96 MiB суммарно** ([PROTOCOL.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/PROTOCOL.md#L125-L139)).
     - `VIDEO` (`op 19`): декодер-плеер пишет I420-кадры (BT.601/BT.709, limited/full) в кольцевой файл `/dev/shm/mgu-video-<name>` (64-байтный заголовок `"MGVF"` + 1..4 слота), шейдер на лету конвертирует YUV->RGB с закруглением углов. Лимит: до 4 видео на приложение, 12 MiB на приложение, 32 MiB на все ([PROTOCOL.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/PROTOCOL.md#L145-L190), [gfx.c](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/src/gfx.c#L125-L133)).
   - **Координатная система и адаптивность:** логический холст приложения — `1600x520`; `PLACE` задаёт аффинное масштабирование `device = logical * scale + (ox, oy)`, а команда `op 17 XF` позволяет временно переключиться в экранные пиксели (для отрисовки шапки в полосе заголовка и тонкой 48 px панели кнопок, когда тач-роутинг недоступен) ([PROTOCOL.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/PROTOCOL.md#L41), [PROTOCOL.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/PROTOCOL.md#L256), [README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/README.md#L51-L69)). При изменении размера в `PLACE` все слои/изображения/видео клиента сбрасываются и должны быть переотправлены.

### 4.3. Ввод: тачскрин и контроллер iDrive

- **Тачскрин (`touch.c`):** на машине PDU тачскрина идут от дисплея (`160.48.199.115` на `vlan73`) к HMI по **UDP 30567**. Когда активное приложение заявило области `CLAIM` (до 16 прямоугольников), демон временно добавляет правило `nftables` (своя таблица `ip mgu_render` / `ip idrive7_render` и свой порт перехвата, чтобы не конфликтовать с другими рендерерами) и перехватывает жесты, начавшиеся внутри заявленных областей (отправляет приложению `TOUCH`), а все остальные PDU реинжектит обратно в HMI. За правилом следит отдельный процесс-сторож, удаляющий его при зависании/падении рендерера ([README.mgu-render.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/README.mgu-render.md#L222-L233), [PROTOCOL.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/PROTOCOL.md#L219-L225)).
- **Шайба iDrive (`FrontCCU` + `mgu-inputgate.so`):**
  - Без захвата контроллера приложения подписываются на `FrontCCU.statusRotaryEncoderState` по SOME/IP (при этом HMI тоже реагирует на вращения/нажатия, поэтому в режиме без `inputgate` север/запад отдают HMI под меню и BACK) ([display.js](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/runtime/display.js#L236-L258)).
  - Для эксклюзивного захвата (игры, собственные экраны) используется `mgu-inputgate.so` (`LD_PRELOAD` в `hmi.service`), который перехватывает `CommonAPI-SomeIP Connection::handleProxyReceive` и подменяет событие `0x8002` (`RotaryEncoderStateFront` сервиса `0xb508`) на нейтральное для HMI, пересылая реальное событие в абстрактный сокет `@mgu-renderd-ccu` -> `CCU`/`X_CCU` приложению. Кнопки `0x8001` (BACK, MENU, OPTION) и тач **никогда** не блокируются. Захват активен, только пока маркер `/run/mgu-renderd/inputgate` моложе **0.7 с** (обновляется каждые 0.2 с) ([README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/README.md#L244-L260)).

---

## 5. Контур 3: Отрисовка на приборной панели (KOMBI) и HUD (`cluster-render`)

Приборная панель и проекционный дисплей (HUD) — это **отдельный графический узел (KOMBI)** со своим GPU. Головное устройство не рисует туда напрямую пиксели фреймбуфера, а публикует **удалённые 3D/2D сцены по протоколу RAMSES** (поверх SOME/IP TCP) и запрашивает отображение этих сцен в слотах приборки через **DCSM**. Сервис `cluster-render` является **единственным** общим RAMSES-участником (`ramses_user = 801`, `hmi_5000`), мультиплексирующим слои от всех приложений (карта, тахометр Redline, кастомные темы, виджеты) ([README.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/README.md#L14-L20), [README.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/README.md#L395-L403)).

### 5.1. Целевые области (Targets), слоты и различия iDrive 7 vs iDrive 8

#### iDrive 7 (RAMSES 19.0.14 + `Dcsm2` service `0xB05F`, `MGUTestUserConnectingToAll` = 801)

| Target | Слоты DCSM | Разрешение | Разрешённый `scene_id` | Особенности арбитража |
|---|---|---|---|---|
| `map` | `0x100` (class `0`) | `1088x480` | `0x010004f0` | Центральная область под шкалами. Может перехватывать слот у штатной карты (`0x01000300`), отправляя `reqUnmapContent` от имени `clientID = 1` (HMI), после чего HMI сам паркует свою карту позади. Уступает слоту `0x111` (Assisted Driving View). Параллельно `guide_hold` прячет CarPlay turn-box (`0x01000310` в `0x105`/`0x103`) пустой `16x16`-сценой `0x010004f1` |
| `panel` | `0x203` (class `0`) | `1920x720` | `0x010004f8` (fallback `0x01000400`) | Вся приборка поверх шкал (но под контрольными лампами). При показе убирает медиа-виджет (`0x200`). Если KOMBI не знает `0x010004f8`, откатывается на `0x01000400` (тогда `panel` и `hud` взаимоисключающие) |
| `hud` | `0x323` (G-серия) или авто `0x373` (F-серия, например F40) | `800x480` (видимая безопасная зона ~`x 120..680, y 120..360`) или `480x240` | `0x01000400` | **Никогда** не отбирает слот у HMI (`take_over_stock = 0`). Уступает спискам/попапам HUD (`0x321`, `0x322` или `0x371`, `0x372`), возвращается через 1.5 с; на HUD чёрный цвет прозрачен (оптическая проекция) |

> [!CAUTION]
> **Допустимые `scene_id` на ID7 строго ограничены белым списком** (`0x010004f0`, `0x01000400`, `0x010004f1`, `0x010004f8`): неизвестные ID (проверено на `7702`/`7703`) вызывали перезагрузку KOMBI и HUD ([cluster-render.conf](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/cluster-render.conf#L82-L89)).

**Механика `Dcsm2` (ID7):**
- Жизненный цикл: `reqSlotStatusUpdate` -> `reqFetchContent` -> `FETCHED` -> `reqMapContent(slot, class=0)` -> `MAPPED_FOREGROUND` -> `reqUnmapContent` -> `reqUnfetchContent` ([DCSM.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/dcsm/DCSM.md#L79-L84)).
- **Heartbeat:** клиент обязан слать `heartbeat` каждые **250 мс** со своим `clientID = 0x00636c7573746572` (`"\0cluster"`, никогда не `1`). У KOMBI одноразовый watchdog на **~10 с**; при падении сервиса приборка сама сбрасывает его сцены ([DCSM.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/dcsm/DCSM.md#L96-L154)).
- **Preloading:** слой с `preload: 1` держит сцену загруженной (`FETCHED`), но скрытой — последующий показ происходит мгновенно без задержки загрузки ([README.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/README.md#L135-L145)).

#### iDrive 8 (RAMSES 27.0.116r1 + встроенный `DcsmProvider` `0xB0A3` / `RamsesService` `0xB0BE`, `MGUTestUser_1` = 801)

| Target | Категория DCSM | Content ID | Размер холста | Особенности |
|---|---|---|---|---|
| `map` | `Ca_ComCenter_IC` (`43100201`) | `43204041` | `874x749` | Центр между шкалами; нет перехвата слота (cluster сам решает, когда показать) |
| `hud` | `Ca_ComCenter_HUD` (`43100202`) | `43204012` | `353x203` | Над полосой скорости HUD |
| `guide` | `Ca_GuidingPanel_IC` (`43100401`) | `43204051` | `702x213` | Верхний центр над картой |
| `widget` | `Ca_Widget_IC` (`43100301`) | `43204001` | `2240x896` (безопасная зона ~`630x570@805,125` в layout 4) | Выбирается в меню виджетов приборки; можно добавлять до 8 кастомных виджетов через drop-in конфиги (`43202001..43205000`, исключая штатные `43202020..43202120`) |
| `popup` | `Ca_Widget_IC` (`43100301`) | `43204003` | `2240x896` (большая картинка `1140x480@550,220`) | Виджет с `focus = 1` и `background_id = 43400005` (затемняет фон): приборка переключается на него сама за ~0.44 с |

На iDrive 8 **отсутствуют** `panel`, `guide_hold`, `preload`, `cutout`, слои поверх `scene`-файлов и захват слотов у штатного контента (нельзя предлагать штатные ID вроде `43200501` — два провайдера начинают конфликтовать). Также **нельзя** останавливать/перезапускать `cluster-render.service` на ID8 в процессе работы — поведение ГУ не гарантировано ([README.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/README.md#L445-L504), [cluster-render.conf](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/cluster-render.conf#L241-L381)).

### 5.2. Бюджет пропускной способности (Upload Governor) и оптимизация трафика

Канал между MGU и KOMBI — **главное узкое место**: при перегрузке (~8000 КБ/с или длительно > 5774 КБ/с) приборка мигает чёрным и принудительно удаляет сцену ([cluster-render.conf](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/cluster-render.conf#L392-L396)).

- **Динамический потолок:** старт с `5500 КБ/с` (или запомненного потолка в `/var/opt/cluster-render/state/upload-ceiling`), шаг снижения `500 КБ/с` при признаках перегрузки (удаление сцены, пауза heartbeat, `slow_flush_ms > 150 мс`), минимум `2000 КБ/с`. Восстановление запомненного потолка — только после 3 чистых поездок по >= 10 мин ([README.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/README.md#L207-L236), [cluster-render.conf](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/cluster-render.conf#L384-L403)).
- **Доля HUD и приоритеты:** HUD получает до 50% бюджета (неиспользованное возвращается приборке); верхние слои пишутся первыми; тайлы видео, полностью перекрытые непрозрачными слоями выше, **отсекаются (`occlusion.h`) и не передаются**; клиент может запросить `others_fps` (15–60), притормаживая видео других клиентов ([README.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/README.md#L251-L273)).
- **Групповой flush:** все изменения целевого экрана отправляются единым синхронным `Scene::flush` (на RAMSES 19 работает **только `ESceneFlushMode::Synchronous`**, `Asynchronous` отклоняется), поэтому приборка не видит полузаписанных кадров ([README.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/README.md#L381-L383), [ABI.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/abi/ABI.md#L69)).
- **Оптимизация видеослоёв (`video`):**
  - Вход: 4:2:0 YUV-атлас (`w*h*3/2`, например 783 КБ для `1088x480`), передаваемый через `F`-кадр или **zero-copy `memfd` (`SCM_RIGHTS` + `F_SEAL_SHRINK`, 1–4 слота)** ([PROTOCOL.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/PROTOCOL.md#L157-L200)).
  - Движок делит кадр на **тайлы `64x64`**, округляет младшие биты яркости (`level_bits = 2`), фильтрует шум (`dirty_threshold = 8`) и шлёт только изменившиеся тайлы (с досылкой после `settle_ms = 1000`).
  - При быстром панорамировании (или с флагом `always_packed = 1`) переключается на **упакованные блоки `4x4`** (~1/3 трафика, до 64 прямоугольников за тик) ([PROTOCOL.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/PROTOCOL.md#L127-L135), [README.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/README.md#L237-L250)).
  - Аппаратный лимит: приборка держит **не более 2 видео-буферов**; если видео больше (до 8 слоёв суммарно), неповёрнутые видео в масштабе 1:1 с чётными `x, y` композируются на ГУ в один общий видеопоток ([PROTOCOL.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/PROTOCOL.md#L70-L99)).

### 5.3. Типы слоёв, ресурсы, шейдеры и хостинг сцен в `cluster-render`

Сокет: `/dev/shm/cluster-render/render.sock` (группа `tm_oap_app`). Фрейминг: `u32 len | u8 type ('J' JSON / 'F' Pixels / 'M' Mesh) | body` (макс. сообщение `5 529 664` байт = 1920×720 RGBA). Общие лимиты: 64 слоя/клиент (96 всего), 16 ассетов/клиент (32 всего), **16 МБ общей пиксельной памяти** ([PROTOCOL.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/PROTOCOL.md#L6-L72), [PROTOCOL.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/PROTOCOL.md#L225-L230)).

| Сущность | Как устроена и зачем нужна | Ключевые ограничения |
|---|---|---|
| **`video`** | 4:2:0 YUV с грязными тайлами `64x64` и 4×4-блоками | `w` кратно 4, `h` чётное, до `1920x720`; при отсутствии кадров > `stall_ms` (6 с) слой снимается |
| **`image`** | Персистентный RGBA8-буфер с обновлением по прямоугольникам | До `1920x720`, до `fps` обновлений/с; считается ×2 в пиксельной памяти |
| **`effect`** | Квад с пользовательским фрагментным/вершинным шейдером (GLSL ES 1.00 или 3.00), `u_time` (часы рендерера), сэмплеры ассетов/канвасов, полный render state (`blend`, `color_mask`) | Шейдер <= 64 КБ, компилируется и валидируется до отправки в KOMBI; до 32 юниформов / 4096 чисел |
| **`text`** | Шрифт (`r8`-атлас до `2048x2048` + таблица глифов до 1024 + кернинг + опц. **SDF** для резкости при любом масштабе) отправляется 1 раз; смена строки = ~100 байт JSON -> 2 треугольника/глиф в vertex buffer | До 256 глифов/слой, строка UTF-8 <= 1024 байт, до 30 обновлений/с, до 8 шрифтов/клиент |
| **`mesh`** | Отдельный render pass с 3D-камерой (`perspective`/`ortho`), иерархией частей (`parent`, `node` pivot), `triangles`/`strip`/`lines`/`points`, `instances` до 256 (GLSL ES 3.00, вкл. на ID7, выкл. на ID8) | До 65 535 вершин, 196 605 индексов/часть, 786 432 индексов/target; замена геометрии <= 1 раз/с |
| **`asset`** | `rgba8`, `r8` (обновляемые по rect, авто-мипмапы) или **сжатые `etc2rgba` (1 Б/пикс) / `etc2rgb` (0.5 Б/пикс)**, включая **cube maps** (6 граней) | ETC2 и кубмапы неизменяемые (шлются 1 раз целиком), проверены до `2048x2048` на ID7 KOMBI/HUD |
| **`canvas`** | Off-screen render target (до `2048x2048`, опц. `depth`-stencil и флаг `once` для перерисовки только при изменениях) | Premultiplied alpha (сэмплировать с `blend: "premultiplied"`); до 4/клиент, 8 всего, <= 50% пиксельной памяти |
| **`animate` / `value`** | Ключевые анимации (`linear`, `step`, кубические `ease_*`, `smooth` Catmull-Rom) и общие RAMSES `DataObject` (`value`/`link`) исполняются **на самом KOMBI** без пересылки кадров | 0 байт трафика во время анимации; до 16 анимаций/слой, до 256 ключей (кривые сэмплируются до 1024 линейных ключей) |
| **`scene` + `edit`** | Загрузка заранее собранного `.ramses`-файла сцены (только ID7, под `/var/opt/`, владелец `root`, проверка SHA-256) + живые правки `--hide/--move/--rotate/--uniform/--set/--play` | Опция `layers: 1` и `over_order` позволяет вставить слои других приложений между проходами сцены |
| **`host` (`into`)** | Встраивание чужого target (например, карты `waze-on-cluster`) внутрь кастомной темы или сцены на `panel` с обрезкой `src_*` и мягким размытым краем `edge_*` | Производитель декодирует и шлёт картинку **один раз** сразу в нужный прямоугольник; опционально `hosted_vpp_scale = 1` переносит кроп/скейл на GPU (VAAPI VPP) |
| **`cutout`** | Вырезание «окон» сквозь все слои сервиса (например, для штатных Check Control попапов поверх полноэкранной темы на ID7) | Работает через depth/stencil (на проверенном G20 — через depth-тест, т.к. stencil-буфера нет); на ID8 запрещено |

> [!WARNING]
> **Аппаратный предел GPU приборки на шейдеры (боевой инцидент в `Redline`):** сложный фрагментный шейдер HUD (~70 uniform-векторов и циклы до 80 шагов на пиксель) **дважды перезагрузил приборную панель (KOMBI) на ходу** на BMW G21 с ошибками ABS/DSC и ограничением ассистентов водителя, хотя на десктопном WebGL он работал безупречно. OpenGL ES 2 гарантирует минимум **16 uniform-векторов** (многие встроенные GPU ограничены 64). Для HUD Redline отказался от сложных шейдеров в пользу `image`-слоя `400x130` (~100 КБ/с — доли процента бюджета) ([README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/apps/redline/README.md#L117-L139)).

### 5.4. Конвейер проекции карт (`waze-on-cluster`)

`waze-on-cluster` демонстрирует практический паттерн захвата видеопотока и вывода на KOMBI/HUD ([README.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/waze-on-cluster/README.md#L20-L41)):
1. **Патчинг в памяти (`LD_PRELOAD` `libwocpatch.so`):** файлы `/usr/bin/carplay`, `/usr/bin/aapd`, `/etc/aapd.conf` на read-only `/` не правятся — патч в памяти разблокирует второй дисплей для `KI_KOMBI_VARIANT = 7` и анонсирует телефону размер `1088x480`.
2. **Захват AVB:** присоединяется дополнительным приёмником к RTP-потоку `media_transport.avb_streaming.15`.
3. **Аппаратное декодирование:** один поток собирает H.264 Annex B и декодирует через Intel Media SDK / VAAPI на `/dev/dri/renderD128` непрерывно с момента загрузки (т.к. телефон шлёт keyframe только в начале стрима). Когда слот скрыт или запаркован, генерируется 1 кадр/с без отправки; при возвращении на экран используется `fresh_ms`, чтобы не мелькнул старый кадр.
4. **Адаптация под HUD:** ночной серо-синий фон Waze приводится к чисто чёрному (чтобы на оптическом HUD отображались только дороги и маршрут без «серого прямоугольника») ([README.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/waze-on-cluster/README.md#L144-L149), [README.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/README.md#L25-L39)).

---

## 6. Механизмы отказоустойчивости, безопасности и тестирования

1. **Запрет перезапуска критичных сервисов на машине:**
   - **Нельзя** делать `systemctl stop/restart hmi.service`, `carplay` или `aapd`: `HmiMain3D` падает с `SIGABRT`, `carplay` делает core dump на `SIGTERM` — монитор сбоев (lifecycle manager) немедленно **перезагружает всё ГУ**. Более того, на прошивке MGU остановка **любого** юнита может инициировать ребут ГУ, поэтому сервисы-стражи имеют `RemainAfterExit=yes` или остаются активными ([README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/README.md#L269-L276), [README.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/waze-on-cluster/README.md#L92-L93)).
   - При обновлении `mgu-render` запущенный демон **не останавливается** (`keepRunning`): закрытие активных Wayland-поверхностей способно перезагрузить ГУ (наблюдалось на iDrive 8) ([README.mgu-render.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/README.mgu-render.md#L106-L110)).
2. **Стражи загрузки (Boot Guards):**
   - Каждый компонент, затрагивающий HMI или системные процессы (`mgu-render-hmi-guard.sh`, `mgu-inputgate-guard.service`, `waze-on-cluster-recovery`), ведёт счётчик неудачных стартов. Если процесс не отработал стабильно 1–2 минуты два раза подряд (или 3/5 для патча CarPlay), при следующем старте модификация автоматически отключается, возвращая ГУ в сток ([README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/README.md#L167-L171), [README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/README.md#L270-L276), [README.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/waze-on-cluster/README.md#L95-L111)).
3. **Защита на уровне приложений (`idrive7-apps`):**
   - **Safe Boot (`safeboot.js`):** 2 падения старта с ошибкой подряд переводят приложение на 3-й запуск в безопасный режим (без фоновой работы, настройки по умолчанию в памяти, экран диагностики) ([safeboot.js](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/runtime/safeboot.js#L1-L23)).
   - **Panic / «Stop all» (`panic.js`):** запись файла `/tmp/mgu-panic-<app>.json` в течение 200 мс останавливает все действия всех приложений комплекта на автомобиле и выводит красную полосу возврата ([panic.js](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/runtime/panic.js#L1-L21)).
   - **Контроль движения (`parked.js`):** игры и отвлекающие режимы обязаны проверять `Vehicle2.statusCarSpeed2` (> 3 км/ч) и по умолчанию ставить паузу в движении (`parkedOnly: true`) ([README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/README.md#L803)).
   - **Арбитраж HUD между приложениями (`hud_claim.js`):** файлы-маркеры в `/dev/shm/mgu-hud/` (обновляются каждые 2 с, протухают через 6 с) позволяют фоновому приложению (карта/Cluster functions) уступать HUD активному (Redline в режиме Sport) и забирать его обратно ([hud_claim.js](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/runtime/hud_claim.js#L1-L36)).
4. **Офлайн-разработка и верификация UI:**
   - **Живой браузерный эмулятор (`emu.js`):** настоящий `gfx.c`, скомпилированный Emscripten в WebAssembly + WebGL 2 (`mgu-gfx-wasm`), работает с реальным рантаймом приложения на 60 fps, имитирует тач, шайбу iDrive, сигналы и горячую перезагрузку ([README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/README.md#L857-L907), [README.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/emu/wasm/README.md#L1-L55)).
   - **Побитовая регрессия рендереров:** `mgu-render --replay` в Docker/Mesa llvmpipe сверяет каждый кадр с эталонными записями; для `cluster-render` прогоняются `make test`, `make test-x86` (gcc 7.5 + SSE2) и `make test-ramses` / `test-ramses27` на реальных библиотеках прошивки ([README.mgu-render.md](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/README.mgu-render.md#L314), [README.md](https://github.com/robertnisipeanu/idrive-apps/blob/main/native/cluster-render/README.md#L507-L516)).

---

## 7. Сводный чек-лист разработчика (Do / Don't)

- **DO:** пишите JS строго под **Node.js 8** (без синтаксиса ES2019+ и без новых API `fs`), а C/C++ — строго под **Ubuntu 18.04 / gcc 7.5 / glibc 2.27 / `libstdc++`**, проверяя импорты против `.symbols` ГУ.
- **DO:** для сложных/быстрых интерфейсов на CID используйте `mgu-render` (`mgu_render_client.js`) с кэшированием статики в GPU-слоях (`LAYER`) и fallback на PNG; для настроек и простых экранов — нативный RHMI (`LT_State_Wide` на ID7 / `LT_State_Wide_List` на ID8).
- **DO:** на приборке и HUD всегда идите через общий сервис `cluster-render`, экономьте полосу (сжатые `etc2rgba`/`etc2rgb` ассеты, RAMSES-анимации вместо пересылки кадров, `text`-слои вместо перерисовки битмапов, `always_packed` при дефиците канала) и держите шейдеры приборки максимально простыми (< 16–32 uniform-векторов, проверяя сначала на парковке).
- **DO:** проверяйте все поля `manifest.json` по каталогу `someip-interfaces.json` целевого ГУ, включайте `rhmiLoadingEnabled: true` в `config/base.json`, пишите временные PNG в `/tmp` или `/dev/shm` с правами `0644` и атомарным `rename`.
- **DON'T:** не убивайте OAP-процессы вручную и не падайте необработанным исключением (сработает `CorruptAppsHandler` и удалит приложение), не перезапускайте `hmi.service`/`carplay`/`aapd` на машине и `cluster-render` на iDrive 8.
- **DON'T:** не используйте на ID7 неподтверждённые `scene_id` в DCSM, не занимайте `clientID = 1` в `Dcsm2`, не предлагайте на ID8 штатные Content ID (`43200501`, `43201101`, `43202020..43202120`), и не полагайтесь на прямой UTF-8 в RHMI `Text` для не-ASCII языков без `StringBundle`.

---

# Часть II. Разбор штатной отрисовки OEM BMW MGU22 (iDrive 8) по `MGU22_filesystem/extracted` и перенос графических ресурсов в MGU App Kit

Анализ выполнен по извлечённой файловой системе MGU22 (`santtiaga/2-5-zone-climate`, ветка `research/mgu22-resource-id-joins`, каталог `MGU22_filesystem/extracted`: 8 разделов / SWFK-образов, 42 582 файла; критичные LFS-объекты гидратированы и декодированы) с последующей интеграцией реальных OEM-ресурсов в приложение `2-5-zone-climate` по ограничениям из Части I.

---

## 8. Архитектура штатного рендеринга OEM MGU22 (iDrive 8)

### 8.1. Аппаратная платформа, контейнеры и композиция дисплеев

В отличие от x86-64 Intel Apollo Lake на MGU19 (iDrive 7, см. §1.1), исследованный дамп **MGU22 (iDrive 8)** работает на **ARM64 (AArch64), Qualcomm Snapdragon + Adreno GPU** (`/dev/kgsl-3d0`, Vulkan ICD, DMA heap `qcom,system-uncached`, Linux `5.15.123`) и разделён на изолированные LXC-контейнеры и ресурсные образы SWFK:

| Образ / контейнер | Назначение в графическом стеке | Ключевые артефакты |
|---|---|---|
| `ROOT_rootfs` | Хост-система, Wayland-композитор и дисплейный менеджер | `etc/winston/compositor.conf`, `etc/display/display-definition-v0.json`, `winston.service`, `displaymanager.service` |
| `ivi_fs` | Основной HMI iDrive 8 (`Hmi8`) и навигационные удалённые сцены (`DidUi`, `GuidingUi`) | `/opt/ivi/rootfs/usr/bin/Hmi8` (276 МБ AArch64 ELF, `-lm=ramses_thread`, `MemoryMax=1500M`), `usr/share/hmi/data/ro/project.ini`, 99 XML-апплетов |
| `oap_fs` | Среда сторонних/онлайн-приложений OAP | `oapcontroller.service` (`tel_oapcontroller`) -> `oap-mainapp` (Node OAP host, `aclManager.js`, `generateByteCode.js`) |
| `swfk_0000a6b1_007_023_004` | **Общие графические ресурсы BMW ID8** (накладываются поверх `common/` из `ivi_fs`) | `widget/colorregistry_*.pbc`, `display_{3to1,2to1}/widget/constregistry.pbconst`, `widget/generated/LT_Textclasses_Gen.pbw`, `widgetasset/deliveries/*`, `assetDB/icons/*` |
| `swfk_0000a691`, `a6b0`, `a6b2` | Специфичные наложения модели/бренда | 3D-модель G80 LCI (`a691`), bmw-shared (`a6b0`), BMW M (`a6b2`) |

```mermaid
flowchart TD
    subgraph Host["ROOT_rootfs (ARM64 Linux 5.15 + Adreno GPU)"]
        DM["displaymanager.service (SPI: CID, DFE, HUD, PADI)"]
        WIN["winston XSWayland (os_winston:mgu_wayland, MemoryMax=200M)"]
        SCENE["libivi-scene-settings.so (initial-visibility=hide, bg=0x00000000)"]
    end

    subgraph IVI["ivi_fs (HMI & Navigation)"]
        HMI8["Hmi8 (hmi_id8main, MemoryMax=1500M, -lm=ramses_thread)"]
        DID["DidUi / GuidingUi (nav_didui, RAMSES 27 -> IC/HUD)"]
    end

    subgraph SWFK["swfk_0000a6b1_007_023_004 (BMW ID8 Overlay)"]
        PBCONST["constregistry.pbconst (3to1: 2880x960 / 2to1: 1920x960)"]
        PBC["colorregistry_*.pbc (610 токенов на My Mode + Text)"]
        RAMSES["RAMSES 27.0.140 пакеты (.pbx, meshes.res CTM, effects.res GLSL ES 1.00, bitmaps.res LZ4)"]
        ADB["AssetDB icons (class_default 84x84 LA8, class_menu_large 114x114)"]
    end

    subgraph OAP["oap_fs (OAP Runtime)"]
        OAPC["oapcontroller -> oap-mainapp (RHMI + SOME/IP)"]
    end

    SWFK --> HMI8
    OAPC -->|"joynr RHMI DataModel/PropertyUpdate"| HMI8
    HMI8 -->|"Wayland IVI surface -> DP-2 (CID)"| WIN
    DID -->|"RAMSES 27 remote scenes -> null-output ic-ar / HUD"| WIN
    SCENE --> WIN
    WIN --> DM
```

**Ключевые факты из `compositor.conf` и `project.ini`:**
- Композитор `winston` запускает плагины `dlt, drm-output, notify, genivi`, выводит центральный экран на `DP-2` (`center`), имеет прозрачный фон `background = 0x00000000` (для композиции с Android-слоем на IDC) и `null-output[ic]=0,2160,1920,1080,30` (`ic-ar`).
- В `ivi_fs/rootfs/usr/share/hmi/data/ro/project.ini` определены профили экранов:
  - `2880x960` (`display_3to1`, 14.9" BMW / BMW M);
  - `1920x960` (`display_2to1`, 10.7");
  - `1920x720_Rueko` (12.3", **намеренно задаёт `resolution_height=640`** как временное переиспользование ассетов `display_3to1` для соотношения 3:1).

---

### 8.2. Форматы графических ресурсов Hmi8 и RAMSES 27.0.140

Интерфейс iDrive 8 — это не HTML/CSS и не набор плоских PNG, а **параметризованный 3D/2.5D граф сцен RAMSES 27.0.140**, управляемый графами логики и констант в Protobuf:

| Расширение | Роль в конвейере отрисовки | Внутреннее устройство |
|---|---|---|
| `.pba` / `.pbw` | Описания экранов (апплетов) и виджетов | Граф узлов, импортов, кривых анимации (`climate_bar_animation_curves.json`, `climate_round_animation_curves.json.gz`), привязок параметров |
| `.pbconst` | Реестр геометрических и типографических констант по экрану | Protobuf-пары `name -> float/int` (`display_3to1/widget/constregistry.pbconst`, 227 КБ) |
| `.pbc` / `.ptc` | Реестры цветовых токенов My Modes и текста | Protobuf-записи `name -> fixed32 (0xRRGGBBAA)` — ровно **610 токенов** в каждом My Mode |
| `scene.pbx` | Топология RAMSES-сцены виджета | Узлы трансформаций, привязки мешей к слотам материалов (`scene-material-bindings.json`) |
| `meshes.res` + `.attributes` | Геометрия поверхностей | Сжатые **OpenCTM** меши + массивы `a_Position`, `a_TextureCoordinate`, `a_Color` (вершинные веса для растягивания `u_SizeX`/`u_SizeZ` и `v_NavigationTransparency` без деформации углов!) |
| `effects.res` + `.ids` | Шейдеры материалов | Исходники **GLSL ES 1.00** (`.vert`/`.frag`) с 128-битными хэшами в `.ids` (байты в паре 64-битных слов реверсируются при сопоставлении с TOC) |
| `bitmaps.res` / `wbitmaps.res` + `.ids` | Текстуры, маски освещения и иконки | Преамбула `[RamsesVersion:27.0.140]`, `resource_type = 57`, LZ4-block сжатие. **Важно:** хранятся в OpenGL-порядке строк **снизу вверх (`bottom-up`)**, поэтому для 2D-канваса обязателен `FLIP_TOP_BOTTOM`. Форматы: `RGB8`, `RGBA8` (иногда с mip-цепочкой) и **`fmt=2` (`LA8`, 2 Б/пикс: яркость + альфа)** для всех монохромных перекрашиваемых иконок AssetDB |

---

### 8.3. Восстановленные OEM-константы геометрии (`constregistry.pbconst`)

Подтверждённые числовые значения, декодированные из `swfk_0000a6b1_007_023_004/rootfs/id8/display_{3to1,2to1}/widget/constregistry.pbconst`:

| OEM-токен (`constregistry.pbconst`) | `display_3to1` (14.9", `2880×960`) | `display_2to1` (10.7", `1920×960`) | Роль в компоновке экрана |
|---|---:|---:|---|
| `MainScene_Width` / `Height` / `Depth` | `2880 × 960 × 540` | `1920 × 960 × 540` | Базовый объём сцены CID |
| `Global_StatusbarHeight` | `76.0` | `76.0` | Верхняя полоса статуса (совпадает с `mgu-render.conf`: `app_area y=76`) |
| `Global_ClimateAreaHeight` | `120.0` | `120.0` | Нижняя полоса климата (`76 + 764 + 120 = 960` — точное совпадение с `app_area h=764`!) |
| `Global_BackAreaWidth` | `288.0` | `180.0` | Левая область возврата / стрелки назад (`MenuNavigationArrow_DefaultLeftBorderOffset = 26.0`) |
| `Functionbar_Width` / `SecondLevel` | `612.0` / `872.0` | `288.0` / `681.0` | Правая функциональная панель 1-го и 2-го уровня (`SecondLevelBar_Width = 132.0`) |
| `List_Panel_CornerSizeZ` / `Functionbar_Panel_CornerSize` | `300.0` | `300.0` | Высота треугольного скоса углов панели (соотношение катетов в `fx_panel_corner_top.vert`: **`AngleRatio = 275 / 300`**) |
| `SelectionBar_Panel_CornerSizeZ` / `Element_Height` | `400.0` / `170.0` (`150.0` при 5 эл.) | `400.0` / `170.0` | Левая вертикальная панель вкладок (`Spacing_4Element = 3.0`, `TopMargin_4Element = 44.0`) |
| `Global_PanelNavigationTransparency` | `0.20` | `0.20` | Прозрачность панелей поверх `StageBackground` (`SelectionBar = 0.45`, `FunctionBar = 0.25`) |
| `ClimatePlayer_Button_SizeX` × `SizeZ` / `Slider_Size` | `342 × 600` / `318.0` | `342 × 600` / `318.0` | Размеры карточек и слайдеров климата (`TopBar_Height = 120.0`) |
| `Global_FontSize_ClimateTemp` / `TempScale` / `Slider_Big` / `SelectionBar` | `58` / `63` / `152` / `33` | `58` / `63` / `152` / `33` | Штатная типографическая иерархия климата и навигации |

---

### 8.4. Восстановленные OEM-палитры My Modes (`colorregistry_*.pbc`)

Подтверждённые hex-цвета (`0xRRGGBBAA`), извлечённые напрямую из `swfk_0000a6b1_007_023_004/rootfs/id8/widget/colorregistry_*.pbc`:

| Токен / назначение | **Personal (`Adaptive`)** | **Sport** | **Efficient (`Efficiency`)** | **Expressive (`Joy`)** | **Relax** |
|---|---|---|---|---|---|
| `Content_Background_B1` (верх сцены) | `#020810` | `#000000` | `#051015` | `#0a0e1b` | `#0f111d` |
| `Content_Background_B2` (горизонт) | `#3a577a` | `#141a42` | `#3c5567` | `#14acc4` | `#517074` |
| `Content_Background_B3` / `B4` (спот) | `#b1caf3` / `#d9e1f1` | `#221d4f` / `#3f4586` | `#aac2cb` / `#d9e1f1` | `#1c2e54` / `#3c9b9d` | `#7a9b9c` / `#d9e1f1` |
| `Content_Background_B5` / `B6` (свечение) | `#3c6c9d` / `#afd7ff` | `#141a42` / `#15154f` | `#aab7b1` / `#545046` | `#7ad3f0` / `#7afefd` | `#a7ceca` / `#ffad5a` |
| `Content_Panel_P1` / `P2` / `P3` | `#151c25` / `#1b232e` / `#212b39` | `#0a0a12` / `#1f2232` / `#272b45` | `#161a1f` / `#1b232e` / `#212b39` | `#151c25` / `#1b232e` / `#212b39` | `#151c25` / `#1b232e` / `#212b39` |
| `Content_CursorA0` / `A1` / `A2` | `#fff5e8` / `#ffd9a8` / `#8a5b60` | `#fff1cf` / `#fbab49` / `#cb4518` | `#faedd2` / `#f9e2b4` / `#3f7892` | `#ffe221` / `#e3d15c` / `#71b3ad` | `#ecb598` / `#f7dfbb` / `#bfc9b8` |
| `Content_Slider_S1` / `S2` | `#b36f6f` / `#ffebc7` | `#c01b1b` / `#ffc663` | `#4ba2c3` / `#f8e3b6` | `#c3991a` / `#fbfa6e` | `#ebba9f` / `#fde7cd` |
| `Content_Primary_Mode` | `#fff2d9` | `#ff0000` | `#f9e2b2` | `#fffd50` | `#fde7cd` |
| `Text_Primary` / `Text_Focused` (`colorregistry_Text_*`) | `#ffcba8` / `#a3e3ff` | `#f73e3b` / `#ffeea8` | — | — | — |

**Общие инвариантные токены (одинаковы во всех My Modes):**
- Грани панелей `Content_Panel_Edge_E1..E7`: `#2c3137`, `#cfe7ff` (световой блик!), `#3b4e64`, `#324157`, `#35455c`, `#586c82`, `#7d97b4`.
- Угловые фасеты `Content_Panel_Triangle_{Left,Right}_T1/T2`: слева `#101317` -> `#010306`, справа `#161a20` -> `#050607`.
- Левая полоса вкладок `Content_Panel_SelectionBar_S1..S3`: `#1d2838`, `#92a5ba`, `#0e151e`.
- Климатические поверхности: `Content_Panel_ClimateArea_Panel = #030613`, `ID8_2_Content_Climate_Drawer_B1..B3 = #2d3640 / #242b33 / #181d26`, `Drawer_E1..E4 = #3b4e64 / #cfe7ff / #586c82 / #7d97b4`, `Slider_Grid = #202738`, `Frame_CF3/CF4 = #55606b / #9fa9b2`, `inactive_C1 = #84969c`.
- Семантика (`colorregistry_Text.pbc`): `Text_Climate_Cold = #2a88f3`, `Text_Climate_Hot = #ff3031`, `Text_CCM_ok = #a8ff00`, `Text_CCM_regular = #ffd200`, `Text_CCM_critical = #ff0000`, `Text_Info = #84969c`, `Climate_Info_Small = #c1c8cb`.

---

### 8.5. Принципы многослойной композиции и каталог OEM-ресурсов MGU22

В MGU22 внешний вид достигается **строгим разделением слоёв и многоканальным шейдингом**, а не плоскими заливками:

1. **Слой 0 — `StageBackground` (`id8_Background_Stage`):**
   - Шейдер `fx_background.frag` строит вертикальный градиент `mix(u_ColorB, u_ColorA, uv.y * 1.7)`, поверх накладывает отзеркаленную по горизонтали (`abs(uvBGSpot.x)`) полуширинную текстуру свечения `tex_floorspot2_bitmap` (`1440×480` RGBA, `uvBGSpot.y *= 2.0`), а затем спот-маску для списков/плеера `tex_floorspot_bitmap` (`1438×360` RGBA, `uvPlayerList.y *= 2.66`) или домашнего экрана `tex_floorspot1_bitmap` (`1439×360` RGBA).
   - *Примечание:* `id8_colorbackground` используется только для карточек выбора цвета (ambient lighting), но **не** для общего фона сцены.
2. **Слой 1 — `PanelBasic` (`id8_panel_basic`, 7 независимых мешей — см. [scene-material-bindings.json](../research/assets/id8-panel-materials/scene-material-bindings.json)):**
   - 3 теневых меша (`tex_Shadow_bitmap` `128×4`: левая тень в `G`, правая в `R`; `tex_shadowselectionnavi_bitmap`; `tex_shadowmainmenu_bitmap`).
   - Тело панели ([fx_panel.frag](../research/assets/id8-panel-materials/id8_panel_basic/shaders/fx_panel.frag)): 3-канальная карта весов `tex_panel_bitmap` (`256×256` RGB, $R + G + B = 1$ — диагональный блик стекла) смешивает линеаризованные ($\gamma = 2.2$) цвета `ca*smpl.g + mix(ca, cb, active)*smpl.r + mix(ca, cc, active)*smpl.b` с шумовым дизерингом `2.118067 / 255` и прозрачностью `u_NavigationsTransparency = 0.2`. *(В 4 крайних угловых пикселях `tex_panel_bitmap` присутствует экспортёрный артефакт `(128,128,128)`, требующий обрезки на 1 px при пересэмплинге.)*
   - 2 фасетных угловых треугольника ([fx_panel_corner_top.vert](../research/assets/id8-panel-materials/id8_panel_basic/shaders/fx_panel_corner_top.vert), `AngleRatio = 275/300`, `alpha *= 0.75`).
   - Светящийся контур ([fx_edge.frag](../research/assets/id8-panel-materials/id8_panel_basic/shaders/fx_edge.frag), `tex_edge_bitmap` `4×64`): `mix(u_Color, u_Color1, smpl.g) + smpl.r * 0.6` — формирует фирменный ледяной блик по центру кромки.
3. **Слой 2 — `SelectionBar` (`id8_panel_selectionbar`, 7 мешей) и `Functionbar` (`id8_panel_functionbar`, 7 мешей):**
   - Вертикальная навигационная панель слева с картой `tex_tile_bitmap` (`32×4` RGBA), внешней тенью `tex_shadow_outer_bitmap` (`64×4`, канал `G`) и светящейся правой гранью `tex_edge_bitmap`.
4. **Слой 3 — Климатические виджеты и курсор:**
   - `id8_panel_climatearea` (`WI_Texture2d3_bitmap` `8×120` RGB, `WI_HwShader5`) и `id8_panel_climate_drawer` (`tex_shadow_bitmap` `51×51`).
   - `climate_slider_round_button`: трапециевидные кнопки климатической панели `climatecontrol_button{,_selected,_pressed}.png` (`243×87` RGBA) с яркой верхней световой кромкой.
   - Шейдеры полосы климата ([climate_bar_base.frag](../assets/oem_id8/climate_bar_base.frag), [fx_divisions.frag](../assets/oem_id8/fx_divisions.frag)) и 3-канального курсора ([effect_00.frag](../assets/oem_id8/cursor/effect_00.frag)).
5. **Слой 4 — `AssetDB/icons/class_default` (1 192 иконки):**
   - Все функциональные иконки — `84×84` в формате **`LA8` (`fmt=2`, 14 112 Б)** (одиночные исключения вроде `icon_Fan_filled` — `RGBA8`), тонируются цветом темы в рантайме; в отличие от цветных плиток меню `class_menu_large` (`114×114`).

> Декодированный набор из 26 OEM-иконок BMW MGU22 AssetDB воспроизводится скриптом [`tools/decode_all_mgu22.py`](../tools/decode_all_mgu22.py) и запечён в [`mgu22_assets.js`](../mgu22_assets.js) через [`tools/bake_mgu22_ui_assets.py`](../tools/bake_mgu22_ui_assets.py).

---

## 9. Портирование графических ресурсов и вида MGU22 в рамки MGU App Kit (`2-5-zone-climate`)

### 9.1. Матрица совместимости: как перенести MGU22 на ограничения из Части I

| Ограничение MGU App Kit (Часть I) | Проблема наивного переноса | Инженерное решение, реализованное в `2-5-zone-climate` |
|---|---|---|
| **`OP.IMAGE` отключён в `mgu-render/1`** ([renderd.js](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/runtime/renderd.js#L321)) | `cv.image()` / `setImage()` не отрисует текстуры на машинах с нативным `mgu-render/1` | Все OEM-маски и иконки упакованы как **8-битные альфа-атласы `M.ATLAS` и выводятся через `OP.GLYPHS`** — универсально работает в `mgu-render/1`, `mgu-renderd`, программном `canvas.js` и WASM-эмуляторе |
| **Лимит ширины полки атласа `ATLAS_W/2 = 1024`, высота куска <= `512`** ([gfx.c](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/renderd/src/gfx.c#L189), [fonts.js](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/runtime/fonts.js#L42)) | Крупные текстуры `1440×480` и несжатые иконки переполняют общий `2048×4096` атлас | Два компактных zlib-сжатых атласа в [mgu22_assets.js](../mgu22_assets.js) (63.6 КБ): `mgu22_surfaces` (`1024×384`, 18 масок) и `mgu22_icons` (`544×204`, 24 иконки `64×64`), с прозрачным полем >= 1 px вокруг каждого спрайта от `GL_LINEAR`-подтекания |
| **Паритет масштабирования GPU vs `canvas.js`** ([record.js](https://github.com/cauliflowermossgrape/idrive7-apps/blob/main/kit/runtime/record.js#L427)) | `canvas.js` при воспроизведении `OP.GLYPHS` масштабирует равномерно (`scale = w / gw`) | Каждый спрайт поверхности запечён в **точном целевом соотношении сторон** (`stage_*` `320×104` -> `×5` = `1600×520`; `panel_*` `165×58` -> `×8` = `1320×464`; `selbar_*` `55×116` -> `×4` = `220×464`; `panel_edge_v_*` `1×232` -> `×2` = `2×464`; `climate_btn_*` `162×58` -> `×1`), проверено автотестом |
| **3-канальный шейдер `fx_panel.frag` без кастомных шейдеров в `gfx.c`** | `gfx.c` использует фиксированный мега-шейдер без произвольных GLSL-эффектов | Точное алгебраическое разложение выпуклой комбинации $G \cdot c_a + B \cdot c_c + R \cdot c_b$ ($R+G+B=1$) на базовый `fillRect(ca)` + два Porter-Duff `OP.GLYPHS`-прохода с масками $\alpha_B = B / (G + B)$ и $\alpha_R = R$ в [`extract_partition_masks`](../tools/bake_mgu22_ui_assets.py#L76-L115) |
| **Бюджет 60 fps (~1.3 мс GPU) и Node.js 8** | Повторная отрисовка 15+ масок и градиентов каждый кадр перегрузит программный fallback и повысит нагрузку на GPU | Вся статичная многослойная оболочка (`StageBackground` + `SelectionBar` + 7-слойная `PanelBasic` + угловые фасеты `275/300` + `ClimateArea` футер) **кэшируется один раз на `(theme, title, icon)` в `G.layer()`** (один FBO `OP.LAYER` blit на кадр); весь JS строго совместим с Node.js 8 (только встроенный `zlib`) |
| **Ограниченный набор глифов в запечённых шрифтах комплекта** | Символы вроде `→` и типографских кавычек `“”` отсутствуют в атласе шрифтов и дают `?`/`□` | Все динамические строки и подписи приведены к гарантированно присутствующим глифам (`->`, `"..."`, `·`, `°C`, `–`), а пиктограммы заменены настоящими OEM-иконками из `AssetDB` |

### 9.2. Реализованные изменения в репозитории `2-5-zone-climate`

- [bake_mgu22_ui_assets.py](../tools/bake_mgu22_ui_assets.py) — воспроизводимый генератор альфа-атласов из декодированных OEM RAMSES 27 ресурсов (с вертикальным переворотом `FLIP_TOP_BOTTOM`, зеркалированием спотов `StageBackground`, обрезкой 1 px угловых артефактов `tex_panel_bitmap` и точным partition-of-unity разложением RGB-масок).
- [mgu22_assets.js](../mgu22_assets.js) — сгенерированный Node.js 8 модуль с 18 поверхностными OEM-масками (`mgu22_surfaces`) и 24 иконками AssetDB (`mgu22_icons`) + SHA-256 provenance.
- [mgu22_theme.js](../mgu22_theme.js) — точные палитры My Modes из `colorregistry_*.pbc` (`mgu22_personal`, `mgu22_sport`, `mgu22_efficient`, `mgu22_expressive` + алиасы старых тем), геометрия из `constregistry.pbconst` (`LAYOUT`, `OEM_CONSTANTS`), рендерер [`drawSprite`](../mgu22_theme.js#L251-L280), кэшируемая оболочка [`drawMgu22Shell`](../mgu22_theme.js#L444-L457), интерактивная левая панель [`drawSelectionRail`](../mgu22_theme.js#L463-L488) с `cv.target()` и OEM-плитки [`drawClimateChromeTile`](../mgu22_theme.js#L514-L524).
- [main.js](../main.js), [app.json](../app.json), [mgu-preview.yml](../.github/workflows/mgu-preview.yml) — переведены все 6 экранов (`Climate`, `IHKA status`, `System`, `Catalog`, `SOME/IP explorer`, `IHKA test`) на многослойный UI MGU22 с сохранением всех инвариантов безопасности (read-only по умолчанию, нетронутая 45°-геометрия шкалы [climate_scale_geometry.js](../climate_scale_geometry.js), изолированный ручной arm/lock/0–70%/SYNC на странице `IHKA test` с синхронизированными координатами тач-слайдера).
- [mgu22_oem_ui.test.js](../tests/mgu22_oem_ui.test.js) — автоматическая проверка лимитов атласов (`<= 1024×512`), 1 px полей, наличия 24 иконок, точных OEM-токенов и паритета равномерного масштабирования GPU/software.

### 9.3. Визуальная верификация собранных кадров MGU App Kit

Сборка проверена через `idrive7-apps/kit/tools/build.py --preview-only zone_climate`, `preview.js` и верификацию бинарного GPU-потока `--gpu` (`M.ATLAS` = 7 шт., `M.RAMP` = 1, `M.LAYER` = 2 кэшированных FBO-слоя, `M.IMAGE` = **0** — полная совместимость с `mgu-render/1`):

> Визуальные кадры `1920×720` OpenGL ES 2 для всех экранов и 4 режимов My Modes воспроизводятся напрямую через реальный бинарник `mgu-renderd`: см. [`tools/run_id7_gpu_e2e_test.js`](../tools/run_id7_gpu_e2e_test.js) и [`docs/id7-real-test-report.md`](id7-real-test-report.md).

