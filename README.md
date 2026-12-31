# GidOman WhatsApp Service

Сервис читает бронирования из Google Sheets и отправляет шаблонные сообщения через Wazzup. Первая проверка начинается сразу после запуска, следующие — через 60 секунд после завершения предыдущей. Входящие порты не нужны.

## Развёртывание на Linux-сервере

Нужны Git, Docker с плагином Compose и исходящий доступ к Google Sheets и Wazzup. Node.js 22 и зависимости устанавливаются внутри образа. Все команды ниже выполняйте в Bash из корня проекта после клонирования.

> [!WARNING]
> Сервис может отправить сообщения сразу после запуска. Для первой проверки используйте отдельную таблицу с подконтрольными номерами и тестовый канал.

### 1. Скачайте проект и соберите образ

```bash
git --version
docker version
docker compose version

git clone --branch main https://github.com/qPels01/GidOman-whatsapp-service.git
cd GidOman-whatsapp-service
git log -1 --oneline

git archive --format=tar HEAD | docker build -t gidoman-app:latest -
```

В сборку попадают только файлы из последнего коммита. Локальные ключи и история отправок остаются на сервере. Параметр `-p gidoman` задаёт имя проекта Compose, чтобы сервис `app` использовал образ `gidoman-app`.

### 2. Подготовьте конфигурацию

При **новой установке** создайте файлы из примеров. При **переносе действующего сервиса** пропустите копирование примеров и перенесите файлы по инструкции ниже.

```bash
umask 077
cp -n .env.example .env
cp -n data/tours-example.json data/tours.json
nano .env
nano data/tours.json
```

Поместите JSON-ключ сервисного аккаунта Google в `credentials.json` рядом с `docker-compose.yml`. Дайте адресу из поля `client_email` доступ на чтение таблицы. Не добавляйте ключ и рабочие файлы конфигурации в Git.

| Переменная в `.env` | Значение |
| --- | --- |
| `API_URL` | Полный URL для отправки сообщений через Wazzup |
| `WABA_API_KEY` | Токен авторизации Wazzup |
| `CHANNEL_ID` | ID канала WhatsApp в Wazzup |
| `SHEET_ID` | ID таблицы между `/d/` и `/edit` в её URL |
| `SHEET_RANGE` | Диапазон без заголовка, например `Tours!A2:L` |
| `REVIEW_MESSAGE` | ID шаблона с просьбой оставить отзыв |
| `THANKYOU_MESSAGE` | ID шаблона благодарности |

В `data/tours.json` замените название тура, ID шаблонов и ссылки на изображения. Для каждого тура заполните `templateID` и `image` в обоих вариантах — `with_meeting_point` для места встречи и `with_pickup_hotel` для трансфера из отеля. После изменения этого файла перезапустите сервис.

#### Перенос с другого сервера

Сначала подготовьте новый образ. Затем остановите старый экземпляр из его каталога запуска (`docker compose stop app`, с прежним именем проекта, если его задавали). Убедитесь, что он остановлен. Скопируйте актуальные файлы по SSH. Пример для нового сервера, замените адрес и путь.

```bash
OLD='user@old-server:/opt/GidOman-whatsapp-service'
scp "$OLD/.env" "$OLD/credentials.json" .
scp "$OLD/data/tours.json" "$OLD/data/processed.json" ./data/
nano .env
```

Проверьте ID таблицы и канала в перенесённом `.env`. Не запускайте два экземпляра одновременно. Если перенос не удался, перед возобновлением работы старого экземпляра убедитесь, что новый не отправлял сообщения.

> [!IMPORTANT]
> `data/processed.json` хранит ID успешных отправок. Если файл отсутствует, повреждён или недоступен для чтения, сервис молча начинает с пустой историей и может повторно отправить сообщения. При переносе сверьте файл с оригиналом. При новой установке без истории проверьте все отмеченные строки таблицы до запуска.

