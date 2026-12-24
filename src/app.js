import { MessageController } from './messenger.js';
import { SheetsController } from './sheets.js';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { TourSorter } from '../utils/tour.sort.js';
import * as fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import dotenv from 'dotenv';
import { normalizeString } from '../utils/string.normalizer.js';
import { exec } from 'child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const ENV_PATH = join(__dirname, '../.env');

const TOURS_PATH = join(__dirname, '../data/tours.json');

dotenv.config({ path: ENV_PATH });

const credentialsSheets = {
    SCOPES: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
    CREDENTIALS_PATH: join(__dirname, '../credentials.json'),
};

const sheetsValues = {
    sheetId: process.env.SHEET_ID,
    sheetRange: [process.env.SHEET_RANGE],
};

const messengerController = new MessageController(process.env.API_URL, process.env.WABA_API_KEY, process.env.CHANNEL_ID);
const sheetsController = new SheetsController(credentialsSheets);

let toursList = {};

try {
    toursList = JSON.parse(await fs.readFile(TOURS_PATH, 'utf8'));
} catch (error) {
    console.error('Error with reading JSON', error);
}

const sorter = new TourSorter(toursList);

// --- Приветственное сообщение для новых бронирований ---
// WELCOME_MESSAGE — ID шаблона Wazzup. Если не задан, приветствия не отправляются.
// WELCOME_VALUES — какие поля строки подставлять в переменные шаблона, по порядку,
// через запятую: name, tour, date, hotel. Пусто — шаблон без переменных.
const WELCOME_TEMPLATE_ID = process.env.WELCOME_MESSAGE;
const WELCOME_FIELDS = (process.env.WELCOME_VALUES ?? '')
    .split(',')
    .map((f) => f.trim().toLowerCase())
    .filter(Boolean);
// Метка в processed.json: при первом запуске все уже существующие строки помечаются
// как обработанные без отправки, чтобы приветствие не ушло старым клиентам.
const WELCOME_INIT_MARKER = '__welcome_initialized__';
// WELCOME_TEST_PHONES — тестовый режим: номера через запятую. Если задан, приветствие
// уходит только на эти номера, а остальные новые бронирования помечаются без отправки
// (чтобы после снятия ограничения им не ушло старое приветствие).
const digitsOnly = (v) => String(v ?? '').replace(/\D/g, '');
const WELCOME_TEST_PHONES = new Set((process.env.WELCOME_TEST_PHONES ?? '').split(',').map(digitsOnly).filter(Boolean));

function welcomeRowId({ phone, tourName, date }) {
    const key = [normalizeString(phone), normalizeString(tourName), normalizeString(date)].join('|');
    return createHash('md5')
        .update(key + 'welcome')
        .digest('hex');
}

function welcomeValues({ customerName, tourName, date, hotel }) {
    const map = { name: customerName, tour: tourName, date, hotel };
    return WELCOME_FIELDS.map((f) => map[f] ?? '');
}

async function seedWelcomeIfNeeded(data) {
    if (await messengerController.wasProcessed(WELCOME_INIT_MARKER)) return false;
    const ids = data.filter((row) => row[6]).map((row) => welcomeRowId({ phone: row[6], tourName: row[4] ?? '', date: row[0] ?? '' }));
    await messengerController.markProcessedMany([...ids, WELCOME_INIT_MARKER]);
    console.log(`[Welcome] Первый запуск: ${ids.length} существующих бронирований помечены без отправки`);
    return true;
}

async function checkAndNotify() {
    const data = await sheetsController.pollSheets(sheetsValues.sheetId, sheetsValues.sheetRange);

    if (!data) {
        console.log('No changes, nothing to send');
        return;
    }

    // При первом запуске с приветствием только запоминаем текущие строки, ничего не отправляем.
    const welcomeEnabled = Boolean(WELCOME_TEMPLATE_ID);
    if (welcomeEnabled) await seedWelcomeIfNeeded(data);

    try {
        for (let tourData of data) {
            const phone = tourData[6];
            if (!phone) continue;

            const customerName = tourData[1] ?? '';
            const date = tourData[0] ?? '';
            const tourName = tourData[4] ?? '';
            const hotel = tourData[8] ?? '';
            const ready = tourData[10] ?? '';
            const review = tourData[11] ?? '';

            const hasMeetingPoint = normalizeString(hotel).includes('meetingpoint') || !hotel;

            if (welcomeEnabled) {
                try {
                    const welcomeId = welcomeRowId({ phone, tourName, date });
                    if (WELCOME_TEST_PHONES.size > 0 && !WELCOME_TEST_PHONES.has(digitsOnly(phone))) {
                        if (!(await messengerController.wasProcessed(welcomeId))) {
                            await messengerController.markProcessed(welcomeId);
                            console.log('[Welcome] Тестовый режим: номер не в списке, приветствие пропущено');
                        }
                    } else {
                        await messengerController.sendTemplate({
                            phone,
                            rowId: welcomeId,
                            templateId: WELCOME_TEMPLATE_ID,
                            templateValues: welcomeValues({ customerName, tourName, date, hotel }),
                        });
                    }
                } catch (err) {
                    console.error('[Welcome] Ошибка отправки приветствия:', err);
                }
            }

            const matchKey = sorter.bestMatchKey(tourName);
            if (!matchKey) {
                console.warn('No tour config for:', tourName);
                continue;
            }

            const cfg = toursList[matchKey];

            const templateConfig = hasMeetingPoint ? cfg.with_meeting_point : cfg.with_pickup_hotel;

            const image = templateConfig?.image;

            if (!templateConfig?.templateID) {
                console.warn('No template for tour:', tourName, '| meeting point:', hasMeetingPoint);
                continue;
            }

            if (!templateConfig?.image) {
                console.warn('No image for tour:', tourName);
                continue;
            }

            const templateId = templateConfig.templateID;

            const idSault = [normalizeString(phone), normalizeString(tourName), normalizeString(customerName), normalizeString(date)].join('|');

            if (typeof ready === 'string' && ready.trim().toLowerCase() === 'ready') {
                // console.log('is ready tour!', tourName);

                const rowId = createHash('md5')
                    .update(idSault + 'message')
                    .digest('hex');

                // console.log('message sent!', phone);
                await messengerController.sendTemplate({ phone, hotel, image, rowId, templateId });
            }

            if (review) {
                if (review === 'How was the tour?') {
                    // console.log("is review tour!");

                    const rowId = createHash('md5')
                        .update(idSault + 'How was the tour?')
                        .digest('hex');

                    // console.log('how was u tour message sent!', phone);
                    await messengerController.sendTemplate({ phone, rowId, templateId: process.env.REVIEW_MESSAGE });
                } else if (review === 'Thank you') {
                    // console.log("is thankyou tour!");

                    const rowId = createHash('md5')
                        .update(idSault + 'Thank you')
                        .digest('hex');

                    // console.log('thanks message sent!', phone);
                    await messengerController.sendTemplate({ phone, rowId, templateId: process.env.THANKYOU_MESSAGE });
                }
            }
        }
    } catch (err) {
        if (err.name === 'TypeError') {
            if (err.message === "Cannot read properties of undefined (reading 'templateID')") {
                console.error('No template for tour');
            }
        } else {
            console.error(err);
        }
    }
}

const INTERVAL_MS = 60 * 1000;

async function worker() {
    await messengerController.initProcessed();
    while (true) {
        try {
            await checkAndNotify();
        } catch (err) {
            console.error('checkAndNotify error:', err);
        }
        await new Promise((res) => setTimeout(res, INTERVAL_MS));
    }
}

await worker();
