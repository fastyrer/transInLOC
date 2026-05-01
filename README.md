# transinloc

`transinloc` передает файлы между устройствами в одной локальной сети Wi-Fi/Ethernet без облака. Главный сценарий: отправить большой файл или папку с macOS на Windows с максимально возможной скоростью для текущей сети.

Передача идет напрямую: macOS поднимает локальный HTTP-сервер, Windows скачивает данные с него. Для больших файлов CLI-приемник использует параллельные `Range`-запросы, чтобы лучше загрузить быстрый Wi-Fi.

## Что уже есть

- Передача файлов и папок внутри одной сети.
- Быстрый CLI-приемник для Windows/macOS/Linux.
- Браузерная страница на стороне получателя.
- Скачать всю передачу одним `.tar`-архивом из браузера.
- Параллельная загрузка больших файлов: `--parallel`.
- Опциональная проверка SHA-256: `--checksum`.
- Без внешних npm-зависимостей.
- Запускатели: [scripts/send-mac.command](/Users/pavelvorotnikov/Desktop/transInLOC/scripts/send-mac.command) и [scripts/receive-windows.cmd](/Users/pavelvorotnikov/Desktop/transInLOC/scripts/receive-windows.cmd).

## Требования

- Node.js 18.18+ на устройствах, где используется CLI.
- Для браузерного скачивания на Windows Node.js не нужен.
- Оба устройства должны быть в одной локальной сети.

## Быстрый сценарий: macOS -> Windows

На macOS:

```bash
node ./src/cli.js send ~/Desktop/Export
```

Или двойной клик по:

```text
scripts/send-mac.command
```

После запуска появится URL вида:

```text
http://192.168.1.20:8787/?token=9acb5f7e2c1d4420
```

На Windows для максимальной скорости:

```powershell
node .\src\cli.js receive "http://192.168.1.20:8787/?token=9acb5f7e2c1d4420" --out D:\Inbox --parallel 8
```

Или двойной клик по:

```text
scripts\receive-windows.cmd
```

Если Node.js на Windows не установлен, открой URL в браузере и нажми `Download TAR`. Windows 10/11 умеет распаковывать `.tar` через встроенную команду `tar`, а архиваторы вроде 7-Zip открывают его напрямую.

## Команды

### Отправка

```bash
node ./src/cli.js send <file-or-folder...> [options]
```

Опции:

- `--host <host>`: адрес привязки сервера. По умолчанию `0.0.0.0`.
- `--port <port>`: порт. По умолчанию `8787`.
- `--token <token>`: свой токен доступа.
- `--no-token`: отключить токен.
- `--name <name>`: имя передачи.
- `--checksum`: посчитать SHA-256 для каждого файла и проверить на приемнике.

Пример:

```bash
node ./src/cli.js send ~/Movies/video.mov --port 9000 --checksum
```

### Прием

```bash
node ./src/cli.js receive <url> [options]
```

Опции:

- `--out <dir>`: папка назначения. По умолчанию `./<имя-передачи>`.
- `--parallel <n>`: количество параллельных загрузок частей большого файла. По умолчанию `8`.
- `--part-size <size>`: размер части. По умолчанию `64M`.
- `--overwrite`: заменить конфликтующие файлы.
- `--token <token>`: токен, если его нет в URL.

Пример:

```powershell
node .\src\cli.js receive "http://192.168.1.20:8787/?token=..." --out D:\Inbox --parallel 12 --part-size 128M
```

## Как выжать скорость

- Используй 5 GHz или 6 GHz Wi-Fi. 2.4 GHz почти всегда будет узким местом.
- Если возможно, подключи одно устройство по Ethernet.
- Для больших файлов начни с `--parallel 8`.
- Если скорость нестабильная, попробуй `--parallel 4`.
- Если файл очень большой, попробуй `--part-size 128M`.
- `--checksum` полезен для важных данных, но добавляет чтение файлов и может замедлить старт/финиш.

## Локальная установка команды

```bash
npm link
```

После этого можно запускать короче:

```bash
transinloc send ~/Desktop/Export
transinloc receive "http://192.168.1.20:8787/?token=..." --out .
```

## Безопасность

Токен защищает от случайного доступа внутри локальной сети, но это не шифрование. Используй доверенную сеть. Если macOS Firewall спросит разрешение для Node/transinloc, разреши входящие подключения.

## Разработка

Тесты:

```bash
npm test
```