### 3. Проверьте файлы без запуска рассылки

```bash
test -f credentials.json && test -f data/tours.json &&
chmod 600 .env credentials.json &&
docker compose -p gidoman config --quiet &&
docker image inspect gidoman-app:latest >/dev/null &&
docker compose -p gidoman run --rm --pull never --no-deps app node -e '
  const fs = require("node:fs");
  const read = path => JSON.parse(fs.readFileSync(path, "utf8"));
  for (const key of ["API_URL", "WABA_API_KEY", "CHANNEL_ID", "SHEET_ID",
                     "SHEET_RANGE", "REVIEW_MESSAGE", "THANKYOU_MESSAGE"]) {
    if (!process.env[key]?.trim()) throw Error("Missing " + key);
  }
  read("credentials.json");
  if (!Object.keys(read("data/tours.json")).length) throw Error("No tours");
  fs.accessSync("data", fs.constants.W_OK);
  if (fs.existsSync("data/processed.json")) {
    if (!Array.isArray(read("data/processed.json"))) throw Error("Invalid history");
    fs.accessSync("data/processed.json", fs.constants.W_OK);
  } else console.warn("No processed.json");
  console.log("OK");
'
```

Продолжайте только после успешной сборки и проверок. Команда проверяет наличие переменных, чтение JSON и права записи. Она не проверяет доступ к внешним API. При переносе предупреждение `No processed.json` требует проверки истории.

### 4. Запустите контейнер

```bash
docker compose -p gidoman up -d --no-build app
docker compose -p gidoman ps
docker compose -p gidoman logs --tail=100 -f app
```

`Ctrl+C` завершает просмотр логов. Контейнер продолжает работать в фоне. Политика `unless-stopped` автоматически перезапускает его после сбоя или перезагрузки сервера, если он не был остановлен вручную.

Для проверки добавьте в тестовую таблицу строку с подходящим туром, своим номером и статусом `ready`. Проверьте получение сообщения. Перед переходом на рабочую таблицу остановите контейнер, проверьте историю отправок и обновите `.env`. Чтобы применить изменения, пересоздайте контейнер.

```bash
docker compose -p gidoman up -d --no-build --force-recreate app
```

## Обслуживание

```bash
# Остановить и снова запустить существующий контейнер
docker compose -p gidoman stop app
docker compose -p gidoman start app

# Перечитать data/tours.json
docker compose -p gidoman restart app

# Обновить код на main и запустить новый образ только после успешной сборки
git pull --ff-only &&
  git archive --format=tar HEAD | docker build -t gidoman-app:latest - &&
  docker compose -p gidoman up -d --no-build --force-recreate app

# Остановить и удалить контейнер и сеть проекта
docker compose -p gidoman down
```

Каталог `./data` хранится на сервере и подключается в `/app/data`. Команда `down` сохраняет его содержимое. Ключ Google подключается только для чтения. Ограничьте доступ к логам — они могут содержать номера телефонов.

## Как сервис выбирает сообщения

Для диапазона с колонки A обязательны дата (A), имя (B), тур (E) и телефон (G). Отель (I) определяет вариант шаблона. При пустом поле или отметке `meeting point` используется место встречи.

| Колонка | Значение | Действие |
| --- | --- | --- |
| K | `ready` без учёта регистра | Отправить информацию о туре |
| L | `How was the tour?` | Попросить оставить отзыв |
| L | `Thank you` | Отправить благодарность |

Обе колонки могут сработать за одну проверку. Если для тура не найдены конфигурация, шаблон или изображение, сервис пропустит всю строку. При ошибке отправки повторная попытка возможна после изменения отфильтрованных данных или перезапуска.

## Локальный запуск без Docker

При установленном Node.js 22 подготовьте те же файлы конфигурации и остановите контейнер, если он запущен. Сообщения могут уйти сразу после запуска.

```bash
npm ci
npm start
```
