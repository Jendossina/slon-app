const { test, expect } = require('@playwright/test');
const { AxeBuilder } = require('@axe-core/playwright');

// Ни один запрос из тестов не должен доезжать до боевой базы.
//
// Раньше часть запросов проскакивала мимо заглушек конкретного теста: в
// логах Supabase 29.09.2026 нашлись отказы по авторизации с тестовыми
// данными (assigned_to_id=eq.u1) — прогон тестов стучался в прод. Вреда не
// было, запросы отбивались, но в логах оставался мусор ровно там, где потом
// разбираешь настоящие жалобы сотрудников.
//
// Заглушка стоит первой, поэтому маршруты внутри тестов её перекрывают:
// Playwright выбирает последний подходящий маршрут. Вход (/auth/v1/) не
// трогаем — под настоящим логином работают тесты из authenticated.spec.js.
test.beforeEach(async ({ page }) => {
  for (const pattern of ['**/rest/v1/**', '**/storage/v1/**', '**/functions/v1/**', '**/realtime/v1/**']) {
    await page.route(pattern, (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  }
});

// Лёгкие дымовые тесты без логина: проверяют, что оболочка приложения
// (HTML + все 21 js-модуля + service worker) грузится и работает без
// ошибок. Экраны за логином (задачи, HR и т.д.) тут не проверяются —
// для этого нужен тестовый аккаунт, см. README при желании расширить.

test('страница логина открывается без ошибок консоли', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

  await page.goto('/');
  await expect(page).toHaveTitle(/Slon Shisha/);
  await expect(page.locator('#login-page')).toBeVisible();
  await expect(page.locator('#login-email')).toBeVisible();
  await expect(page.locator('#login-password')).toBeVisible();

  expect(errors).toEqual([]);
});

test('все js-модули загрузились и объявили свои функции', async ({ page }) => {
  await page.goto('/');
  const names = [
    'showScreen', 'loadHome', 'loadTasks', 'loadHR', 'loadFinance', 'loadCRM',
    'loadAdmin', 'loadSchedule', 'loadChecklist', 'loadKnowledgeBase', 'loadSupply',
    'loadDishware', 'loadBonus', 'openQuiz', 'loadDirectory', 'loadHelp', 'loadMyNotes', 'loadDashboard',
    'loadCalendar', 'loadFeed', 'loadReviews', 'initTeamChat',
    'escapeHtml', 'escJsAttr', 'doLogin', 'showApp',
  ];
  const missing = await page.evaluate((ns) => ns.filter((n) => typeof window[n] !== 'function'), names);
  expect(missing).toEqual([]);
});

// Кнопка «Обновить» в личном кабинете: должна дотянуться до service worker,
// а если новой версии нет — честно сказать, что и так последняя.
test('кнопка обновления сообщает, что версия уже последняя', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForFunction(() => typeof window.renderUpdateCard === 'function');

  let navigations = 0;
  page.on('framenavigated', (f) => { if (f === page.mainFrame()) navigations++; });

  const res = await page.evaluate(async () => {
    document.body.insertAdjacentHTML('beforeend', '<div id="update-card"></div>');
    await renderUpdateCard();
    const card = document.getElementById('update-card').innerText;
    await forceWebUpdate();
    return { card, status: document.getElementById('update-status').textContent, shell: await appShellVersion() };
  });

  expect(res.shell).toMatch(/^v\d+$/);              // версия содержимого видна
  expect(res.card).toContain('версия содержимого');
  expect(res.status).toContain('последняя версия'); // нового sw.js нет — обновлять нечего
  expect(navigations).toBe(0);                      // и страницу зря не перезагружаем
});

// Старший цеха: полный хозяин внутри своего отдела и никто за его пределами.
// Права даёт должность, а не роль в системе, поэтому легко случайно раздать
// лишнее — тест держит границу.
test('старший цеха ведёт свой отдел и не лезет в чужие', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => typeof window.canLeadDept === 'function');

  const res = await page.evaluate(() => {
    const as = (role, job, dept) => {
      currentProfile = { role, name: 'Тест', employee_id: 1 };
      currentEmployee = dept ? { id: 1, name: 'Тест', role: job, department: dept } : null;
    };
    const out = {};

    // шеф кальянной станции — обычный сотрудник по системной роли
    as('employee', 'Шеф кальянной станции', 'Кальянные мастера');
    out.lead = {
      isLead: isDeptLead(), dept: myLeadDept(),
      ownDept: canLeadDept('Кальянные мастера'), otherDept: canLeadDept('Повара'),
      ownSchedule: canEditScheduleDept('Кальянные мастера'), otherSchedule: canEditScheduleDept('Повара'),
      salary: canSeeSalaryRole(), finance: canSeeFinance(), adminPanel: canOpenAdminPanel(),
      fullStaff: canManageStaffFully(), editData: canEditData(),
      kbOwnBook: kbCanEdit({ edit_dept: 'Кальянные мастера' }),
      kbBarBook: kbCanEdit({ edit_role: 'admin' }),
      kbEquipment: kbCanEdit({ edit_role: 'manager' }),
      kbBooks: kbCanEditBooks(),
    };

    // рядовой кальянщик — прав цеха не получает
    as('employee', 'Кальянный мастер', 'Кальянные мастера');
    out.plain = { isLead: isDeptLead(), ownDept: canLeadDept('Кальянные мастера') };

    // управляющий ведёт любой отдел и правит любую книгу — как раньше
    as('admin', null, null);
    out.admin = { anyDept: canLeadDept('Повара'), kbOwnBook: kbCanEdit({ edit_dept: 'Кальянные мастера' }) };

    // менеджер ведёт отделы, но книга цеха сама по себе прав ему не даёт
    as('manager', null, null);
    out.manager = { anyDept: canLeadDept('Повара'), kbOwnBook: kbCanEdit({ edit_dept: 'Кальянные мастера' }) };

    // владелец только смотрит
    as('boss', 'Шеф кальянной станции', 'Кальянные мастера');
    out.boss = { isLead: isDeptLead(), ownDept: canLeadDept('Кальянные мастера') };
    return out;
  });

  // что старшему можно
  expect(res.lead.isLead).toBe(true);
  expect(res.lead.dept).toBe('Кальянные мастера');
  expect(res.lead.ownDept).toBe(true);
  // График старшие цехов с 12.11.2026 не правят (кроме двух поимённых — см. тест «график: кто может править»)
  expect(res.lead.ownSchedule).toBe(false);
  expect(res.lead.kbOwnBook).toBe(true);
  // и чего нельзя
  expect(res.lead.otherDept).toBe(false);
  expect(res.lead.otherSchedule).toBe(false);
  expect(res.lead.salary).toBe(false);
  expect(res.lead.finance).toBe(false);
  expect(res.lead.adminPanel).toBe(false);
  expect(res.lead.fullStaff).toBe(false);
  expect(res.lead.editData).toBe(false);
  expect(res.lead.kbBarBook).toBe(false);
  expect(res.lead.kbEquipment).toBe(false);
  expect(res.lead.kbBooks).toBe(false);

  expect(res.plain).toEqual({ isLead: false, ownDept: false });
  expect(res.admin.anyDept).toBe(true);
  expect(res.admin.kbOwnBook).toBe(true);      // админ правит любую книгу, как и раньше
  expect(res.manager.anyDept).toBe(true);
  expect(res.manager.kbOwnBook).toBe(false);   // а книга цеха — только старшему этого цеха
  expect(res.boss).toEqual({ isLead: false, ownDept: false });
});

// Отчёт по кальянам: вносит станция, сводку видит руководство и старший
// станции — и только свою вкладку, без денег заведения.
test('кальяны: кто вносит отчёт и кто видит сводку', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => typeof window.hookahCanReport === 'function');

  const res = await page.evaluate(() => {
    const as = (role, job, dept) => {
      currentProfile = { role, name: 'Тест', employee_id: 1 };
      currentEmployee = dept ? { id: 1, name: 'Тест', role: job, department: dept } : null;
    };
    const out = {};
    as('employee', 'Кальянный мастер', 'Кальянные мастера');
    out.master = { report: hookahCanReport(), stats: hookahCanSeeStats(), tabs: dashTabList().map(x=>x.id) };

    as('employee', 'Шеф кальянной станции', 'Кальянные мастера');
    out.lead = { report: hookahCanReport(), stats: hookahCanSeeStats(), tabs: dashTabList().map(x=>x.id) };

    as('employee', 'Повар', 'Повара');
    out.cook = { report: hookahCanReport(), stats: hookahCanSeeStats() };

    as('admin', null, null);
    out.admin = { report: hookahCanReport(), tabs: dashTabList().map(x=>x.id) };

    as('boss', null, null);
    out.boss = { tabs: dashTabList().map(x=>x.id) };
    return out;
  });

  // мастер вносит отчёт, но дашборд не открывает
  expect(res.master.report).toBe(true);
  expect(res.master.stats).toBe(false);
  // старший станции: вносит и видит сводку — но ТОЛЬКО вкладку кальянов
  expect(res.lead.report).toBe(true);
  expect(res.lead.stats).toBe(true);
  expect(res.lead.tabs).toEqual(['hookah']);
  // повар — мимо
  expect(res.cook.report).toBe(false);
  expect(res.cook.stats).toBe(false);
  // руководство видит всё, включая новую вкладку
  expect(res.admin.report).toBe(true);
  expect(res.admin.tabs).toContain('hookah');
  // «Обзор» был витриной выручки и ушёл вместе с финансами (FINANCE_ENABLED)
  expect(res.admin.tabs).not.toContain('overview');
  // владелец — касса (выручка, средний чек, ФОТ), сводка по явке и кальяны
  expect(res.boss.tabs).toEqual(['money', 'attendance', 'hookah']);
  expect(res.admin.tabs[0]).toBe('money');
});

// Полоска «доступна новая версия». Главное правило: она предлагает, а не
// перезагружает сама — однажды самовольная перезагрузка пришлась ровно на
// съёмку видео прихода и съела отметку.
test('полоска обновления предлагает, но не перезагружает сама', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => typeof window.showUpdateBanner === 'function');

  let navigations = 0;
  page.on('framenavigated', (f) => { if (f === page.mainFrame()) navigations++; });

  // 1) во время съёмки видео прихода полоска не лезет поверх камеры
  const duringRecording = await page.evaluate(() => {
    document.getElementById('checkin-recorder').style.display = 'flex';
    showUpdateBanner('web');
    const shown = getComputedStyle(document.getElementById('update-banner')).display !== 'none';
    document.getElementById('checkin-recorder').style.display = 'none';
    return shown;
  });
  expect(duringRecording).toBe(false);

  // 2) в обычной ситуации — показывается и ждёт нажатия
  const banner = await page.evaluate(() => {
    updateBannerShown = false;
    showUpdateBanner('web');
    const el = document.getElementById('update-banner');
    return { visible: getComputedStyle(el).display !== 'none', text: el.innerText };
  });
  expect(banner.visible).toBe(true);
  expect(banner.text).toContain('Доступна новая версия');
  expect(navigations).toBe(0);

  // 3) закрыли крестиком — исчезла
  const afterHide = await page.evaluate(() => {
    hideUpdateBanner();
    return getComputedStyle(document.getElementById('update-banner')).display !== 'none';
  });
  expect(afterHide).toBe(false);
});

// Го/стоп-лист: позиции берутся из меню кухни, ставятся кнопкой, а не руками.
test('го/стоп: поиск по меню и постановка одной кнопкой', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => typeof window.renderStopPickerList === 'function');

  const result = await page.evaluate(async () => {
    // права повара по кухне
    currentProfile = { name: 'Повар', role: 'employee', employee_id: 1 };
    currentEmployee = { id: 1, name: 'Повар', role: 'Повар', department: 'Повара' };
    currentUser = { id: 'u1', email: 'cook@slon.uz' };
    stopListActive = [];
    stopPickerArea = 'kitchen';

    const list = document.getElementById('stop-picker-list');
    stopPickerQuery = '';
    renderStopPickerList();
    const allRows = list.querySelectorAll('button').length;

    stopPickerQuery = 'цезарь';
    renderStopPickerList();
    const found = list.innerText;

    stopPickerQuery = 'такого блюда нет';
    renderStopPickerList();
    const empty = list.innerText;

    // позиция уже в листе — вместо кнопок «стоп/го» показываем «вернуть»
    stopListActive = [{ id: 7, area: 'kitchen', name: 'Греческий салат', state: 'stop' }];
    stopPickerQuery = 'греческий';
    renderStopPickerList();
    const withActive = list.innerText;

    return {
      allRows,
      caesarHasBoth: found.includes('Цезарь с курицей') && found.includes('Цезарь с креветками'),
      caesarNoOthers: !found.includes('Греческий салат'),
      emptyText: empty,
      activeShowsReturn: withActive.includes('Вернуть'),
      menuCount: kitchenMenuFlat().length,
    };
  });

  expect(result.menuCount).toBeGreaterThan(70);   // всё меню на месте
  expect(result.allRows).toBeGreaterThan(140);    // по две кнопки на позицию
  expect(result.caesarHasBoth).toBe(true);
  expect(result.caesarNoOthers).toBe(true);
  expect(result.emptyText).toContain('ничего не нашлось');
  expect(result.activeShowsReturn).toBe(true);
});

// Регресс-тест на жалобу «опять выкинуло на экран входа».
// Экран входа был виден по умолчанию, и пока приложение выясняло, кто вошёл,
// человек смотрел на форму пароля. С мгновенной загрузкой это стало особенно
// заметно. Теперь до ответа висит заставка, а форма входа появляется, только
// если сохранённого входа действительно нет.
test('вошедшему человеку форма входа не показывается (регресс-тест)', async ({ page }) => {
  // Ответ про профиль приходит с задержкой — имитируем мобильный интернет
  await page.route('**/rest/v1/profiles**', async (route) => {
    await new Promise((r) => setTimeout(r, 3000));
    await route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify([{ user_id: 'u1', name: 'Тест', role: 'employee', employee_id: null }]) });
  });
  await page.route('**/auth/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));

  await page.addInitScript(() => {
    // как будто человек уже вошёл: сессия лежит в хранилище
    const session = {
      access_token: 'test-token', token_type: 'bearer', expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: 'r',
      user: { id: 'u1', email: 'test@slon.uz', aud: 'authenticated', role: 'authenticated' },
    };
    localStorage.setItem('sb-omeomdkurvtvirhfkffu-auth-token', JSON.stringify(session));
  });

  await page.goto('/');
  // пока грузится профиль — заставка, а не форма пароля
  await expect(page.locator('#app-splash')).toBeVisible();
  await expect(page.locator('#login-page')).toBeHidden();
  await page.waitForTimeout(1500);
  await expect(page.locator('#login-page')).toBeHidden();

  // как только профиль пришёл — приложение
  await expect(page.locator('#app-page')).toBeVisible({ timeout: 15000 });
  await expect(page.locator('#login-page')).toBeHidden();
  await expect(page.locator('#app-splash')).toBeHidden();
});

// Установка версии качает только ядро — иначе на слабой связи она не доходит
// до конца, браузер её отменяет, и телефон навсегда остаётся на старой версии
// (ровно это случилось у сотрудников). Остальное кеш добирает на ходу.
test('service worker ставится малой кровью и добирает остальное на ходу', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => navigator.serviceWorker.ready);
  const afterInstall = await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.getRegistration();
    const keys = await caches.keys();
    const cache = await caches.open(keys[0]);
    return { registered: !!reg.active, files: (await cache.keys()).length, caches: keys.length };
  });
  expect(afterInstall.registered).toBe(true);
  expect(afterInstall.caches).toBe(1);            // ровно одна версия, без смеси
  expect(afterInstall.files).toBeGreaterThan(5);  // ядро на месте
  expect(afterInstall.files).toBeLessThan(15);    // но не вся оболочка разом

  // Второй запуск идёт уже через service worker — он и добирает остальные файлы
  const page2 = await page.context().newPage();
  await page2.goto('/');
  await page2.waitForTimeout(1500);
  const afterSecond = await page2.evaluate(async () => {
    const keys = await caches.keys();
    const cache = await caches.open(keys[0]);
    return (await cache.keys()).length;
  });
  expect(afterSecond).toBeGreaterThan(20);
});

// Ради этого всё и затевалось: на телефоне приложение не должно ждать сеть
// на каждом запуске. Прогретый кеш обязан поднимать приложение и без интернета.
test('приложение поднимается из кеша, а не из сети (регресс-тест)', async ({ page, context }) => {
  await page.goto('/');
  await page.evaluate(() => navigator.serviceWorker.ready);
  const warm = await context.newPage();          // прогреваем кеш вторым запуском
  await warm.goto('/');
  await warm.waitForTimeout(1500);

  await context.setOffline(true);
  const page2 = await context.newPage();
  const errors = [];
  page2.on('pageerror', (e) => errors.push(e.message));
  await page2.goto('/');
  await expect(page2.locator('#login-page')).toBeVisible();
  const ready = await page2.evaluate(() => typeof window.showApp === 'function' && typeof window.loadHome === 'function');
  // ресурсы, отданные service worker: пришли без сети, но с телом
  const fromCache = await page2.evaluate(() => performance.getEntriesByType('resource')
    .filter((r) => r.transferSize === 0 && r.decodedBodySize > 0).length);
  await context.setOffline(false);

  expect(ready).toBe(true);
  expect(fromCache).toBeGreaterThan(20);
  expect(errors).toEqual([]);
});

test('неверный пароль показывает ошибку, а не тишину', async ({ page }) => {
  // Ответ Auth подставляем сами — ровно тот, что отдаёт боевой сервер. Тест про
  // то, что приложение скажет человеку, а не про доступность сервера: с живой
  // сетью он падал от случайного таймаута, хотя код был ни при чём.
  await page.route('**/auth/v1/token**', (route) => route.fulfill({
    status: 400, contentType: 'application/json',
    body: JSON.stringify({ code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials' }),
  }));
  await page.goto('/');
  await page.fill('#login-email', 'no-such-user@slon.uz');
  await page.fill('#login-password', 'definitely-wrong-password');
  await page.click('button:has-text("Войти")');
  await expect(page.locator('#login-error')).toHaveText(/Неверный логин или пароль/, { timeout: 10000 });
});

test('страница логина проходит проверку доступности (axe-core)', async ({ page }) => {
  await page.goto('/');
  // meta-viewport отключено осознанно: масштаб в приложении закреплён по просьбе
  // владельца (15.08.2026) — сотрудники случайно разводили пальцы и оставались
  // на съехавшем экране. Axe справедливо считает это нарушением: людям со
  // слабым зрением зум нужен. Компромисс на будущее, если понадобится, —
  // собственная настройка размера шрифта в личном кабинете.
  const results = await new AxeBuilder({ page }).disableRules(['meta-viewport']).analyze();
  expect(results.violations, JSON.stringify(results.violations, null, 2)).toEqual([]);
});

// Регресс-тест: локальная переменная с именем `t` затеняла функцию перевода t(),
// из-за чего openKassaModal падал с "t is not a function" ДО открытия модалки —
// кнопка «Внести кассу» выглядела мёртвой, без единого видимого признака ошибки.
test('кнопка «Внести кассу» открывает модалку, а не падает (регресс-тест)', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  // Проверяем, что модалка открывается, а не то, как быстро отвечает боевая база
  await page.route('**/rest/v1/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.openKassaModal === 'function');

  const threw = await page.evaluate(async () => {
    try { await window.openKassaModal('2026-01-01'); return null; }
    catch (e) { return String(e && e.message || e); }
  });

  expect(threw, 'openKassaModal бросил исключение').toBeNull();
  await expect(page.locator('#modal-kassa')).toHaveClass(/open/);
  expect(errors.filter((e) => /is not a function/.test(e)), JSON.stringify(errors)).toEqual([]);
});

// Проверяет контракт: фото с EXIF «показывать зеркально» после сжатия должно
// выйти РАЗвёрнутым, потому что canvas.toBlob() EXIF не сохраняет.
// ВАЖНО: Chromium применяет EXIF к <img> сам, поэтому здесь проходит и старый
// код тоже — этот тест не воспроизводит жалобу, а сторожит поведение. Реально
// ориентацию теряют WebView/Samsung Internet, где drawImage берёт сырые пиксели.
test('compressImage применяет EXIF-ориентацию, а не зеркалит фото (регресс-тест)', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => typeof window.compressImage === 'function');

  const r = await page.evaluate(async () => {
    // Картинка: левая половина красная, правая синяя
    const c = document.createElement('canvas');
    c.width = 800; c.height = 400;
    const cx = c.getContext('2d');
    cx.fillStyle = '#ff0000'; cx.fillRect(0, 0, 400, 400);
    cx.fillStyle = '#0000ff'; cx.fillRect(400, 0, 400, 400);
    const plain = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.95));
    const bytes = new Uint8Array(await plain.arrayBuffer());

    // APP1 с Orientation = 2 («показывать зеркально по горизонтали»)
    const exif = new Uint8Array([
      0xFF,0xE1,0x00,0x22, 0x45,0x78,0x69,0x66,0x00,0x00,
      0x49,0x49,0x2A,0x00, 0x08,0x00,0x00,0x00,
      0x01,0x00,
      0x12,0x01,0x03,0x00, 0x01,0x00,0x00,0x00, 0x02,0x00,0x00,0x00,
      0x00,0x00,0x00,0x00,
    ]);
    const withExif = new Uint8Array(bytes.length + exif.length);
    withExif.set(bytes.subarray(0, 2), 0);             // SOI
    withExif.set(exif, 2);                             // APP1
    withExif.set(bytes.subarray(2), 2 + exif.length);  // остальное
    const file = new File([withExif], 'photo.jpg', { type: 'image/jpeg' });

    const out = await window.compressImage(file, 400, 0.7);
    const compressed = out !== file && out.size < file.size;

    // Читаем СЫРЫЕ пиксели результата (EXIF в нём уже нет)
    const bmp = await createImageBitmap(out, { imageOrientation: 'none' });
    const c2 = document.createElement('canvas');
    c2.width = bmp.width; c2.height = bmp.height;
    c2.getContext('2d').drawImage(bmp, 0, 0);
    const px = (x) => Array.from(c2.getContext('2d').getImageData(x, Math.round(bmp.height / 2), 1, 1).data);
    return { compressed, left: px(Math.round(bmp.width * 0.1)), right: px(Math.round(bmp.width * 0.9)) };
  });

  expect(r.compressed, 'сжатие не сработало — сравнение пикселей не показательно').toBe(true);
  // Orientation=2 => хранится [красный, синий], показывать надо [синий, красный]
  expect(r.left[2], `слева должно стать синим, получено rgb(${r.left.slice(0,3)})`).toBeGreaterThan(r.left[0]);
  expect(r.right[0], `справа должно стать красным, получено rgb(${r.right.slice(0,3)})`).toBeGreaterThan(r.right[2]);
});

// Телефон бармена (vivo Y35, Android WebView): раскодировать снимок на
// двенадцать мегапикселей целиком — это ~50 МБ памяти, которых там нет, а файл
// из камеры читается один раз, и после провалившейся тяжёлой попытки читать
// уже нечего. Пока тяжёлый путь шёл первым, сжатие не срабатывало ВООБЩЕ:
// в облако месяц уходили оригиналы по 3 МБ. Сторожим порядок попыток.
test('фото сжимается, даже когда полное раскодирование не проходит', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => typeof window.compressImage === 'function');

  const r = await page.evaluate(async () => {
    const c = document.createElement('canvas');
    c.width = 3060; c.height = 4080;                  // столько снимает vivo Y35
    const cx = c.getContext('2d');
    const g = cx.createLinearGradient(0, 0, 3060, 4080);
    g.addColorStop(0, '#cc3333'); g.addColorStop(1, '#3366cc');
    cx.fillStyle = g; cx.fillRect(0, 0, 3060, 4080);
    const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.95));
    const file = new File([blob], 'IMG_20260921.jpg', { type: 'image/jpeg' });

    const realBitmap = window.createImageBitmap;
    const realReader = window.FileReader;
    let heavyTried = false;
    window.createImageBitmap = (src, opts) => {
      if (src !== file) return realBitmap(src, opts);
      if (!(opts && opts.resizeWidth)) { heavyTried = true; throw new DOMException('нет памяти', 'InvalidStateError'); }
      if (heavyTried) throw new DOMException('файл уже прочитан', 'NotReadableError');
      return realBitmap(src, opts);
    };
    // запасной путь через <img> на таком телефоне тоже не проходит
    window.FileReader = class {
      readAsDataURL() { setTimeout(() => this.onerror && this.onerror(new Error('нет памяти')), 0); }
    };

    let out;
    try { out = await window.compressImage(file, 1024, 0.62); }
    finally { window.createImageBitmap = realBitmap; window.FileReader = realReader; }

    const bmp = await realBitmap(out);
    const side = Math.max(bmp.width, bmp.height);
    bmp.close();
    return { original: file.size, size: out.size, name: out.name, side };
  });

  expect(r.size, `ушёл оригинал на ${Math.round(r.original / 1024)} КБ`).toBeLessThan(r.original / 2);
  expect(r.side, 'сторона больше 1024 — значит сжатия не было').toBeLessThanOrEqual(1024);
  expect(r.name, 'имя файла потеряло символы').toBe('IMG_20260921.jpg');
});

// vivo Y35, 06.11.2026: по полю raw видно, что часть снимков телефон не даёт
// прочитать вовсе (NotReadableError) — ни arrayBuffer, ни createImageBitmap,
// ни <img>. Отправка файла при этом проходит, поэтому снимок гоняем через
// photo-echo и сжимаем вернувшиеся байты.
test('нечитаемый снимок сжимается через сервер', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => typeof window.compressImage === 'function');

  const r = await page.evaluate(async () => {
    const c = document.createElement('canvas');
    c.width = 3060; c.height = 4080;
    const cx = c.getContext('2d');
    cx.fillStyle = '#33aa66'; cx.fillRect(0, 0, 3060, 4080);
    const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.95));
    const file = new File([blob], 'IMG_20261103.jpg', { type: 'image/jpeg' });
    const unreadable = () => new DOMException('The requested file could not be read', 'NotReadableError');
    file.arrayBuffer = () => Promise.reject(unreadable());

    const realBitmap = window.createImageBitmap;
    const realObjUrl = URL.createObjectURL;
    const realFetch = window.fetch;
    const realSession = sb.auth.getSession;
    let echoed = 0;
    window.createImageBitmap = (src, opts) => { if (src === file) throw new DOMException('x', 'InvalidStateError'); return realBitmap(src, opts); };
    URL.createObjectURL = (o) => o === file ? 'blob:http://localhost/not-readable' : realObjUrl(o);
    sb.auth.getSession = async () => ({ data: { session: { access_token: 'test' } } });
    window.fetch = async (url, init) => {
      if (!String(url).endsWith('/functions/v1/photo-echo')) return realFetch(url, init);
      echoed++;
      const sent = init.body.get('file');
      if (!(sent instanceof File) || sent.size !== file.size || sent.name !== file.name) return new Response('wrong file', { status: 400 });
      return new Response(await Blob.prototype.arrayBuffer.call(sent), { headers: { 'Content-Type': 'application/octet-stream' } });
    };

    let out, fail;
    try { out = await window.compressImage(file, 1024, 0.62); fail = window.compressImage.lastFail; }
    finally {
      window.createImageBitmap = realBitmap; URL.createObjectURL = realObjUrl;
      window.fetch = realFetch; sb.auth.getSession = realSession;
    }
    const bmp = await realBitmap(out);
    const side = Math.max(bmp.width, bmp.height);
    bmp.close();
    return { original: file.size, size: out.size, side, echoed, fail, name: out.name };
  });

  expect(r.echoed, 'снимок не отправлялся на photo-echo').toBe(1);
  expect(r.size, `ушёл оригинал (${r.fail})`).toBeLessThan(r.original / 2);
  expect(r.side).toBeLessThanOrEqual(1024);
  expect(r.name).toBe('IMG_20261103.jpg');
});

// Превью выбранных снимков раньше было самим оригиналом в <img>: десять
// 12-мегапиксельных превью съедали память, и сжатие посреди пачки проваливалось
// (vivo Y35, 01.11.2026). Превью обязано быть маленькой картинкой; и первый
// провал лёгкого пути не должен сразу отдавать оригинал.
test('превью снимка маленькое, а сжатие переживает разовый провал', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => typeof window.renderMediaThumbs === 'function');

  const r = await page.evaluate(async () => {
    const c = document.createElement('canvas');
    c.width = 3060; c.height = 4080;
    const cx = c.getContext('2d');
    cx.fillStyle = '#3366cc'; cx.fillRect(0, 0, 3060, 4080);
    const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.95));
    const file = new File([blob], 'IMG_1.jpg', { type: 'image/jpeg' });

    const box = document.createElement('div');
    document.body.appendChild(box);
    await window.renderMediaThumbs(box, [file]);
    const img = box.querySelector('img');
    await img.decode();
    const thumbSide = Math.max(img.naturalWidth, img.naturalHeight);
    box.remove();

    // Первая лёгкая попытка падает, как от нехватки памяти; полное раскодирование тоже
    const realBitmap = window.createImageBitmap;
    let calls = 0;
    // compressImage работает с копией файла в памяти — узнаём её по размеру
    const ours = (src) => src instanceof Blob && src.size === file.size;
    window.createImageBitmap = (src, opts) => {
      if (!ours(src)) return realBitmap(src, opts);
      calls++;
      if (calls === 1 || !(opts && opts.resizeWidth)) throw new DOMException('нет памяти', 'InvalidStateError');
      return realBitmap(src, opts);
    };
    let out;
    try { out = await window.compressImage(file, 1024, 0.62); }
    finally { window.createImageBitmap = realBitmap; }
    return { thumbSide, original: file.size, size: out.size, calls, fail: window.compressImage.lastFail };
  });

  expect(r.thumbSide, 'превью — полноразмерный оригинал').toBeLessThanOrEqual(180);
  expect(r.calls, 'подмена не сработала — тест ничего не проверил').toBeGreaterThanOrEqual(2);
  expect(r.size, 'после разового провала ушёл оригинал').toBeLessThan(r.original / 2);
  expect(r.fail, 'сжатие удалось, а причина отказа записана').toBe('');
});

// 02.11.2026 у того же бармена провалились все попытки на всех снимках, и
// гадать, почему, было не по чему. Теперь причина отказа едет в базу рядом со
// ссылкой на снимок (поле raw).
test('несжавшийся снимок уходит с причиной отказа в поле raw', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => typeof window.compressImage === 'function');

  const r = await page.evaluate(async () => {
    const c = document.createElement('canvas');
    c.width = 2000; c.height = 1500;
    c.getContext('2d').fillRect(0, 0, 2000, 1500);
    const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.95));
    const file = new File([blob], 'IMG_2.jpg', { type: 'image/jpeg' });

    const realBitmap = window.createImageBitmap;
    const realToBlob = HTMLCanvasElement.prototype.toBlob;
    window.createImageBitmap = () => { throw new DOMException('нет памяти', 'InvalidStateError'); };
    HTMLCanvasElement.prototype.toBlob = function (cb) { setTimeout(() => cb(null), 0); };
    let out;
    try { out = await window.compressImage(file, 1024, 0.62); }
    finally { window.createImageBitmap = realBitmap; HTMLCanvasElement.prototype.toBlob = realToBlob; }
    return { same: out === file, fail: window.compressImage.lastFail };
  });

  expect(r.same, 'при отказе должен уходить сам оригинал').toBe(true);
  expect(r.fail).toContain('bmp:InvalidStateError');
  expect(r.fail).toContain('toBlob:null');
  expect(r.fail).toContain('image/jpeg');
});

// Математика разворота — то, чем приложение доворачивает фото в браузерах,
// которые не применяют EXIF сами (их в этом наборе тестов не воспроизвести).
test('applyOrientationTransform разворачивает верно (зеркало и поворот)', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => typeof window.applyOrientationTransform === 'function');

  const r = await page.evaluate(() => {
    // Источник: слева красный, справа синий; 80×40
    const s = document.createElement('canvas'); s.width = 80; s.height = 40;
    const sx = s.getContext('2d');
    sx.fillStyle = '#ff0000'; sx.fillRect(0, 0, 40, 40);
    sx.fillStyle = '#0000ff'; sx.fillRect(40, 0, 40, 40);

    const run = (o) => {
      const swap = window.orientationSwapsSides(o);
      const c = document.createElement('canvas');
      c.width = swap ? 40 : 80; c.height = swap ? 80 : 40;
      const cx = c.getContext('2d');
      window.applyOrientationTransform(cx, o, 80, 40);
      cx.drawImage(s, 0, 0, 80, 40);
      const at = (x, y) => Array.from(cx.getImageData(x, y, 1, 1).data);
      return { w: c.width, h: c.height, at };
    };

    const m = run(2);                                   // зеркало по горизонтали
    const mirrored = m.at(4, 20)[2] > m.at(4, 20)[0];   // слева должен стать синий
    const r6 = run(6);                                  // поворот на 90°
    return { mirrored, swapped: r6.w === 40 && r6.h === 80 };
  });

  expect(r.mirrored, 'ориентация 2 должна отзеркалить фото').toBe(true);
  expect(r.swapped, 'ориентация 6 должна поменять стороны местами').toBe(true);
});

// Регресс-тест: при обрыве связи показывали «Неверный логин или пароль», и человек
// на мобильном интернете перебирал пароли вместо того, чтобы чинить сеть.
test('при обрыве связи вход сообщает о сети, а не о пароле', async ({ page }) => {
  await page.route('**/auth/v1/token**', (route) => route.abort('failed'));

  await page.goto('/');
  await page.fill('#login-email', 'someone@slon.uz');
  await page.fill('#login-password', 'whatever');
  await page.click('button:has-text("Войти")');

  await expect(page.locator('#login-error')).toHaveText(/Нет связи с сервером/, { timeout: 15000 });
});

// Регресс-тест на жалобу «отметил приход — выкинуло на экран входа».
// Профиль не загрузился из-за связи, а код считал это «аккаунт не найден»
// и делал signOut. Обрыв связи не должен выводить человека из системы.
test('обрыв связи при загрузке профиля не выкидывает из аккаунта (регресс-тест)', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => typeof window.loadProfile === 'function');
  await page.route('**/rest/v1/profiles**', (route) => route.abort('failed'));

  const res = await page.evaluate(async () => {
    // currentUser объявлен через let — это не свойство window, присваиваем напрямую
    currentUser = { id: '00000000-0000-0000-0000-000000000001', email: 'x@slon.uz' };
    let signedOut = false;
    const realSignOut = sb.auth.signOut.bind(sb.auth);
    sb.auth.signOut = async () => { signedOut = true; return realSignOut(); };
    const out = await loadProfile();
    return { ok: out.ok, reason: out.reason, signedOut };
  });

  expect(res.ok).toBe(false);
  expect(res.reason).toBe('network');
  expect(res.signedOut).toBe(false);
});

// Проверка связи должна отличать «интернета нет» от «интернет есть, но до базы
// не доходит» — это разные причины, и чинят их по-разному.
test('проверка связи различает отсутствие интернета и недоступность базы', async ({ page }) => {
  // Сайт открывается, а база — нет: имитируем ограниченный тариф / блокировку
  await page.route('**/auth/v1/health**', (route) => route.abort('failed'));

  await page.goto('/');
  await page.waitForFunction(() => typeof window.runLoginDiagnostics === 'function');
  await page.evaluate(() => window.runLoginDiagnostics());

  await expect(page.locator('#login-diag')).toContainText(/до базы телефон не доходит/, { timeout: 20000 });
});

// Регресс-тест на реальную жалобу: «отметил все, а стало 52%».
// Пока шла запись в базу, отметки, сделанные в этот момент, затирались
// состоянием, собранным ДО её начала. Подменяем ответы PostgREST, чтобы
// запись была заметно медленной, и отмечаем пункты прямо во время неё.
test('галочки, поставленные во время сохранения, не теряются (регресс-тест)', async ({ page }) => {
  let server = [];                       // «состояние базы»
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  await page.route('**/rest/v1/checklist_logs**', async (route) => {
    const req = route.request();
    if (req.method() === 'GET') {
      await sleep(150);
      return route.fulfill({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 10, items_done: server.slice(), items_by: {} }),
      });
    }
    if (req.method() === 'PATCH') {
      const patch = JSON.parse(req.postData() || '{}');
      await sleep(300);                  // медленная запись — окно для потери отметок
      server = (patch.items_done || []).slice();
      return route.fulfill({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([{ id: 10 }]),
      });
    }
    return route.fulfill({ status: 200, headers: { 'content-type': 'application/json' }, body: '[]' });
  });

  await page.goto('/');
  await page.waitForFunction(() => typeof window.toggleChecklistItem === 'function');

  const local = await page.evaluate(async () => {
    // Переменные объявлены через let — снаружи через window их не задать, только так
    eval(`
      currentUser = { id: 'u1', email: 't@slon.uz' };
      currentProfile = { name: 'Тест', role: 'employee' };
      currentChecklistTemplate = { id: 1, items: [1,2,3,4,5].map(id => ({ id, text: 'п'+id, section: 'с' })) };
      currentChecklistLog = { id: 10, items_done: [], items_by: {} };
      clBaseline = [];
    `);
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));

    window.toggleChecklistItem(1, 1, '2026-07-27');
    await wait(600);                                   // запись началась
    [2, 3, 4, 5].forEach((id) => window.toggleChecklistItem(id, 1, '2026-07-27'));
    await wait(4000);                                  // даём досохраниться
    return eval('(currentChecklistLog.items_done || []).slice().sort((a,b)=>a-b)');
  });

  expect(local, 'в приложении должны остаться все 5 отметок').toEqual([1, 2, 3, 4, 5]);
  expect(server.slice().sort((a, b) => a - b), 'в базу должны уйти все 5 отметок').toEqual([1, 2, 3, 4, 5]);
});

// Права на график по должности: старший цеха правит только свой цех.
test('график: кто может править, а кто нет', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => typeof window.canEditScheduleDept === 'function');

  const r = await page.evaluate(() => {
    // С 12.11.2026 график правят менеджеры и управляющий; с 15.11 ещё поимённо
    // двое старших (SCHEDULE_EDITORS в core.js: id 44 — бар, 154 — кухня),
    // и только свой цех. Остальные старшие цехов график не правят.
    const check = (role, empRole, empDept, dept, empId = 1) => {
      eval(`
        currentProfile = { role: ${JSON.stringify(role)}, employee_id: ${empId} };
        currentEmployee = ${empRole ? `{ id:${empId}, role: ${JSON.stringify(empRole)}, department: ${JSON.stringify(empDept)} }` : 'null'};
      `);
      return window.canEditScheduleDept(dept);
    };
    return {
      adminAnyDept:      check('admin', null, null, 'Бармены'),
      managerAnyDept:    check('manager', null, null, 'Повара'),
      bossDenied:        check('boss', null, null, 'Бармены'),
      namedBarOwn:       check('employee', 'Бар менеджер', 'Бармены', 'Бармены', 44),
      namedBarOther:     check('employee', 'Бар менеджер', 'Бармены', 'Повара', 44),
      namedKitchenOwn:   check('employee', 'Шеф повар', 'Повара', 'Повара', 154),
      seniorBarOwnDept:  check('employee', 'Старший бармен', 'Бармены', 'Бармены'),
      sousChefOwn:       check('employee', 'Су-шеф', 'Повара', 'Повара'),
      seniorHookahOwn:   check('employee', 'Старший кальянный мастер', 'Кальянные мастера', 'Кальянные мастера'),
      lineBartender:     check('employee', 'Бармен', 'Бармены', 'Бармены'),
      lineCook:          check('employee', 'Повар', 'Повара', 'Повара'),
      waiterOwn:         check('employee', 'Официант', 'Официанты', 'Официанты'),
    };
  });

  // Кто ДОЛЖЕН мочь
  for (const k of ['adminAnyDept','managerAnyDept','namedBarOwn','namedKitchenOwn']) {
    expect(r[k], `${k} должен иметь право`).toBe(true);
  }
  // Кто НЕ должен
  for (const k of ['bossDenied','namedBarOther','seniorBarOwnDept','sousChefOwn','seniorHookahOwn','lineBartender','lineCook','waiterOwn']) {
    expect(r[k], `${k} НЕ должен иметь право`).toBe(false);
  }
});

// Регресс-тест: красная точка о новом сообщении горела каждый день, хотя никто
// не писал. Непрочитанным считалось всё с 2000 года, а отметка «просмотрено»
// живёт только в этом браузере — на новом устройстве вся история становилась
// непрочитанной навсегда.
test('точка о непрочитанном не горит от старых сообщений (регресс-тест)', async ({ page }) => {
  let rows = [];
  // Заглушка обязана уважать фильтр created_at=gt.<дата>, иначе тест ничего не проверяет:
  // отбор по дате делает сервер, и именно его вычисляет исправленный код.
  await page.route('**/rest/v1/team_chat**', (route) => {
    const url = new URL(route.request().url());
    const gt = (url.searchParams.get('created_at') || '').replace(/^gt\./, '');
    const out = gt ? rows.filter((r) => r.created_at > gt) : rows;
    return route.fulfill({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(out) });
  });

  await page.goto('/');
  await page.waitForFunction(() => typeof window.checkUnreadMessages === 'function');

  const setup = async () => page.evaluate(() => {
    localStorage.clear();
    eval(`
      currentUser = { id: 'u1', email: 't@slon.uz' };
      currentProfile = { role: 'admin', name: 'Тест' };
      hasUnreadChat = false;
    `);
  });

  // 1. Сообщение десятидневной давности — точки быть не должно
  rows = [{ id: 1, created_at: new Date(Date.now() - 10 * 864e5).toISOString(), channel: 'Официанты' }];
  await setup();
  await page.evaluate(() => window.checkUnreadMessages());
  const onOld = await page.evaluate(() => eval('hasUnreadChat'));

  // 2. Сообщение часовой давности на чистом устройстве — тоже нет: до первого
  //    запуска всё считается прочитанным, иначе точка загорится «из ниоткуда»
  rows = [{ id: 2, created_at: new Date(Date.now() - 3600e3).toISOString(), channel: 'Официанты' }];
  await setup();
  await page.evaluate(() => window.checkUnreadMessages());
  const onFirstRun = await page.evaluate(() => eval('hasUnreadChat'));

  // 3. Сообщение, пришедшее ПОСЛЕ того, как чат уже смотрели — точка нужна
  await page.evaluate(() => {
    localStorage.setItem('slon-lastseen-u1', new Date(Date.now() - 2 * 3600e3).toISOString());
  });
  await page.evaluate(() => window.checkUnreadMessages());
  const onFresh = await page.evaluate(() => eval('hasUnreadChat'));

  expect(onOld, 'сообщение 10-дневной давности не должно зажигать точку').toBe(false);
  expect(onFirstRun, 'на новом устройстве история не должна считаться непрочитанной').toBe(false);
  expect(onFresh, 'новое сообщение после просмотра должно зажигать точку').toBe(true);
});

// Регресс-тест: кнопки периода рисовались только «Обзором», поэтому на вкладке
// «Чек-листы» подсветка застревала — данные уже за «сегодня», а горит «месяц».
test('переключатель периода подсвечивается и вне «Обзора» (регресс-тест)', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) =>
    route.fulfill({ status: 200, headers: { 'content-type': 'application/json' }, body: '[]' }));

  await page.goto('/');
  await page.waitForFunction(() => typeof window.setDashPeriod === 'function');

  const active = () => page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('#dash-period-switcher button'));
    const lit = btns.filter((b) => b.style.background.includes('gold-dark')).map((b) => b.textContent.trim());
    return { count: btns.length, lit };
  });

  // Стоим на «Чек-листах» с периодом «месяц»
  await page.evaluate(() => {
    eval(`
      currentProfile = { role: 'admin', name: 'Тест' };
      currentFilial = 'chekhov';
      dashPeriod = 'month';
      dashTab = 'checklists';
    `);
    window.renderDashPeriods();
  });
  const before = await active();

  // Переключаем период, НЕ уходя с вкладки
  await page.evaluate(async () => { await window.setDashPeriod('today'); });
  const after = await active();

  expect(before.lit, 'сначала должен гореть «Месяц»').toEqual(['Месяц']);
  expect(after.lit, 'после переключения должен гореть «Сегодня», а не «Месяц»').toEqual(['Сегодня']);
});

// В сообщение чата можно вложить несколько фото (media = массив). Старые
// сообщения хранят одно вложение в media_url — они обязаны показываться так же.
test('в пузыре чата видно все вложения, и старые сообщения не ломаются', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => typeof window.chatBubbleHTML === 'function');

  const r = await page.evaluate(() => {
    const count = (html) => ({
      img: (html.match(/<img /g) || []).length,
      video: (html.match(/<video /g) || []).length,
    });
    const base = { id: 1, created_at: new Date().toISOString(), user_name: 'Тест', text: 'привет' };
    return {
      three: count(window.chatBubbleHTML({ ...base, media: [
        { url: 'https://x/1.jpg', type: 'image' },
        { url: 'https://x/2.jpg', type: 'image' },
        { url: 'https://x/3.mp4', type: 'video' },
      ] }, false, false)),
      one: count(window.chatBubbleHTML({ ...base, media: [{ url: 'https://x/1.jpg', type: 'image' }] }, false, false)),
      legacy: count(window.chatBubbleHTML({ ...base, media_url: 'https://x/old.jpg', media_type: 'image' }, false, false)),
      legacyVideo: count(window.chatBubbleHTML({ ...base, media_url: 'https://x/old.mp4', media_type: 'video' }, false, false)),
      noMedia: count(window.chatBubbleHTML(base, false, false)),
      // текст обязан уцелеть рядом с вложениями
      keepsText: window.chatBubbleHTML({ ...base, media: [
        { url: 'https://x/1.jpg', type: 'image' }, { url: 'https://x/2.jpg', type: 'image' },
      ] }, false, false).includes('привет'),
    };
  });

  expect(r.three, 'три вложения — три элемента, видео отдельно от картинок').toEqual({ img: 2, video: 1 });
  expect(r.one, 'одно вложение показывается как раньше').toEqual({ img: 1, video: 0 });
  expect(r.legacy, 'старое сообщение с media_url должно показываться').toEqual({ img: 1, video: 0 });
  expect(r.legacyVideo, 'старое видео тоже').toEqual({ img: 0, video: 1 });
  expect(r.noMedia, 'без вложений — ничего лишнего').toEqual({ img: 0, video: 0 });
  expect(r.keepsText, 'текст сообщения не должен теряться').toBe(true);
});

// База знаний: управляющий должен править только те книги, которые ему отдали
// (регламент по оборудованию), и не трогать Food Book / Bar Book — на них
// отвечает Помощник. То же правило продублировано в RLS.
test('база знаний: кто может править статьи и заводить книги', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => typeof window.kbCanEdit === 'function');

  const r = await page.evaluate(() => {
    const asRole = (role) => { eval(`currentProfile = { role: ${JSON.stringify(role)} }`); };
    const admin = { edit_role: 'admin' };
    const shared = { edit_role: 'manager' };
    const out = {};
    asRole('admin');
    out.adminAnyBook = window.kbCanEdit(admin);
    out.adminSharedBook = window.kbCanEdit(shared);
    out.adminMakesBooks = window.kbCanEditBooks();
    asRole('manager');
    out.managerAdminBook = window.kbCanEdit(admin);
    out.managerSharedBook = window.kbCanEdit(shared);
    out.managerMakesBooks = window.kbCanEditBooks();
    asRole('employee');
    out.employeeSharedBook = window.kbCanEdit(shared);
    asRole('boss');
    out.bossSharedBook = window.kbCanEdit(shared);
    return out;
  });

  for (const k of ['adminAnyBook', 'adminSharedBook', 'adminMakesBooks', 'managerSharedBook']) {
    expect(r[k], `${k} должен иметь право`).toBe(true);
  }
  for (const k of ['managerAdminBook', 'managerMakesBooks', 'employeeSharedBook', 'bossSharedBook']) {
    expect(r[k], `${k} НЕ должен иметь право`).toBe(false);
  }
});

// Инвентаризация посуды. Главное правило — слепой пересчёт: пока идёт
// инвентаризация, официант не должен нигде увидеть учётный остаток, иначе он
// перепишет цифру из системы вместо того, чтобы считать.
test('инвентаризация: официант считает вслепую, руководство видит остаток', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => typeof window.renderDishwareInvActive === 'function');

  const res = await page.evaluate(() => {
    // Остаток намеренно приметный: ищем это число в разметке
    const items = [
      { id: 1, name: 'Рокс',    category: 'Бар', qty: 98765, cost: 20000 },
      { id: 2, name: 'Чайник',  category: 'Бар', qty: 47,    cost: 30000 },
      { id: 3, name: 'Вилка',   category: 'Зал', qty: 124,   cost: 5000 },
    ];
    const out = {};
    const asRole = role => { currentProfile = { role, name: 'Тест', employee_id: 1 }; };

    dishwareStock = items;
    dishwareInv = { id: 10, date: '2026-08-08', filial: 'istikbol', status: 'open', started_by_name: 'Управляющий' };
    dishwareCounts = { 2: { item_id: 2, qty: 45, user_name: 'Азиз', updated_at: new Date().toISOString() } };
    dishwareInvZone = '';
    dishwareInvSearch = '';

    // --- официант на вкладке инвентаризации
    asRole('employee');
    renderDishwareInvActive();
    const invHtml = document.getElementById('dishware-content').innerHTML;
    out.invShowsStock = invHtml.includes('98765');
    out.invInputs = document.querySelectorAll('#dinv-list input[type=number]').length;
    out.invCountedValue = document.getElementById('dinv-qty-2').value;
    out.progress = document.getElementById('dinv-progress').textContent;
    out.hasApplyBtn = /openDishwareDiff/.test(invHtml);

    // --- официант на вкладке остатков: остаток тоже скрыт
    document.getElementById('dishware-content').innerHTML = '<div id="dishware-list"></div>';
    renderDishwareStock();
    out.stockShowsQtyWaiter = document.getElementById('dishware-list').innerHTML.includes('98765');

    // --- руководство остаток видит, и у него есть утверждение
    asRole('admin');
    document.getElementById('dishware-content').innerHTML = '<div id="dishware-list"></div>';
    renderDishwareStock();
    out.stockShowsQtyAdmin = document.getElementById('dishware-list').innerHTML.includes('98765');
    renderDishwareInvActive();
    out.adminHasApplyBtn = /openDishwareDiff/.test(document.getElementById('dishware-content').innerHTML);

    // --- фильтр по зоне отсекает чужие позиции
    dishwareInvZone = 'Зал';
    renderDishwareInvActive();
    out.hallRows = document.querySelectorAll('#dinv-list input[type=number]').length;

    // --- прогресс считается по внесённым пересчётам
    dishwareInvZone = '';
    out.prog = dishwareInvProgress();
    return out;
  });

  expect(res.invShowsStock, 'учётный остаток не должен попадать на экран пересчёта').toBe(false);
  expect(res.stockShowsQtyWaiter, 'на вкладке остатков официант тоже не видит число').toBe(false);
  expect(res.stockShowsQtyAdmin, 'руководству остаток виден').toBe(true);
  expect(res.invInputs).toBe(3);
  expect(res.invCountedValue, 'уже посчитанное подставляется в поле').toBe('45');
  expect(res.progress).toContain('1');
  expect(res.hasApplyBtn, 'официант не утверждает инвентаризацию').toBe(false);
  expect(res.adminHasApplyBtn, 'руководство утверждает').toBe(true);
  expect(res.hallRows, 'в зоне «Зал» одна позиция').toBe(1);
  expect(res.prog).toEqual({ done: 1, total: 3, pct: 33 });
});

// Регресс-тест на жалобу «сотрудник подошёл спросить, где отметить приход».
// Карточка со сменой и кнопкой отметки должна стоять выше всех прочих
// карточек главного экрана и попадать в первый экран телефона без прокрутки.
test('кнопка отметки прихода видна сразу, без прокрутки', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await page.goto('/');
  await page.waitForFunction(() => typeof window.renderShiftAndAttendance === 'function');

  const res = await page.evaluate(() => {
    const login = document.getElementById('login-page');
    if (login) login.style.display = 'none';
    document.getElementById('app-page').style.display = '';
    currentProfile = { role: 'employee', name: 'Тест', employee_id: 1 };
    const shift = { shift_start: '12:00', shift_end: '03:00', filial: 'istikbol', is_day_off: false };

    // Прочие карточки главной заполнены — как в обычный рабочий день
    for (const id of ['home-stoplist-card', 'home-announcements', 'install-app-card']) {
      document.getElementById(id).innerHTML = '<div class="card" style="height:90px;margin-bottom:12px"></div>';
    }

    const out = {};
    renderShiftAndAttendance(shift, null);
    const att = document.getElementById('home-attendance-card');
    const btn = att.querySelector('button');
    out.hasButton = !!btn && /startCheckIn/.test(btn.getAttribute('onclick') || '');
    out.buttonBottom = btn ? btn.getBoundingClientRect().bottom : 99999;

    // Порядок в разметке: отметка выше стоп-листа, объявлений и установки
    const pos = id => [...document.querySelectorAll('#screen-home .content > div')].indexOf(document.getElementById(id));
    out.attPos = pos('home-attendance-card');
    out.othersPos = ['home-stoplist-card', 'home-announcements', 'install-app-card'].map(pos);

    // Уже отметился — кнопки съёмки нет, есть время прихода
    renderShiftAndAttendance(shift, { id: 7, check_in_time: '11:58', is_late: false, checkin_video: 'x' });
    out.afterText = document.getElementById('home-attendance-card').textContent;
    out.afterHasRecordBtn = /startCheckIn/.test(document.getElementById('home-attendance-card').innerHTML);

    // Выходной — отмечаться нечего
    renderShiftAndAttendance({ is_day_off: true }, null);
    out.dayOffAtt = document.getElementById('home-attendance-card').innerHTML;
    out.dayOffShift = document.getElementById('home-shift-card').innerHTML;
    return out;
  });

  expect(res.hasButton, 'на карточке смены есть кнопка отметки').toBe(true);
  // 780 — высота экрана недорогого телефона; кнопка должна помещаться целиком
  expect(res.buttonBottom, 'кнопка попадает в первый экран').toBeLessThan(780);
  for (const p of res.othersPos) expect(res.attPos).toBeLessThan(p);
  expect(res.afterText).toContain('11:58');
  expect(res.afterHasRecordBtn, 'повторно отметиться нельзя').toBe(false);
  expect(res.dayOffAtt, 'в выходной отметки нет').toBe('');
  expect(res.dayOffShift.length, 'в выходной видно, что он выходной').toBeGreaterThan(0);
});

// Официант открывает приложение в начале смены, чтобы узнать свои столы.
// Карточка позиции должна показать и свои столы, и кто стоит на остальных.
test('официант видит свою позицию и столы на главном экране', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/rest/v1/waiter_position_assignments**', (route) => {
    const url = route.request().url();
    // свой запрос идёт с employee_id=eq.1, чужие — с neq.1
    const body = url.includes('employee_id=eq.1')
      ? [{ position_ids: [2], employee_name: 'Тест', split_from: '18:00:00' }]
      : [{ employee_name: 'Соснин Владислав Николаевич', position_ids: [1] },
         { employee_name: 'Атаханов Агабек Пайзуллаевич', position_ids: [3] }];
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.route('**/rest/v1/waiter_positions**', (route) => {
    const url = route.request().url();
    const all = [{ id: 1, name: 'Позиция 1', tables_list: '1, 2, 3, 4, 15', sort: 1 },
                 { id: 2, name: 'Позиция 2', tables_list: '5, 6, 7, 8, 9, 10, 11', sort: 2 },
                 { id: 3, name: 'Позиция 3', tables_list: '12, 13, 14, 16, 17', sort: 3 }];
    const ids = (url.match(/id=in\.%28([^)]*)%29/) || [])[1];
    const body = ids ? all.filter(p => ids.split('%2C').includes(String(p.id))) : all;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });

  await page.goto('/');
  await page.waitForFunction(() => typeof window.loadPositionCard === 'function');

  const res = await page.evaluate(async () => {
    document.getElementById('app-page').style.display = '';
    currentProfile = { role: 'employee', name: 'Тест', employee_id: 1 };
    await loadPositionCard({ shift_start: '11:00', is_day_off: false });
    const card = document.getElementById('home-position-card');
    const out = { text: card.textContent };
    // Кто выходит последним — тот и есть «полный состав», оговорка ему не нужна
    await loadPositionCard({ shift_start: '18:00', is_day_off: false });
    out.lastShiftText = document.getElementById('home-position-card').textContent;
    // В выходной делить нечего — карточки быть не должно
    await loadPositionCard({ is_day_off: true });
    out.dayOff = document.getElementById('home-position-card').innerHTML;
    return out;
  });

  expect(res.text, 'видно свою позицию').toContain('Позиция 2');
  expect(res.text, 'видно свои столы').toContain('5, 6, 7, 8, 9, 10, 11');
  expect(res.text, 'видно, кто на соседней позиции').toContain('Соснин Владислав');
  expect(res.text, 'отчество в списке не показываем').not.toContain('Николаевич');
  expect(res.text, 'предупреждаем, что до 18:00 зал общий').toContain('18:00');
  expect(res.lastShiftText, 'вышедшему последним оговорка не нужна').not.toContain('зал общий');
  expect(res.dayOff, 'в выходной позиции нет').toBe('');
});

// Вкладка «Позиции в зале» нужна, когда официант говорит «мне вечно достаётся
// слабая». Главная цифра — вес на смену, а не количество смен: позиции
// неравноценны. Плюс отдельно видно повторы подряд и ручные правки.
test('дашборд показывает перекос по позициям и повторы подряд', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/rest/v1/waiter_positions**', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify([{ id: 1, name: 'Позиция 1', weight: 2, sort: 1 },
                          { id: 2, name: 'Позиция 2', weight: 3, sort: 2 },
                          { id: 3, name: 'Позиция 3', weight: 1, sort: 3 }]),
  }));
  await page.route('**/rest/v1/waiter_position_assignments**', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify([
      // Счастливчик: две смены подряд на топовой — и перекос, и повтор
      { date: '2026-08-10', employee_id: 1, employee_name: 'Счастливчик Тест', position_ids: [2], weight: 3, source: 'auto' },
      { date: '2026-08-11', employee_id: 1, employee_name: 'Счастливчик Тест', position_ids: [2], weight: 3, source: 'manual' },
      // Обделённый: две смены на слабой
      { date: '2026-08-10', employee_id: 2, employee_name: 'Обделённый Тест', position_ids: [3], weight: 1, source: 'auto' },
      { date: '2026-08-11', employee_id: 2, employee_name: 'Обделённый Тест', position_ids: [1], weight: 2, source: 'auto' },
    ]),
  }));

  await page.goto('/');
  await page.waitForFunction(() => typeof window.loadDashPositions === 'function');

  const res = await page.evaluate(async () => {
    document.getElementById('app-page').style.display = '';
    currentProfile = { role: 'admin', name: 'Тест' };
    await loadDashPositions();
    return document.getElementById('dashboard-content').textContent;
  });

  expect(res, 'видно обоих официантов').toContain('Счастливчик');
  expect(res, 'вес на смену у счастливчика 3,0').toContain('3,0');
  expect(res, 'вес на смену у обделённого 1,5').toContain('1,5');
  expect(res, 'перекос посчитан: 3,0 − 1,5').toContain('1,5');
  expect(res, 'повтор подряд найден').toContain('Одна позиция две смены подряд');
  expect(res, 'ручная правка отмечена').toContain('Расставлено вручную');
});

// Отметка прихода без видео не записывается (16.12.2026).
// С 12.08 приход уходил в базу ДО камеры (спасали старые APK без разрешения
// CAMERA), и этим стали пользоваться: отметился, запись отменил — приход есть,
// видео нет. Теперь порядок обратный: сперва ролик, потом приход. Проверяем,
// что без ролика (отмена, камера не открылась) записи нет, а с роликом из
// запасной системной камеры приход записывается и видео к нему уходит.
test('приход без видео не записывается, с видео — записывается', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/functions/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  await page.route('**/storage/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"Key":"x"}' }));
  await page.route('**/rest/v1/schedules**', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify([{ id: 1, employee_id: 1, shift_start: '12:00', shift_end: '23:00', filial: 'chekhov', is_day_off: false }]),
  }));

  const record = { id: 55, employee_id: 1, check_in_time: '12:03', is_late: false, late_minutes: 0, penalty: 0, checkin_video: null };
  const posted = [];
  await page.route('**/rest/v1/attendance**', (route) => {
    const req = route.request();
    if (req.method() === 'POST') {
      posted.push(req.postDataJSON());
      return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify(record) });
    }
    if (req.method() === 'PATCH') return route.fulfill({ status: 204, body: '' });
    const single = (req.headers()['accept'] || '').includes('vnd.pgrst.object');
    const body = single ? JSON.stringify({ checkin_video: null }) : JSON.stringify(posted.length ? [record] : []);
    return route.fulfill({ status: 200, contentType: 'application/json', body });
  });

  await page.goto('/');
  await page.waitForFunction(() => typeof window.startCheckIn === 'function');

  const res = await page.evaluate(async () => {
    const login = document.getElementById('login-page');
    if (login) login.style.display = 'none';
    document.getElementById('app-page').style.display = '';
    currentProfile = { role: 'employee', name: 'Тест', employee_id: 1 };
    currentUser = { id: '00000000-0000-0000-0000-000000000001', email: 'x@slon.uz' };
    await loadHome();

    // Камера в приложении не открывается — открывается системная
    navigator.mediaDevices.getUserMedia = () => Promise.reject(Object.assign(new Error('no'), { name: 'NotAllowedError' }));
    let fallbackOpened = 0;
    const input = document.getElementById('checkin-video-file');
    input.click = () => { fallbackOpened++; };

    await startCheckIn();
    // Человек закрыл системную камеру, ничего не сняв
    await new Promise(r => setTimeout(r, 300));
    const before = {
      status: document.getElementById('checkin-status')?.textContent || '',
      hasRecordBtn: /startCheckIn/.test(document.getElementById('home-attendance-card').innerHTML),
    };

    // Второй заход: снял ролик системной камерой
    await startCheckIn();
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(4096)], 'v.mp4', { type: 'video/mp4' }));
    input.files = dt.files;
    await onCheckInVideo(input);
    return { fallbackOpened, before };
  });

  expect(res.fallbackOpened, 'запасная камера предложена').toBe(2);
  expect(res.before.status, 'человеку сказано, что без видео отметки нет').toMatch(/без видео/i);
  expect(res.before.hasRecordBtn, 'кнопка отметки осталась — можно снять заново').toBe(true);
  expect(posted.length, 'приход записан ровно один раз — после ролика').toBe(1);
  expect(posted[0].employee_id).toBe(1);
});

// Ролик «пол или палец на камере» не засчитывается (16.12.2026): чёрный и
// однотонный кадр отсекает сам телефон, остальное решает ИИ (check-face);
// если ИИ недоступен — отметку пропускаем, а не держим человека.
test('видео прихода без лица не засчитывается', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  let aiAnswer = { ok: true, face: false, reason: 'no_person' };
  let aiStatus = 200;
  await page.route('**/functions/v1/check-face', (route) =>
    route.fulfill({ status: aiStatus, contentType: 'application/json', body: JSON.stringify(aiAnswer) }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.checkCheckinFace === 'function');

  const setAi = async (answer, status) => { aiAnswer = answer; aiStatus = status; };
  const frame = (kind) => page.evaluate((kind) => {
    const c = document.createElement('canvas'); c.width = 320; c.height = 240;
    const ctx = c.getContext('2d');
    if (kind === 'black') { ctx.fillStyle = '#050505'; ctx.fillRect(0, 0, 320, 240); }
    else if (kind === 'finger') { ctx.fillStyle = '#b5574a'; ctx.fillRect(0, 0, 320, 240); }
    else if (kind === 'hand' || kind === 'handbright') {
      // Рука на камере: красноватое пятно, свет сквозь пальцы — плавный перепад
      const g = ctx.createRadialGradient(160, 120, 10, 160, 120, 200);
      if (kind === 'hand') { g.addColorStop(0, '#5a2a26'); g.addColorStop(1, '#1e1210'); }
      else { g.addColorStop(0, '#c2766a'); g.addColorStop(1, '#6e3c34'); }
      ctx.fillStyle = g; ctx.fillRect(0, 0, 320, 240);
    }
    else if (kind === 'dimroom') {
      // Тёмный зал, но видно человека: тёмный фон и светлое пятно лица
      ctx.fillStyle = '#141414'; ctx.fillRect(0, 0, 320, 240);
      ctx.fillStyle = '#8a7060'; ctx.beginPath(); ctx.ellipse(160, 110, 55, 70, 0, 0, 7); ctx.fill();
      ctx.fillStyle = '#3a3030'; ctx.fillRect(90, 190, 140, 50);
    }
    else { for (let i = 0; i < 400; i++) { ctx.fillStyle = `hsl(${i * 37 % 360},60%,${30 + i % 50}%)`; ctx.fillRect((i * 53) % 320, (i * 29) % 240, 24, 24); } }
    return c.toDataURL('image/jpeg', 0.7);
  }, kind);

  const black = await frame('black'), finger = await frame('finger'), scene = await frame('scene');
  const run = (frames) => page.evaluate((frames) => checkCheckinFace(frames), frames);

  expect((await run([black, black])).ok, 'чёрный кадр — переснять').toBe(false);
  expect((await run([finger, finger])).ok, 'палец на камере — переснять').toBe(false);
  const hand = await frame('hand'), handbright = await frame('handbright'), dimroom = await frame('dimroom');
  const verdicts = await page.evaluate(async (fs) => Promise.all(fs.map(frameLooksBlocked)), [hand, handbright, dimroom, scene]);
  expect(verdicts[0], 'тёмная рука на камере распознана').not.toBe('');
  expect(verdicts[1], 'рука на свету (красное пятно) распознана').not.toBe('');
  expect(verdicts[2], 'тёмный зал с человеком — не брак').toBe('');
  expect(verdicts[3], 'обычная сцена — не брак').toBe('');
  expect((await run([scene, scene])).ok, 'ИИ не нашёл лицо — переснять').toBe(false);
  await setAi({ ok: true, face: true, reason: 'face' }, 200);
  expect((await run([scene])).ok, 'лицо есть — засчитываем').toBe(true);
  await setAi({ error: 'down' }, 500);
  expect((await run([scene])).ok, 'ИИ сломан — не мешаем отметиться').toBe(true);
  expect((await run([])).ok, 'кадров нет — не мешаем').toBe(true);

  // «Дослать видео» к уже существующей отметке проверяется так же (16.12:
  // через досылку прошёл ролик с закрытой рукой камерой)
  const resend = await page.evaluate(async (black) => {
    currentProfile = { role: 'employee', name: 'Тест', employee_id: 1 };
    let sent = 0;
    attachCheckinVideo = async () => { sent++; return true; };
    checkinFrames = [black, black];
    await startResendVideo(55).catch(() => {});
    // recordCheckinVideo в тесте камеру не откроет — вызываем готовый обработчик напрямую
    if (checkinOnReady) { checkinFrames = [black, black]; await checkinOnReady(new File([new Uint8Array(10)], 'v.mp4', { type: 'video/mp4' })); }
    return sent;
  }, black);
  expect(resend, 'досылка ролика без лица не уходит').toBe(0);
});

// Гео-проверка прихода (вернули 16.12.2026): идёт ДО камеры. Далеко от точки
// филиала — камера не открывается и прихода нет; рядом — съёмка начинается.
test('гео: далеко от заведения отметиться нельзя, рядом — можно', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/rest/v1/filial_geo**', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ filial: 'chekhov', lat: 41.3111, lng: 69.2797, radius_m: 50 }),
  }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.startCheckIn === 'function');

  const res = await page.evaluate(async () => {
    currentProfile = { role: 'employee', name: 'Тест', employee_id: 1 };
    currentUser = { id: '00000000-0000-0000-0000-000000000001', email: 'x@slon.uz' };
    let cameraAsked = 0;
    navigator.mediaDevices.getUserMedia = async () => { cameraAsked++; throw Object.assign(new Error('x'), { name: 'NotAllowedError' }); };
    document.getElementById('checkin-video-file').click = () => {};
    const at = (lat, lng) => { navigator.geolocation.getCurrentPosition = (ok) => ok({ coords: { latitude: lat, longitude: lng, accuracy: 20 } }); };
    const out = {};
    at(41.3300, 69.2797);                       // ~2 км
    await startCheckIn();
    out.farCamera = cameraAsked;
    out.farStatus = (await verifyCheckinLocation('chekhov')).message || '';
    at(41.3112, 69.2798);                       // ~15 м
    await startCheckIn();
    out.nearCamera = cameraAsked;
    // Нет доступа к геолокации
    navigator.geolocation.getCurrentPosition = (ok, fail) => fail({ code: 1, message: 'denied' });
    out.denied = await verifyCheckinLocation('chekhov');
    out.oldApk = (() => {
      const ua = Object.getOwnPropertyDescriptor(Navigator.prototype, 'userAgent');
      Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (Linux; Android 16; X; wv) AppleWebKit SlonApp/1.2.4', configurable: true });
      const r = isOldApkWithoutGeo();
      Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (Linux; Android 16; X; wv) AppleWebKit SlonApp/1.2.5', configurable: true });
      const r2 = isOldApkWithoutGeo();
      return [r, r2];
    })();
    return out;
  });

  expect(res.farCamera, 'далеко — камеру не открываем').toBe(0);
  expect(res.farStatus, 'человеку сказано, что он далеко').toContain('м от');
  expect(res.nearCamera, 'рядом — переходим к съёмке').toBe(1);
  expect(res.denied.ok, 'нет доступа к геолокации — отметки нет').toBe(false);
  expect(res.oldApk, 'старая сборка APK распознаётся, новая — нет').toEqual([true, false]);
});

// Отмена записи в приложении — отметки нет
test('отмена записи видео не оставляет отметку прихода', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/functions/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  const posted = [];
  await page.route('**/rest/v1/attendance**', (route) => {
    if (route.request().method() === 'POST') posted.push(1);
    return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });
  await page.goto('/');
  await page.waitForFunction(() => typeof window.startCheckIn === 'function');

  const how = await page.evaluate(async () => {
    currentProfile = { role: 'employee', name: 'Тест', employee_id: 1 };
    currentUser = { id: '00000000-0000-0000-0000-000000000001', email: 'x@slon.uz' };
    // Камера «есть»: поток с холста
    const c = document.createElement('canvas'); c.width = 64; c.height = 48;
    const ctx = c.getContext('2d');
    const draw = setInterval(() => { ctx.fillStyle = '#' + Math.floor(Math.random()*0xffffff).toString(16).padStart(6,'0'); ctx.fillRect(0,0,64,48); }, 50);
    navigator.mediaDevices.getUserMedia = async () => c.captureStream(15);
    await startCheckIn();
    const recording = document.getElementById('checkin-recorder').style.display === 'flex';
    await new Promise(r => setTimeout(r, 1000));
    cancelCheckinRecording();
    await new Promise(r => setTimeout(r, 5000));   // дольше, чем длится запись
    clearInterval(draw);
    return recording;
  });

  expect(how, 'запись шла').toBe(true);
  expect(posted.length, 'после отмены прихода в базе нет').toBe(0);
});

// Точка непрочитанных сообщений опрашивала чат раз в 15 секунд и на каждый тик
// заново спрашивала у базы цех сотрудника — тот самый, что уже лежит в
// currentEmployee с момента входа. В логах это видно как ровный ряд запросов
// employees?select=department каждые 15 секунд с телефона сотрудника; за смену
// набегали тысячи. Цех берём из карточки, а свёрнутое приложение не опрашиваем.
test('опрос непрочитанных не ходит за цехом и молчит в фоне', async ({ page }) => {
  const deptCalls = [];
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/rest/v1/employees**', (route) => {
    deptCalls.push(route.request().url());
    return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });

  await page.goto('/');
  await page.waitForFunction(() => typeof window.checkUnreadMessages === 'function');

  const res = await page.evaluate(async () => {
    currentUser = { id: '00000000-0000-0000-0000-000000000001', email: 'x@slon.uz' };
    currentProfile = { role: 'employee', name: 'Тест', employee_id: 72 };
    currentEmployee = { id: 72, name: 'Тест', role: 'Бармен', department: 'Бармены', salary: null };

    await checkUnreadMessages();
    const pollingWhileVisible = unreadPollInterval !== null;

    // Сворачиваем приложение
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    const pollingWhileHidden = unreadPollInterval !== null;

    // и возвращаемся обратно
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    return { pollingWhileVisible, pollingWhileHidden, pollingAfterReturn: unreadPollInterval !== null };
  });

  expect(deptCalls, 'цех берётся из карточки, а не из базы').toEqual([]);
  expect(res.pollingWhileVisible, 'на экране опрос идёт').toBe(true);
  expect(res.pollingWhileHidden, 'в фоне опрос остановлен').toBe(false);
  expect(res.pollingAfterReturn, 'при возврате опрос возобновляется').toBe(true);
});

// Заявки на замену и об опоздании: кто вправе вынести решение. Матрицу отделов
// держит соседний тест (canApproveDept), здесь — обвязка вокруг неё: владелец
// только смотрит, свою заявку шеф цеха не утверждает сам (она уходит наверх),
// и решённую заявку не перерешивают.
test('заявки: кто может одобрять, а кто нет', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => typeof window.canDecideRequest === 'function');

  const r = await page.evaluate(() => {
    const check = (role, empRole, empDept, req) => {
      currentProfile = { role, employee_id: 1 };
      currentEmployee = empRole ? { id: 1, role: empRole, department: empDept } : null;
      return window.canDecideRequest(Object.assign({ status: 'pending', employee_id: 2 }, req));
    };
    return {
      adminAnyDept:     check('admin', null, null, { department: 'Бармены' }),
      managerAnyDept:   check('manager', null, null, { department: 'Официанты' }),
      bossDenied:       check('boss', null, null, { department: 'Бармены' }),
      chefOwnDept:      check('employee', 'Шеф бармен', 'Бармены', { department: 'Бармены' }),
      chefOtherDept:    check('employee', 'Шеф бармен', 'Бармены', { department: 'Повара' }),
      chefOwnRequest:   check('employee', 'Шеф бармен', 'Бармены', { department: 'Бармены', employee_id: 1 }),
      seniorOwnDept:    check('employee', 'Старший бармен', 'Бармены', { department: 'Бармены' }),
      adminOwnRequest:  check('admin', null, null, { department: 'Бармены', employee_id: 1 }),
      lineWaiter:       check('employee', 'Официант', 'Официанты', { department: 'Официанты' }),
      alreadyDecided:   check('admin', null, null, { department: 'Бармены', status: 'approved' }),
    };
  });

  for (const k of ['adminAnyDept','managerAnyDept','chefOwnDept','adminOwnRequest']) {
    expect(r[k], `${k} должен мочь решать`).toBe(true);
  }
  for (const k of ['bossDenied','chefOtherDept','chefOwnRequest','seniorOwnDept','lineWaiter','alreadyDecided']) {
    expect(r[k], `${k} НЕ должен мочь решать`).toBe(false);
  }
});

// Запуск Истикбола (16.08.2026). До него весь состав, кроме управляющих, был
// приколочен к пилотному Чехову. Теперь филиал берётся из карточки сотрудника:
// человек видит тот, где работает, и не может отметиться в чужом.
test('филиал берётся из карточки сотрудника', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.myFilials === 'function');

  const r = await page.evaluate(() => {
    const setup = (role, filials) => {
      currentProfile = { role, employee_id: filials ? 1 : null };
      currentEmployee = filials ? { id: 1, role: 'Официант', department: 'Официанты', filials } : null;
    };
    const ids = () => myFilials().map(f => f.id);
    const out = {};

    setup('admin', null);            out.admin = ids();
    setup('boss', null);             out.boss = ids();
    setup('employee', ['chekhov']);  out.chekhovOnly = ids();
    setup('employee', ['istikbol']); out.istikbolOnly = ids();
    setup('employee', ['istikbol','chekhov']); out.both = ids();
    setup('employee', []);           out.noCard = ids();

    // Переключатель: одному филиалу переключать нечего
    setup('employee', ['istikbol']);
    renderFilialSwitcher();
    out.switcherHiddenForOne = document.getElementById('filial-switcher').style.display === 'none';
    setup('employee', ['istikbol','chekhov']);
    renderFilialSwitcher();
    out.switcherShownForTwo = document.getElementById('filial-switcher').style.display !== 'none';

    // Чужой филиал не открывается даже прямым вызовом
    setup('employee', ['istikbol']);
    currentFilial = 'istikbol';
    switchFilial('chekhov');
    out.afterForeignSwitch = currentFilial;

    // Застрявший с пилота чужой филиал чинится при входе
    setup('employee', ['istikbol']);
    currentFilial = 'chekhov';
    showApp();
    out.afterShowApp = currentFilial;
    return out;
  });

  expect(r.admin, 'управляющий видит оба').toEqual(['istikbol','chekhov']);
  expect(r.boss, 'владелец видит оба').toEqual(['istikbol','chekhov']);
  expect(r.chekhovOnly, 'сотрудник Чехова — только Чехов').toEqual(['chekhov']);
  expect(r.istikbolOnly, 'сотрудник Истикбола — только Истикбол').toEqual(['istikbol']);
  expect(r.both, 'кто работает в обоих — видит оба').toEqual(['istikbol','chekhov']);
  expect(r.noCard, 'аккаунт без карточки не остаётся без филиала').toEqual(['istikbol','chekhov']);
  expect(r.switcherHiddenForOne, 'при одном филиале переключателя нет').toBe(true);
  expect(r.switcherShownForTwo, 'при двух переключатель есть').toBe(true);
  expect(r.afterForeignSwitch, 'в чужой филиал не пускает').toBe('istikbol');
  expect(r.afterShowApp, 'чужой филиал из памяти исправляется на свой').toBe('istikbol');
});

// Жалоба «фото в чек-листах грузятся вечно» (14.08.2026). Файлы отправлялись
// по очереди: три снимка = три ожидания подряд на мобильном интернете. Сжатие
// оставляем последовательным (декодирование снимка съедает память), а отправку
// пускаем разом — узкое место именно сеть.
test('фото чек-листа отправляются разом, а не по очереди', async ({ page }) => {
  let inFlight = 0, peak = 0;
  const uploaded = [];

  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  let savedLog = null;
  await page.route('**/rest/v1/checklist_logs**', (route) => {
    const req = route.request();
    if (req.method() === 'PATCH' || req.method() === 'POST') savedLog = req.postDataJSON();
    return route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ id: 5, items_done: [], items_by: {}, media: [] }),
    });
  });
  await page.route('**/storage/v1/object/**', async (route) => {
    if (route.request().method() !== 'POST') return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    uploaded.push(route.request().url());
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 250));   // изображаем медленную связь
    inFlight--;
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"Key":"ok"}' });
  });

  await page.goto('/');
  await page.waitForFunction(() => typeof window.uploadChecklistMedia === 'function');

  await page.evaluate(async () => {
    currentUser = { id: '00000000-0000-0000-0000-000000000001', email: 'x@slon.uz' };
    currentProfile = { role: 'employee', name: 'Тест', employee_id: 1 };

    const mkFile = async (name) => {
      const c = document.createElement('canvas');
      c.width = 900; c.height = 600;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#8a6a2f'; ctx.fillRect(0, 0, 900, 600);
      const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9));
      return new File([blob], name, { type: 'image/jpeg' });
    };

    document.getElementById('cl-media-template-id').value = '7';
    clMediaFiles = [await mkFile('a.jpg'), await mkFile('b.jpg'), await mkFile('c.jpg')];

    await uploadChecklistMedia();
  });

  expect(uploaded.length, 'ушли все три файла').toBe(3);
  // Пик одновременных отправок — точная проверка, в отличие от секундомера:
  // 1 означал бы прежнюю очередь, 3 — что все три ждут сеть одновременно
  expect(peak, 'файлы отправляются одновременно, а не по одному').toBe(3);
  // Фото принадлежат чек-листу целиком, а не отдельному пункту
  expect(savedLog.media.length, 'все три записаны к чек-листу').toBe(3);
  expect(savedLog.items_media, 'к пунктам ничего не пишется').toBeUndefined();
});

// Фото перенесены из-под каждого пункта в один блок в конце: снимают не пункт,
// а зал, и один кадр закрывает несколько строк. Старые фото по пунктам при
// этом обязаны остаться открываемыми — по ним разбирают спорные смены.
test('фото у чек-листа общие, но старые по пунктам открываются', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.checklistMediaBlock === 'function');

  const r = await page.evaluate(() => {
    const out = {};
    // Пустой чек-лист: блок есть, зовёт добавить
    currentChecklistLog = { id: 1, items_done: [], items_by: {}, items_media: {}, media: [] };
    out.emptyBlock = checklistMediaBlock(7);

    // Есть общие фото — рисуются миниатюрами
    currentChecklistLog = { id: 1, media: [
      { url: 'https://x/1.jpg', type: 'image' },
      { url: 'https://x/2.jpg', type: 'image' },
    ] };
    out.filledBlock = checklistMediaBlock(7);

    // Старый формат: одиночный объект вместо массива тоже должен читаться
    out.legacySingle = clMediaList({ url: 'https://x/old.jpg', type: 'image' }).length;
    out.legacyEmpty = clMediaList(undefined).length;
    return out;
  });

  expect(r.emptyBlock, 'у пустого блока есть кнопка добавления').toContain('openChecklistMediaModal(7)');
  expect(r.emptyBlock, 'миниатюр нет').not.toContain('<img');
  expect(r.filledBlock, 'оба фото показаны миниатюрами').toContain('https://x/2.jpg');
  expect(r.filledBlock, 'миниатюра открывает просмотр').toContain('viewChecklistMedia(0)');
  expect(r.legacySingle, 'одиночный старый объект читается как список').toBe(1);
  expect(r.legacyEmpty, 'пусто остаётся пустым').toBe(0);

  // Кнопок «прикрепить» под пунктами больше нет ни в одном языке
  const html = await page.content();
  expect(html, 'поле пункта удалено из разметки').not.toContain('cl-media-item-id');
});

// Старые заявки чистятся тем же механизмом, что и остальные разделы, а не
// отдельной кнопкой. Раздел должен быть в списке и уметь показывать результат
// человеческой подписью, иначе в отчёте появится сырое «shift_requests: 12».
test('заявки попали в очистку старых данных', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.renderCleanupSections === 'function');

  const r = await page.evaluate(() => {
    currentProfile = { role: 'admin', name: 'Админ', employee_id: 1 };
    renderCleanupSections();
    const boxes = Array.from(document.querySelectorAll('.cleanup-sec')).map(c => c.value);
    const labelFor = (key) => {
      const box = Array.from(document.querySelectorAll('.cleanup-sec')).find(c => c.value === key);
      return box ? box.closest('label').textContent.trim() : null;
    };
    return {
      sections: boxes,
      requestsLabel: labelFor('requests'),
      rowLabel: t(CLEANUP_ROW_LABELS['shift_requests'] || ''),
      allChecked: Array.from(document.querySelectorAll('.cleanup-sec')).every(c => c.checked),
    };
  });

  expect(r.sections, 'раздел заявок есть в списке').toContain('requests');
  expect(r.requestsLabel, 'подписан по-человечески').toContain('аявк');
  expect(r.rowLabel, 'строка результата тоже подписана').toBe('Заявки');
  expect(r.rowLabel, 'а не сырое имя таблицы').not.toContain('shift_requests');
  expect(r.allChecked, 'разделы отмечены по умолчанию, как и раньше').toBe(true);
});

// Отчёт кальянной станции распознаётся с фото: модель заполняет количество,
// сумму и разбивку. Заполняет — но не сохраняет: последнее слово за человеком,
// и то, что он уже набрал руками, затирать нельзя.
test('отчёт по кальянам подставляется с фото, но не затирает набранное', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/functions/v1/read-hookah', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ ok: true, data: {
      count: 45, amount: 7123372,
      items: [{ name: 'Кальян C', qty: 13, sum: 2311672 }, { name: 'Кальян C Expert', qty: 19, sum: 2610995 }],
    } }),
  }));

  await page.goto('/');
  await page.waitForFunction(() => typeof window.readHookahPhoto === 'function');

  const r = await page.evaluate(async () => {
    currentUser = { id: '00000000-0000-0000-0000-000000000001', email: 'x@slon.uz' };
    currentProfile = { role: 'employee', name: 'Тест', employee_id: 1 };
    currentEmployee = { id: 1, role: 'Кальянный мастер', department: 'Кальянные мастера' };
    const fields = () => ({
      count: document.getElementById('hookah-count').value,
      amount: document.getElementById('hookah-amount').value,
      note: document.getElementById('hookah-note').value,
      status: document.getElementById('hookah-photo-status').textContent,
    });

    // Пустая форма — подставляется всё
    ['hookah-count','hookah-amount','hookah-note'].forEach(id => { document.getElementById(id).value = ''; });
    await readHookahPhoto('https://x/report.jpg');
    const empty = fields();

    // Человек уже вписал своё количество — его не трогаем, сумму дополняем
    document.getElementById('hookah-count').value = '30';
    document.getElementById('hookah-amount').value = '';
    document.getElementById('hookah-note').value = '';
    await readHookahPhoto('https://x/report.jpg');
    const typed = fields();
    return { empty, typed };
  });

  expect(r.empty.count, 'количество с фото').toBe('45');
  expect(r.empty.amount, 'сумма с фото').toBe('7123372');
  expect(r.empty.note, 'разбивка попала в комментарий').toContain('Кальян C Expert');
  expect(r.empty.status, 'человеку сказано проверить').toContain('45');

  expect(r.typed.count, 'набранное руками количество сохранено').toBe('30');
  expect(r.typed.amount, 'пустая сумма всё равно подставлена').toBe('7123372');
});

// У человека, работающего в двух филиалах, на день теперь ДВЕ строки графика:
// смена там, где он работает, и выходной во втором — чтобы на обеих вкладках
// было видно, где он сегодня. Главный экран и отметка прихода берут первую
// строку из базы, и без разбора она могла оказаться выходным: человек выходит
// на смену, а приложение говорит «сегодня выходной».
test('из двух строк дня выбирается рабочая смена, а не выходной', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => typeof window.pickDayShift === 'function');

  const r = await page.evaluate(() => {
    currentFilial = 'chekhov';
    const off = (f) => ({ date: '2026-08-17', filial: f, is_day_off: true, shift_start: null });
    const work = (f, st) => ({ date: '2026-08-17', filial: f, is_day_off: false, shift_start: st });

    const out = {};
    // Выходной идёт первым — всё равно должна выбраться смена соседнего филиала
    out.offFirst = pickDayShift([off('chekhov'), work('istikbol', '14:45')]);
    out.workFirst = pickDayShift([work('istikbol', '14:45'), off('chekhov')]);
    // Обе строки выходные — тогда выходной, но из текущего филиала
    out.bothOff = pickDayShift([off('istikbol'), off('chekhov')]);
    out.empty = pickDayShift([]);

    // Список за неделю: по одной строке на дату, рабочая в приоритете
    const week = [
      off('chekhov'), work('istikbol', '11:30'),
      { date: '2026-08-18', filial: 'chekhov', is_day_off: false, shift_start: '12:45' },
      { date: '2026-08-18', filial: 'istikbol', is_day_off: true, shift_start: null },
    ];
    out.week = dedupeShiftsByDate(week).map(s => s.date + ' ' + (s.is_day_off ? 'вых' : s.filial + ' ' + s.shift_start));
    return out;
  });

  expect(r.offFirst?.shift_start, 'смена найдена, хотя выходной шёл первым').toBe('14:45');
  expect(r.offFirst?.filial, 'и она из того филиала, где человек работает').toBe('istikbol');
  expect(r.workFirst?.shift_start, 'порядок строк ничего не меняет').toBe('14:45');
  expect(r.bothOff?.is_day_off, 'два выходных так и остаются выходным').toBe(true);
  expect(r.bothOff?.filial, 'берётся строка текущего филиала').toBe('chekhov');
  expect(r.empty, 'пусто остаётся пустым').toBeNull();
  expect(r.week, 'на каждый день по одной строке, рабочая').toEqual([
    '2026-08-17 istikbol 11:30',
    '2026-08-18 chekhov 12:45',
  ]);
});

// В форме добавления обе галочки филиалов стояли прямо в разметке, и каждый
// заведённый человек попадал сразу в оба заведения: в графике Истикбола висел
// весь штат Чехова и наоборот. Новый сотрудник принадлежит тому филиалу, в
// котором его заводят.
test('новый сотрудник заводится в текущий филиал, а не в оба', async ({ page }) => {
  const posted = [];
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/rest/v1/employees**', (route) => {
    const req = route.request();
    if (req.method() === 'POST') posted.push(req.postDataJSON());
    return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ id: 500, name: 'Тест' }) });
  });

  await page.goto('/');
  await page.waitForFunction(() => typeof window.openAddEmployee === 'function');

  const r = await page.evaluate(async () => {
    currentUser = { id: '00000000-0000-0000-0000-000000000001', email: 'x@slon.uz' };
    currentProfile = { role: 'admin', name: 'Админ', employee_id: 1 };
    currentEmployee = { id: 1, role: 'Управляющий', department: '', filials: ['istikbol','chekhov'] };

    const ticked = () => Array.from(document.querySelectorAll('.emp-filial-checkbox:checked')).map(c => c.value);
    currentFilial = 'istikbol'; openAddEmployee();
    const inIstikbol = ticked();
    currentFilial = 'chekhov';  openAddEmployee();
    const inChekhov = ticked();

    // Снимаем обе — сохранять такое нельзя, иначе снова разъедется по филиалам
    document.querySelectorAll('.emp-filial-checkbox').forEach(c => { c.checked = false; });
    document.getElementById('emp-name').value = 'Тестовый Сотрудник';
    document.getElementById('emp-email').value = 'testov';
    document.getElementById('emp-password').value = 'secret123';
    await addEmployee();
    return { inIstikbol, inChekhov, toast: document.getElementById('toast').textContent };
  });

  expect(r.inIstikbol, 'в Истикболе отмечен только Истикбол').toEqual(['istikbol']);
  expect(r.inChekhov, 'в Чехове — только Чехов').toEqual(['chekhov']);
  expect(posted.length, 'без филиала сотрудник не создан').toBe(0);
  expect(r.toast, 'и сказано, почему').toContain('филиал');
});

// Смены у филиалов разные: в Истикболе у официантов нет смены с 18:00, а
// позднее открытие там не в субботу, как в Чехове, а в воскресенье. Пока список
// был общим, кнопки в Истикболе предлагали чеховские времена — а по ним потом
// считаются сроки чек-листов.
test('смены подставляются по филиалу, а не общие', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.shiftPresets === 'function');

  const r = await page.evaluate(() => {
    const snapshot = (filial, dept) => {
      currentFilial = filial;
      return shiftPresets(dept).map(p => ({ t: p.start + '-' + p.end, label: p.label || null }));
    };
    return {
      chekhovWaiters:  snapshot('chekhov', 'Официанты'),
      istikbolWaiters: snapshot('istikbol', 'Официанты'),
      istikbolCooks:   snapshot('istikbol', 'Повара'),
      chekhovCooks:    snapshot('chekhov', 'Повара'),
      emptyDepts: ['chekhov', 'istikbol'].flatMap(f =>
        ['Официанты', 'Бармены', 'Повара', 'Кальянные мастера']
          .filter(d => snapshot(f, d).length === 0)
          .map(d => f + '/' + d)),
    };
  });

  const times = (arr) => arr.map(x => x.t);
  expect(times(r.istikbolWaiters), 'смены официантов Истикбола')
    .toEqual(['11:00-23:00', '13:00-01:00', '15:00-03:00', '13:00-03:00']);
  expect(times(r.istikbolWaiters), 'смены 18:00 в Истикболе нет').not.toContain('18:00-03:00');
  expect(times(r.chekhovWaiters), 'в Чехове смена 18:00 осталась').toContain('18:00-03:00');

  // День позднего открытия у филиалов разный, и это отдельная смена до закрытия
  const istikbolLate = r.istikbolWaiters.find(x => x.label);
  expect(istikbolLate?.label, 'в Истикболе помечено воскресенье').toBe('sch.presetSunday');
  expect(istikbolLate?.t, 'воскресная смена — с 13:00 до 03:00').toBe('13:00-03:00');
  expect(r.chekhovWaiters.find(x => x.label)?.label, 'в Чехове осталась суббота').toBe('sch.presetSaturday');

  // Цех со своим списком не должен получить чужие часы: по ним считаются сроки
  // чек-листов, и подставленные соседские смены молча сдвинули бы штрафы.
  expect(times(r.istikbolCooks), 'у поваров Истикбола своя вечерняя смена').toContain('15:00-02:00');
  expect(times(r.chekhovCooks), 'а у поваров Чехова — своя').toContain('14:30-02:30');
  expect(times(r.istikbolCooks), 'чеховская повару Истикбола не подставилась').not.toContain('14:30-02:30');
  expect(r.istikbolCooks.find(x => x.label)?.label, 'поздний день поваров Истикбола — воскресенье').toBe('sch.presetSunday');

  // Интерфейс «Заполнить неделю» переключается на выпадающие списки только если
  // у цеха есть смены. Пока Истикбол знал только официантов, бар и кухня там
  // заполнялись руками, а в Чехове — списком: один и тот же экран выглядел
  // по-разному в зависимости от филиала.
  expect(r.emptyDepts, 'ни один цех не остался без смен').toEqual([]);
});

// Экран закреплён: сотрудники случайно разводили пальцы и оставались на
// съехавшем изображении, не понимая, как вернуть. Приложение должно вести себя
// как приложение. Прокрутка при этом обязана остаться — и вертикальная, и
// горизонтальная: на ней держатся таблицы дашборда и ленты вкладок.
test('масштаб закреплён, но прокрутка работает', async ({ page }) => {
  await page.goto('/');

  const meta = await page.getAttribute('meta[name="viewport"]', 'content');
  expect(meta, 'щипок закрыт').toContain('user-scalable=no');
  expect(meta, 'масштаб не растягивается').toContain('maximum-scale=1.0');

  const touch = await page.evaluate(() => ({
    html: getComputedStyle(document.documentElement).touchAction,
    body: getComputedStyle(document.body).touchAction,
    overscroll: getComputedStyle(document.documentElement).overscrollBehaviorY,
  }));
  // pan-x pan-y = прокрутка есть, зума нет. Голый pan-y убил бы горизонтальные ленты
  expect(touch.html, 'на странице оставлена прокрутка обеих осей').toBe('pan-x pan-y');
  expect(touch.body, 'и на теле тоже').toBe('pan-x pan-y');
  expect(touch.overscroll, 'оттягивание за край выключено').toBe('none');
});

// Окно подтверждения вызывается ИЗ другого окна и обязано лежать поверх него.
// У всех окон один z-index, а порядок наложения решал порядок в документе —
// и подтверждение, объявленное выше по файлу, открывалось ЗА окном заявок:
// человек жал «Одобрить», окно не закрывалось, а сзади всплывало ещё одно.
test('подтверждение открывается поверх окна, из которого вызвано', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.confirmDialog === 'function');

  const r = await page.evaluate(() => {
    // Окна, из которых реально зовут подтверждение
    const hosts = ['modal-requests', 'modal-positions', 'modal-checklist-media'];
    const out = {};
    for (const host of hosts) {
      openModal(host);
      confirmDialog('Проверка', { title: 'Тест', okText: 'Да', danger: false });

      const confirmEl = document.getElementById('modal-confirm');
      const box = confirmEl.querySelector('.modal').getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + 10);
      out[host] = {
        onTop: !!(hit && confirmEl.contains(hit)),
        confirmZ: Number(getComputedStyle(confirmEl).zIndex),
        hostZ: Number(getComputedStyle(document.getElementById(host)).zIndex),
      };
      closeModal('modal-confirm');
      closeModal(host);
    }
    return out;
  });

  for (const host of Object.keys(r)) {
    expect(r[host].onTop, `подтверждение поверх ${host}`).toBe(true);
    expect(r[host].confirmZ, `у подтверждения z-index выше, чем у ${host}`).toBeGreaterThan(r[host].hostZ);
  }
});

// В чате та же болезнь, что была в чек-листах, но лечится иначе: сюда
// прикладывают и по десятку файлов, и десяток параллельных отправок с телефона
// рвётся чаще, чем ускоряет. Поэтому по три за раз — и строго с сохранением
// порядка, потому что первое вложение дублируется в media_url для старых версий.
test('чат отправляет вложения по три и не путает порядок', async ({ page }) => {
  let inFlight = 0, peak = 0;
  const order = [];
  let posted = null;

  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/rest/v1/team_chat**', (route) => {
    if (route.request().method() === 'POST') posted = route.request().postDataJSON();
    return route.fulfill({ status: 201, contentType: 'application/json', body: '[]' });
  });
  await page.route('**/storage/v1/object/**', async (route) => {
    if (route.request().method() !== 'POST') return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    const name = decodeURIComponent(route.request().url().split('/').pop());
    order.push(name);
    inFlight++; peak = Math.max(peak, inFlight);
    // Первый файл отвечает дольше остальных: если порядок собирается по
    // времени ответа, а не по индексу, он уедет с первого места
    await new Promise((r) => setTimeout(r, name.endsWith('-0.jpg') ? 400 : 100));
    inFlight--;
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"Key":"ok"}' });
  });

  await page.goto('/');
  await page.waitForFunction(() => typeof window.sendTeamChat === 'function');

  await page.evaluate(async () => {
    currentUser = { id: '00000000-0000-0000-0000-000000000001', email: 'x@slon.uz' };
    currentProfile = { role: 'employee', name: 'Тест', employee_id: 1 };
    currentEmployee = { id: 1, role: 'Официант', department: 'Официанты' };

    const mkFile = async (name, shade) => {
      const c = document.createElement('canvas');
      c.width = 800; c.height = 600;
      const ctx = c.getContext('2d');
      ctx.fillStyle = shade; ctx.fillRect(0, 0, 800, 600);
      const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9));
      return new File([blob], name, { type: 'image/jpeg' });
    };
    teamChatMediaFiles = [];
    for (const shade of ['#111', '#333', '#555', '#777', '#999']) {
      teamChatMediaFiles.push(await mkFile('f.jpg', shade));
    }
    document.getElementById('teamchat-input').value = 'пять фото';
    await sendTeamChat();
  });

  expect(order.length, 'ушли все пять файлов').toBe(5);
  expect(peak, 'одновременно не больше трёх').toBe(3);
  expect(peak, 'но и не по одному').toBeGreaterThan(1);
  expect(posted.media.length, 'все пять попали в сообщение').toBe(5);
  // Первый файл отвечал дольше всех — и всё равно обязан остаться первым
  expect(posted.media[0].url, 'порядок вложений сохранён').toContain('-0.jpg');
  expect(posted.media_url, 'дубль для старых версий — тоже первый файл').toBe(posted.media[0].url);
});

// Вход в список заявок должен быть всегда, а не только когда что-то висит:
// первым делом после релиза управляющий идёт смотреть, где же подтверждать, и
// при пустом списке не находил ничего.
test('в список заявок можно войти, даже когда решать нечего', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.loadRequestsCard === 'function');

  const res = await page.evaluate(async () => {
    const render = async (role, empId) => {
      currentUser = { id: '00000000-0000-0000-0000-000000000001', email: 'x@slon.uz' };
      currentProfile = { role, employee_id: empId, name: 'Тест' };
      currentEmployee = empId ? { id: empId, role: 'Официант', department: 'Официанты' } : null;
      document.getElementById('home-requests-card').innerHTML = '';
      await loadRequestsCard();
      return document.getElementById('home-requests-card').innerHTML;
    };
    return {
      adminNoEmp: await render('admin', null),   // управляющий без карточки сотрудника
      waiter:     await render('employee', 7),   // рядовой официант
    };
  });

  expect(res.adminNoEmp, 'управляющий видит вход в список').toContain('openRequestsInbox()');
  expect(res.adminNoEmp, 'подавать заявку ему не от чьего имени').not.toContain('openSwapRequest()');
  expect(res.waiter, 'официант видит обе кнопки').toContain('openSwapRequest()');
  expect(res.waiter, 'и вход в список своих заявок').toContain('openRequestsInbox()');
});

// Заявка на замену уходит в базу целиком: без вида замены, напарника и второго
// дня одобрять её нечем — база такую и не примет (constraint shift_requests_shape).
test('заявка на замену собирается и уходит целиком', async ({ page }) => {
  const posted = [];
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/rest/v1/employees**', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify([{ id: 1, name: 'Я Сам' }, { id: 2, name: 'Напарник' }]),
  }));
  await page.route('**/rest/v1/schedules**', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify([
      { id: 10, date: '2026-08-20', shift_start: '11:00', shift_end: '23:00', filial: 'chekhov', is_day_off: false },
      { id: 11, date: '2026-08-22', shift_start: '15:00', shift_end: '23:00', filial: 'chekhov', is_day_off: false },
    ]),
  }));
  await page.route('**/rest/v1/shift_requests**', (route) => {
    const req = route.request();
    if (req.method() === 'POST') posted.push(req.postDataJSON());
    return route.fulfill({ status: 201, contentType: 'application/json', body: '[]' });
  });

  await page.goto('/');
  await page.waitForFunction(() => typeof window.openSwapRequest === 'function');

  const shown = await page.evaluate(async () => {
    currentUser = { id: '00000000-0000-0000-0000-000000000001', email: 'x@slon.uz' };
    currentProfile = { role: 'employee', name: 'Я Сам', employee_id: 1 };
    currentEmployee = { id: 1, name: 'Я Сам', role: 'Официант', department: 'Официанты' };

    await openSwapRequest();
    // По умолчанию предлагается обмен днями — второй день обязателен
    const exchangeVisible = document.getElementById('swap-partner-date-group').style.display !== 'none';
    await submitSwapRequest();

    // Подмена вторым днём не интересуется
    await openSwapRequest();
    await setSwapKind('cover');
    const coverHidden = document.getElementById('swap-partner-date-group').style.display === 'none';
    await submitSwapRequest();
    return { exchangeVisible, coverHidden };
  });

  expect(shown.exchangeVisible, 'у обмена спрашивают второй день').toBe(true);
  expect(shown.coverHidden, 'у подмены второго дня нет').toBe(true);
  expect(posted.length, 'обе заявки ушли').toBe(2);

  expect(posted[0], 'обмен днями').toMatchObject({
    kind: 'swap', swap_kind: 'exchange', employee_id: 1, partner_id: 2,
    date: '2026-08-20', partner_date: '2026-08-20', department: 'Официанты',
  });
  expect(posted[1], 'подмена').toMatchObject({
    kind: 'swap', swap_kind: 'cover', employee_id: 1, partner_id: 2, date: '2026-08-20',
  });
  expect(posted[1].partner_date, 'у подмены второго дня быть не должно').toBeFalsy();
});


// Ген-уборка: работы раздаются по цехам, а группировка на экране показывает
// каждому его кусок. Нераспределённые пункты («некому») должны быть сверху —
// это то, что требует решения менеджера, а не просто ещё одна строка.
test('ген-уборка: свои работы сверху, «некому» первым, чужие только для чтения', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.renderCleaningActive === 'function');

  const r = await page.evaluate(() => {
    currentUser = { id: '00000000-0000-0000-0000-000000000001', email: 'x@slon.uz' };
    currentProfile = { role: 'employee', name: 'Бармен', employee_id: 5 };
    currentEmployee = { id: 5, role: 'Бармен', department: 'Бармены' };
    currentFilial = 'chekhov';
    cleaningRow = { id: 1, started_by_name: 'Менеджер' };
    cleaningItems = [
      { id: 1, task_text: 'Вытяжка на кухне', employee_id: null, employee_name: null, done: false, media: [] },
      { id: 2, task_text: 'Барная стойка', employee_id: 5, employee_name: 'Бармен', done: true, done_by_name: 'Бармен', media: [] },
      { id: 3, task_text: 'Шейкеры', employee_id: 5, employee_name: 'Бармен', done: false, media: [] },
      { id: 4, task_text: 'Плинтусы в зале', employee_id: 9, employee_name: 'Официант', done: false, media: [] },
    ];
    renderCleaningActive();
    const html = document.getElementById('cleaning-content').innerHTML;
    const order = Array.from(document.querySelectorAll('#cleaning-content .section-label')).map(x => x.textContent.trim());
    // строка чужого пункта не должна быть кликабельной для рядового сотрудника
    const rows = Array.from(document.querySelectorAll('#cleaning-content .task-row'));
    const foreign = rows.find(x => x.textContent.includes('Плинтусы'));
    const mineRow = rows.find(x => x.textContent.includes('Шейкеры'));
    return {
      order,
      html,
      foreignClickable: !!foreign?.getAttribute('onclick'),
      mineClickable: !!mineRow?.getAttribute('onclick'),
    };
  });

  expect(r.order[0], '«некому» — первым, это требует решения').toContain('екому');
  expect(r.order[1], 'следом свои работы').toContain('Мои работы');
  expect(r.html, 'прогресс посчитан: одна из четырёх').toContain('25%');
  expect(r.mineClickable, 'свой пункт отмечается').toBe(true);
  expect(r.foreignClickable, 'чужой пункт рядовому не отметить').toBe(false);
});

// День уборки свой у каждого филиала: Чехов — суббота, Истикбол — воскресенье.
// Кнопку показываем всегда (уборку могут перенести), но в свой день подсвечиваем.
test('ген-уборка знает свой день у каждого филиала', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.cleaningIsTodayDay === 'function');

  const r = await page.evaluate(() => {
    const real = window.businessToday;
    const check = (dateStr, filial) => {
      window.businessToday = () => dateStr;
      currentFilial = filial;
      const res = cleaningIsTodayDay();
      window.businessToday = real;
      return res;
    };
    return {
      chekhovSat: check('2026-08-22', 'chekhov'),   // суббота
      chekhovSun: check('2026-08-23', 'chekhov'),
      istikbolSun: check('2026-08-23', 'istikbol'), // воскресенье
      istikbolSat: check('2026-08-22', 'istikbol'),
    };
  });

  expect(r.chekhovSat, 'Чехов убирается в субботу').toBe(true);
  expect(r.chekhovSun, 'но не в воскресенье').toBe(false);
  expect(r.istikbolSun, 'Истикбол — в воскресенье').toBe(true);
  expect(r.istikbolSat, 'но не в субботу').toBe(false);
});

// День аттестации у филиалов тоже разный, и это стоило Истикболу целой недели:
// день был зашит субботой для всех, поэтому в их воскресенье тест не открывался,
// а карточка на Главной не появлялась. Проверяем и день, и момент, с которого
// непройденная аттестация превращается в ноль в процентах.
test('аттестация знает свой день у каждого филиала', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.isQuizDay === 'function');

  const r = await page.evaluate(() => {
    const real = window.businessToday;
    const missedOn = (dateStr, filial) => {
      window.businessToday = () => dateStr;
      currentFilial = filial;
      const res = attestationForWeek(null, '2026-08-24', null);
      window.businessToday = real;
      return res;
    };
    return {
      map: { chekhov: quizWeekdayOf('chekhov'), istikbol: quizWeekdayOf('istikbol'), unknown: quizWeekdayOf('xxx') },
      chekhovSat:  isQuizDay('2026-08-29', quizWeekdayOf('chekhov')),   // суббота
      chekhovSun:  isQuizDay('2026-08-30', quizWeekdayOf('chekhov')),
      istikbolSun: isQuizDay('2026-08-30', quizWeekdayOf('istikbol')),  // воскресенье
      istikbolSat: isQuizDay('2026-08-29', quizWeekdayOf('istikbol')),
      // в воскресенье суббота Чехова уже позади, а день Истикбола только идёт
      chekhovMissed:  missedOn('2026-08-30', 'chekhov'),
      istikbolMissed: missedOn('2026-08-30', 'istikbol'),
      istikbolAfter:  missedOn('2026-08-31', 'istikbol'),
      // день филиала подставляется в тексты во всех формах, ничего не остаётся {в скобках}
      phrases: [
        t('quiz.cardToday', { day: quizDayWord('name', 7) }),
        t('quiz.errNotQuizDay', { days: quizDayWord('every', 7), day: quizDayWord('when', 7) }),
        t('bonus.attDay', { day: quizDayWord('when', 7) }),
        t('bonus.attAssignConfirm', { name: 'Х', day: quizDayWord('until', 7) }),
        t('quiz.practiceCardHint', { total: 10, pass: 8, day: quizDayWord('before', 7) }),
      ],
    };
  });

  expect(r.map, 'неизвестный филиал — по-старому, суббота').toEqual({ chekhov: 6, istikbol: 7, unknown: 6 });
  expect(r.chekhovSat, 'Чехов сдаёт в субботу').toBe(true);
  expect(r.chekhovSun, 'но не в воскресенье').toBe(false);
  expect(r.istikbolSun, 'Истикбол — в воскресенье').toBe(true);
  expect(r.istikbolSat, 'но не в субботу').toBe(false);
  expect(r.chekhovMissed, 'у Чехова в воскресенье суббота уже прошла — ноль').toBe(0);
  expect(r.istikbolMissed, 'у Истикбола воскресенье идёт — ещё не спрашиваем').toBe(null);
  expect(r.istikbolAfter, 'в понедельник спрашиваем и с них').toBe(0);
  r.phrases.forEach((p) => expect(p, p).not.toContain('{'));
});

// Видео прихода из системной камеры весит 4-8 МБ против 0,45 МБ у съёмки
// внутри приложения — три таких телефона за месяц выбрали всё бесплатное
// хранилище. Проверяем, что маленькое видео пережимать не пытаемся (иначе
// тратим секунды на каждой отметке), а причина отказа камеры превращается
// в понятную человеку подсказку, а не в общее «камера не открылась».
test('видео прихода: мелкое не пережимаем, причину отказа камеры называем', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.shrinkCheckinVideo === 'function');

  const r = await page.evaluate(async () => {
    const small = new File([new Uint8Array(200 * 1024)], 'checkin.mp4', { type: 'video/mp4' });
    const same = (await shrinkCheckinVideo(small)) === small;
    const hint = (err) => { checkinCameraError = err; return checkinCameraHint(); };
    return {
      same,
      denied: hint('NotAllowedError'),
      old: hint('unsupported'),
      other: hint('NotFoundError'),
      limit: CHECKIN_MAX_MB,
    };
  });

  expect(r.same, 'файл меньше порога уходит как есть, без перекодирования').toBe(true);
  expect(r.limit).toBe(1.5);
  expect(r.denied).toContain('Разрешения');
  expect(r.old).toContain('старая версия');
  expect(r.other).not.toBe(r.denied);
});

// А тяжёлое — пережимаем по-настоящему. Снимаем шум на 8 Мбит/с, чтобы получить
// файл крупнее порога, и смотрим, что на выходе он стал заметно легче.
test('тяжёлое видео прихода пережимается на телефоне', async ({ page }) => {
  test.setTimeout(60000);
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.shrinkCheckinVideo === 'function');

  const r = await page.evaluate(async () => {
    const c = document.createElement('canvas'); c.width = 640; c.height = 480;
    const ctx = c.getContext('2d');
    const img = ctx.createImageData(640, 480);
    const paint = () => {
      for (let i = 0; i < img.data.length; i += 4) {
        img.data[i] = Math.random()*255; img.data[i+1] = Math.random()*255;
        img.data[i+2] = Math.random()*255; img.data[i+3] = 255;
      }
      ctx.putImageData(img, 0, 0);
    };
    const rec = new MediaRecorder(c.captureStream(30), { videoBitsPerSecond: 8000000 });
    const chunks = []; rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    const done = new Promise((ok) => { rec.onstop = ok; });
    rec.start();
    const t0 = Date.now();
    await new Promise((ok) => { const l = () => { paint(); Date.now()-t0 > 2000 ? ok() : requestAnimationFrame(l); }; l(); });
    rec.stop(); await done;
    // Сколько весит запись шума, зависит от загрузки машины, а порог должен
    // быть перейдён наверняка — добиваем нулями до двух мегабайт. Хвост после
    // видеопотока декодер игнорирует, ролик остаётся проигрываемым.
    const body = new Blob(chunks, { type: chunks[0].type });
    const pad = Math.max(0, 2 * 1048576 - body.size);
    const big = new File([body, new Uint8Array(pad)], 'checkin.mp4', { type: chunks[0].type });
    const out = await shrinkCheckinVideo(big);
    return { inMB: big.size/1048576, outMB: out.size/1048576, changed: out !== big };
  });

  expect(r.inMB, 'исходник должен быть крупнее порога').toBeGreaterThan(1.5);
  expect(r.changed, 'файл больше порога должен пережиматься').toBe(true);
  expect(r.outMB, `${r.inMB.toFixed(2)} МБ → ${r.outMB.toFixed(2)} МБ`).toBeLessThan(r.inMB / 2);
});

// Старший цеха ведёт график своего цеха и карточки своих людей, а поставить им
// задачу не мог — кнопки «+» у него просто не было, шёл просить менеджера.
// Проверяем, что право появилось ровно у старших и ровно на свой цех: то же
// правило стоит в базе (can_assign_task_to), и списки обязаны совпадать.
test('старший цеха ставит задачи своим, линейный сотрудник — никому', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.canCreateTasks === 'function');

  const r = await page.evaluate(() => {
    const as = (sysRole, dept, jobRole) => {
      currentProfile = { role: sysRole, employee_id: 1, name: 'Тест' };
      currentEmployee = { department: dept, role: jobRole };
      applyRolePermissions();
      return {
        can: canCreateTasks(),
        lead: myLeadDept(),
        // Именно вычисленный стиль: inline display из applyRolePermissions
        // ничего не значит, если правило body.boss-readonly .fab перебивает
        // его через !important — так кнопка у владельца и пропала.
        fab: getComputedStyle(document.getElementById('fab-tasks')).display,
      };
    };
    return {
      seniorBarman: as('employee', 'Бармены', 'Старший бармен'),
      sousChef:     as('employee', 'Повара', 'Су-шеф'),
      barman:       as('employee', 'Бармены', 'Бармен'),
      waiter:       as('employee', 'Официанты', 'Официант'),
      manager:      as('manager', 'Менеджеры', 'Менеджер'),
      boss:         as('boss', '', 'BOSS'),
    };
  });

  expect(r.seniorBarman.can, 'старший бармен ставит задачи').toBe(true);
  expect(r.seniorBarman.lead).toBe('Бармены');
  expect(r.seniorBarman.fab, 'и видит кнопку «+»').toBe('flex');
  expect(r.sousChef.can, 'су-шеф тоже').toBe(true);
  expect(r.barman.can, 'рядовой бармен — нет').toBe(false);
  expect(r.barman.fab).toBe('none');
  expect(r.waiter.can, 'официант — нет: официантами занимается руководство').toBe(false);
  expect(r.manager.can, 'менеджер — как раньше').toBe(true);
  // Владелец — наблюдатель во всём, кроме поручений: это его работа, а не
  // правка чужих записей. Отмечать выполнение и править данные он не может.
  expect(r.boss.can, 'владелец ставит задачи').toBe(true);
  expect(r.boss.fab, 'и видит кнопку «+»').toBe('flex');
  expect(r.boss.lead, 'но цехом не заведует').toBe(null);
});

// Кому именно старший цеха может поставить задачу: своим и менеджерам. Задача
// снизу вверх — обычное дело (кончился сироп, сломалась мойка), поэтому отдел
// «Менеджеры» открыт всем старшим. То же правило стоит в базе
// (can_assign_task_to), и список в форме обязан ему соответствовать: покажем
// лишнего — человек выберет, а вставка молча не пройдёт.
test('в форме задачи старший цеха видит свой цех и менеджеров, но не чужие', async ({ page }) => {
  const people = [
    { id: 1, name: 'Бармен Свой',   department: 'Бармены',           filials: ['chekhov'], status: 'Активен' },
    { id: 2, name: 'Шеф Бармен',    department: 'Бармены',           filials: ['chekhov'], status: 'Активен' },
    { id: 3, name: 'Менеджер',      department: 'Менеджеры',         filials: ['chekhov'], status: 'Активен' },
    { id: 4, name: 'Официант',      department: 'Официанты',         filials: ['chekhov'], status: 'Активен' },
    { id: 5, name: 'Повар',         department: 'Повара',            filials: ['chekhov'], status: 'Активен' },
    { id: 6, name: 'Кальянщик',     department: 'Кальянные мастера', filials: ['chekhov'], status: 'Активен' },
    { id: 7, name: 'Уволенный',     department: 'Бармены',           filials: ['chekhov'], status: 'Уволен' },
  ];
  // Playwright примеряет маршруты с последнего — общий вешаем первым
  await page.route('**/rest/v1/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/rest/v1/employees*', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(people) }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.loadTaskEmployees === 'function');

  const names = await page.evaluate(async () => {
    currentFilial = 'chekhov';
    currentProfile = { role: 'employee', employee_id: 99, name: 'Лион' };
    currentEmployee = { department: 'Бармены', role: 'Старший бармен' };
    await loadTaskEmployees();
    return Array.from(document.querySelectorAll('.task-emp-checkbox')).map((c) => c.dataset.name);
  });

  expect(names, 'свой цех').toContain('Бармен Свой');
  expect(names, 'и свой шеф — он тоже в цехе').toContain('Шеф Бармен');
  expect(names, 'менеджеру задачу поставить можно').toContain('Менеджер');
  expect(names, 'чужие цеха закрыты').not.toContain('Официант');
  expect(names).not.toContain('Повар');
  expect(names).not.toContain('Кальянщик');
  expect(names, 'уволенных не предлагаем').not.toContain('Уволенный');
});

// Медиа живёт две недели, а ссылки на него в записях остаются: по ним видно,
// что отчёт человек присылал. Значит, битые картинки будут встречаться всегда,
// и показывать вместо них «сломанный лист» нельзя — читается как поломка.
// Перехватчик один на весь документ, поэтому проверяем и плитку, и полный
// просмотр, и что чужие картинки (иконка приложения) он не трогает.
test('удалённое по сроку хранения медиа не показывается сломанным', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/storage/v1/object/**', (route) => route.fulfill({ status: 404, body: 'not found' }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.mediaGoneBox === 'function');

  const r = await page.evaluate(async () => {
    const gone = 'https://omeomdkurvtvirhfkffu.supabase.co/storage/v1/object/public/task-reports/checkin-1-1.mp4';
    const host = document.createElement('div');
    host.id = 'probe';
    host.innerHTML = `<img id="tile" src="${gone}" style="width:74px;height:74px">`
                   + `<img id="local" src="/icon-192.png" style="width:40px">`;
    document.body.appendChild(host);
    viewReport(gone, 'video');
    // Ждём саму подмену, а не фиксированные 700 мс: под нагрузкой картинка не
    // успевала сообщить об ошибке, и тест падал на ровном месте
    const both = () => document.querySelector('#probe .media-gone') && document.querySelector('#view-report-content .media-gone');
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !both()) await new Promise((ok) => setTimeout(ok, 50));
    const tile = document.querySelector('#probe .media-gone');
    const full = document.querySelector('#view-report-content .media-gone');
    return {
      tileReplaced: !!tile,
      tileText: tile ? tile.textContent : null,
      tileWidth: tile ? tile.style.width : null,
      fullReplaced: !!full,
      fullText: full ? full.textContent : null,
      localUntouched: !!document.getElementById('local'),
    };
  });

  expect(r.tileReplaced, 'плитка заменена заглушкой').toBe(true);
  expect(r.tileText, 'на плитке — только значок, текст в подсказке').toBe('🗄️');
  expect(r.tileWidth, 'размер исходной картинки сохранён, вёрстка не прыгает').toBe('74px');
  expect(r.fullReplaced, 'в полном просмотре тоже').toBe(true);
  expect(r.fullText, 'и там объяснение словами').toContain('срок хранения');
  expect(r.localUntouched, 'иконку приложения перехватчик не трогает').toBe(true);
});

// Самый обидный способ потерять видео прихода — не обрыв связи, а выгрузка
// приложения ровно между «файл долетел» и «ссылка записана»: файл в хранилище
// лежит, в отметке пусто, и вспомнить его нечем. Так 31.08 потерялось видео.
// Теперь адрес кладётся в память ДО отправки, а при следующем запуске
// приложение решает по факту: файл на месте — дописываем, нет — забываем,
// связи нет — ждём. Проверяем все три исхода.
test('видео, загруженное но не привязанное, дописывается при следующем запуске', async ({ page }) => {
  const URL_ = 'https://omeomdkurvtvirhfkffu.supabase.co/storage/v1/object/public/task-reports/checkin-7-1.mp4';

  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.flushPendingCheckinVideo === 'function');

  const run = async (headStatus) => {
    const patched = [];
    let gets = 0;
    await page.unrouteAll();
    await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
    await page.route('**/rest/v1/attendance*', (route) => {
      const m = route.request().method();
      if (m === 'PATCH') { patched.push(route.request().postData()); return route.fulfill({ status: 204, body: '' }); }
      gets += 1;
      // до записи ссылки в отметке пусто, после — она там есть
      const body = gets === 1 ? '{"checkin_video":null}' : JSON.stringify({ checkin_video: URL_ });
      return route.fulfill({ status: 200, contentType: 'application/json', body });
    });
    await page.route('**/storage/v1/object/**', (route) =>
      headStatus === 0 ? route.abort('failed') : route.fulfill({ status: headStatus, body: '' }));

    const left = await page.evaluate(async ([url]) => {
      localStorage.setItem('slon_pending_checkin_video', JSON.stringify({ recordId: 7, url, at: Date.now() }));
      await flushPendingCheckinVideo();
      return localStorage.getItem('slon_pending_checkin_video');
    }, [URL_]);
    return { patched: patched.length, remembered: !!left };
  };

  const ok = await run(200);
  expect(ok.patched, 'файл на месте — ссылку дописали').toBe(1);
  expect(ok.remembered, 'и из памяти убрали').toBe(false);

  const missing = await run(404);
  expect(missing.patched, 'файла нет — привязывать нечего, битой ссылки не будет').toBe(0);
  expect(missing.remembered, 'и помнить больше нечего').toBe(false);

  const offline = await run(0);
  expect(offline.patched, 'связи нет — ничего не пишем').toBe(0);
  expect(offline.remembered, 'но и не забываем: вернёмся при следующем запуске').toBe(true);
});

// Одной попытки отправки не хватало: отметка идёт с улицы по мобильной связи,
// соединение срывается, а повторить было некому — человек к этому моменту уже
// уходил с экрана. Попыток теперь три, и между ними мы спрашиваем хранилище,
// не долетел ли файл всё-таки: иначе повтор положил бы рядом второй ролик.
test('видео прихода уходит со второй попытки, а не теряется на первой', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.attachCheckinVideo === 'function');

  let uploads = 0, patched = 0, gets = 0, link = null;
  await page.unrouteAll();
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/rest/v1/attendance*', (route) => {
    if (route.request().method() === 'PATCH') {
      patched += 1; link = route.request().postData();
      return route.fulfill({ status: 204, body: '' });
    }
    gets += 1;
    const body = gets === 1 ? '{"checkin_video":null}' : '{"checkin_video":"есть"}';
    return route.fulfill({ status: 200, contentType: 'application/json', body });
  });
  await page.route('**/storage/v1/object/**', (route) => {
    if (route.request().method() === 'HEAD') return route.fulfill({ status: 404, body: '' });
    uploads += 1;
    if (uploads === 1) return route.abort('failed');           // связь оборвалась
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"Key":"task-reports/x.mp4"}' });
  });

  const ok = await page.evaluate(async () => {
    currentProfile = { employee_id: 7, name: 'Тест' };
    const file = new File([new Uint8Array(1024)], 'checkin.mp4', { type: 'video/mp4' });
    return await attachCheckinVideo(7, file);
  });

  expect(ok, 'со второй попытки ролик должен уйти').toBe(true);
  expect(uploads, 'две попытки, третья уже не нужна').toBe(2);
  expect(patched, 'ссылка записана один раз').toBe(1);
  expect(link, 'в отметку записан адрес ролика').toContain('checkin-7-');
});

// Главное: снятый ролик живёт только в памяти вкладки, и если отправка не
// удалась, раньше он пропадал навсегда — 22.09 так потерялось видео Дооса.
// Теперь до подтверждения от хранилища он лежит на телефоне и уходит сам.
test('не ушедшее видео остаётся на телефоне и досылается при следующем запуске', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.attachCheckinVideo === 'function');

  let storageUp = false, uploads = 0, linked = false;
  const journal = [], patched = [];
  await page.unrouteAll();
  await page.route('**/rest/v1/**', (route) => {
    if (route.request().url().includes('checkin_video_failures')) {
      journal.push({ method: route.request().method(), body: route.request().postData() || '' });
      return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });
  await page.route('**/rest/v1/attendance*', (route) => {
    if (route.request().method() === 'PATCH') {
      patched.push(route.request().postData()); linked = true;
      return route.fulfill({ status: 204, body: '' });
    }
    const body = linked ? '{"checkin_video":"есть"}' : '{"checkin_video":null}';
    return route.fulfill({ status: 200, contentType: 'application/json', body });
  });
  await page.route('**/storage/v1/object/**', (route) => {
    if (route.request().method() === 'HEAD') return route.fulfill({ status: 404, body: '' });
    uploads += 1;
    if (!storageUp) return route.abort('failed');
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"Key":"task-reports/x.mp4"}' });
  });

  // 1. Связи нет: все три попытки срываются
  const first = await page.evaluate(async () => {
    currentProfile = { employee_id: 7, name: 'Тест' };
    const file = new File([new Uint8Array(2048)], 'checkin.mp4', { type: 'video/mp4' });
    const ok = await attachCheckinVideo(7, file);
    const kept = await pendingVideoLoad();
    return { ok, keptBytes: kept && kept.blob ? kept.blob.size : 0, note: localStorage.getItem('slon_pending_checkin_video') };
  });

  expect(first.ok, 'отправка не удалась').toBe(false);
  expect(uploads, 'три попытки').toBe(3);
  expect(first.keptBytes, 'ролик остался на телефоне целиком').toBe(2048);
  expect(first.note, 'и пометка, к какой отметке он относится').toBeTruthy();
  expect(journal.length, 'отказ записан в журнал').toBe(1);
  expect(journal[0].body, 'с пометкой, что ролик сохранён').toContain('"kept":true');

  // 2. Связь вернулась — приложение досылает ролик само
  storageUp = true;
  const second = await page.evaluate(async () => {
    await flushPendingCheckinVideo();
    const kept = await pendingVideoLoad();
    return { kept: !!kept, note: localStorage.getItem('slon_pending_checkin_video') };
  });

  expect(patched.length, 'ролик дослан и привязан к отметке').toBe(1);
  expect(patched[0], 'в отметке адрес ролика').toContain('checkin-7-');
  expect(second.kept, 'с телефона его убрали').toBe(false);
  expect(second.note, 'и пометку тоже').toBe(null);
  // Отметку «долетел» ставит триггер в базе (2026-11-01): с телефона UPDATE
  // журнала молча не срабатывал — сотруднику его строки не видны.
  expect(journal.some((j) => j.method === 'PATCH'), 'телефон сам правит журнал — это работа триггера').toBe(false);
});

// Кнопка «Снять» появляется только на своих задачах. Удаление раньше жило в
// админ-панели, куда старший цеха не заходит: поставил по ошибке — зови
// менеджера. Чужие задачи он снимать не должен, иначе сотрёт поручение,
// которое менеджер дал его же людям, — то же правило стоит в tasks_delete.
test('снять можно только свою задачу', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.taskHTML === 'function');

  const r = await page.evaluate(() => {
    currentUser = { id: 'me-uuid' };
    currentProfile = { role: 'employee', employee_id: 1, name: 'Лион' };
    currentEmployee = { department: 'Бармены', role: 'Старший бармен' };
    taskUnreadMap = {};
    const row = (createdBy) => taskHTML({
      id: 10, title: 'Протереть барную стойку', status: 'pending',
      assigned_to_id: 'other-uuid', assigned_to_name: 'Бармен', created_by: createdBy,
      due_date: '2026-09-02', filial: 'chekhov',
    });
    return { mine: row('me-uuid'), foreign: row('manager-uuid') };
  });

  expect(r.mine, 'свою — можно снять').toContain('deleteMyTask(10');
  expect(r.foreign, 'чужую — нет').not.toContain('deleteMyTask');
});

// «Срочную» ставит только руководство и владелец: пометка ценна ровно до тех
// пор, пока её ставят редко. То же правило стоит в политике на вставку, а тест
// стережёт интерфейс — чтобы старшему цеха кнопку не показали.
test('срочный приоритет доступен руководству, старшему цеха — нет', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.renderTaskPriorityPicker === 'function');

  const r = await page.evaluate(() => {
    const as = (sysRole, dept, jobRole) => {
      currentProfile = { role: sysRole, employee_id: 1, name: 'Тест' };
      currentEmployee = { department: dept, role: jobRole };
      newTaskPriority = 0;
      renderTaskPriorityPicker();
      return Array.from(document.querySelectorAll('#task-priority button')).map((b) => b.textContent.trim());
    };
    const out = { lead: as('employee', 'Бармены', 'Старший бармен'), manager: as('manager', 'Менеджеры', 'Менеджер'), boss: as('boss', '', 'BOSS') };
    // выбранный уровень не теряется при перерисовке
    pickTaskPriority(2);
    out.picked = newTaskPriority;
    // а если срочную выбрать нельзя — тихо откатываемся на обычную
    currentProfile = { role: 'employee', employee_id: 1 };
    currentEmployee = { department: 'Бармены', role: 'Старший бармен' };
    renderTaskPriorityPicker();
    out.afterDowngrade = newTaskPriority;
    return out;
  });

  expect(r.lead, 'старшему цеха — две кнопки').toHaveLength(2);
  expect(r.lead.join(' ')).not.toContain('Срочная');
  expect(r.manager, 'менеджеру — три').toHaveLength(3);
  expect(r.manager.join(' ')).toContain('Срочная');
  expect(r.boss, 'владельцу — три').toHaveLength(3);
  expect(r.picked, 'выбор запоминается').toBe(2);
  expect(r.afterDowngrade, 'кому срочную нельзя — сбрасываем на обычную').toBe(0);
});

// Метка приоритета видна в строке задачи, у обычной её нет — иначе она
// зашумит список, где обычных задач большинство.
test('метка приоритета в строке задачи', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.taskHTML === 'function');

  const r = await page.evaluate(() => {
    currentUser = { id: 'me' }; currentProfile = { role: 'manager' }; taskUnreadMap = {};
    const row = (priority) => taskHTML({ id: 1, title: 'Задача', status: 'pending',
      assigned_to_id: 'x', assigned_to_name: 'Кто-то', created_by: 'me',
      due_date: '2026-09-03', filial: 'chekhov', priority });
    return { normal: row(0), high: row(1), urgent: row(2) };
  });

  expect(r.normal, 'у обычной метки нет').not.toContain('Обычная');
  expect(r.high).toContain('Важная');
  expect(r.urgent).toContain('Срочная');
});

// Решать по заявкам (опоздание, замена) может не всякий старший цеха: только
// шеф цеха по своим, менеджер по официантам, кальянщиков — исключительно
// управляющий. Лестница отличается от права на график намеренно, и списки в
// интерфейсе обязаны совпадать с базой (can_decide_request_of) — иначе кнопка
// есть, а решение не проходит.
test('заявки решает шеф цеха, а не любой старший', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.canApproveDept === 'function');

  const r = await page.evaluate(() => {
    const depts = ['Бармены', 'Повара', 'Официанты', 'Кальянные мастера'];
    const as = (sysRole, dept, jobRole) => {
      currentProfile = { role: sysRole, employee_id: 1 };
      currentEmployee = { department: dept, role: jobRole };
      const out = {};
      depts.forEach((d) => { out[d] = canApproveDept(d); });
      out.any = canApproveAny();
      return out;
    };
    return {
      chefBar:  as('employee', 'Бармены', 'Шеф бармен'),
      seniorBar:as('employee', 'Бармены', 'Старший бармен'),
      chefCook: as('employee', 'Повара', 'Шеф повар'),
      sousChef: as('employee', 'Повара', 'Су-шеф'),
      hookah:   as('employee', 'Кальянные мастера', 'Старший кальянный мастер'),
      manager:  as('manager', 'Менеджеры', 'Менеджер'),
      admin:    as('admin', '', 'Управляющий'),
    };
  });

  expect(r.chefBar['Бармены'], 'шеф бармен — свой цех').toBe(true);
  expect(r.chefBar['Повара'], 'но не чужой').toBe(false);
  expect(r.seniorBar['Бармены'], 'старший бармен больше не решает').toBe(false);
  expect(r.seniorBar.any, 'и раздела заявок у него нет').toBe(false);
  expect(r.chefCook['Повара']).toBe(true);
  expect(r.sousChef['Повара'], 'су-шеф больше не решает').toBe(false);
  expect(r.hookah['Кальянные мастера'], 'старший кальянщик — нет').toBe(false);
  expect(r.manager['Официанты'], 'менеджер — только зал').toBe(true);
  expect(r.manager['Кальянные мастера'], 'кальянщиков менеджер не решает').toBe(false);
  expect(r.manager['Бармены']).toBe(false);
  expect(Object.values(r.admin).every(Boolean), 'управляющий — все').toBe(true);
});

// Уведомления обязаны знать про филиал. Менеджер Истикбола неделю не получал
// ничего о своём филиале: рассылка выбирала только роль admin и не спрашивала,
// где событие произошло. Теперь получателей отдаёт база, а клиент передаёт ей
// филиал события — проверяем, что передаёт именно текущий и что настройки
// получателя по-прежнему уважаются.
test('уведомления уходят руководству того филиала, где событие', async ({ page }) => {
  let rpcBody = null;
  const chats = [];

  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/rest/v1/rpc/notify_chiefs', (route) => {
    rpcBody = route.request().postDataJSON();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([
        { user_id: 'u-manager', telegram_id: '111', notify_prefs: null },
        { user_id: 'u-muted', telegram_id: '222', notify_prefs: { late: false } },
        { user_id: 'u-self', telegram_id: '333', notify_prefs: null },
      ]),
    });
  });
  await page.route('**/functions/v1/send-telegram', (route) => {
    chats.push(route.request().postDataJSON().chat_id);
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });

  await page.goto('/');
  await page.waitForFunction(() => typeof window.notifyAdminsAll === 'function');

  await page.evaluate(async () => {
    currentUser = { id: 'u-self' };
    currentProfile = { role: 'employee', name: 'Официант', employee_id: 7 };
    currentFilial = 'istikbol';
    await notifyAdminsAll('опоздание', 'late');
  });

  expect(rpcBody?.p_filial, 'филиал события ушёл в базу').toBe('istikbol');
  expect(chats, 'менеджер филиала получил').toContain('111');
  expect(chats, 'выключивший этот тип — нет').not.toContain('222');
  expect(chats, 'сам себе не шлём').not.toContain('333');
});

// Привязка Telegram: код разовый, ссылка ведёт в нашего бота и несёт код с собой.
// Раньше человек переписывал числовой ID из чужого бота руками — половина
// смены Истикбола до этого шага так и не дошла.
test('привязка Telegram открывает бота с разовым кодом', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/rest/v1/rpc/tg_link_code_new', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '"a1b2c3d4e5"' }));

  await page.goto('/');
  await page.waitForFunction(() => typeof window.linkTelegram === 'function');

  const href = await page.evaluate(async () => {
    currentUser = { id: 'u1' };
    currentProfile = { role: 'employee', name: 'Новичок', employee_id: 7 };
    const box = document.createElement('div');
    box.id = 'tg-link-body';
    document.body.appendChild(box);
    window.open = () => null; // всплывающее окно в тесте не нужно
    await linkTelegram();
    return box.querySelector('a')?.getAttribute('href');
  });

  expect(href, 'ссылка ведёт в нашего бота').toBe('https://t.me/SlonShishaBot?start=a1b2c3d4e5');
});

// Руководители цехов (шеф бармен, шеф кальянной станции) смен не работают, но
// цех у них заполнен — он даёт права старшего и уведомления по своим людям.
// Из-за этого они каждую неделю всплывали пустыми строками в сетке графика.
// Признак in_schedule разводит два смысла: «чьи люди» и «выходит в смены».
test('в графике только те, кто работает по сменам', async ({ page }) => {
  const asked = [];
  await page.route('**/rest/v1/**', (route) => {
    const u = route.request().url();
    if (u.includes('employees')) asked.push(u);
    return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });
  await page.goto('/');
  await page.waitForFunction(() => typeof window.loadScheduleGrid === 'function');

  await page.evaluate(async () => {
    currentUser = { id: 'u1' };
    currentProfile = { role: 'admin', name: 'Управляющий' };
    currentFilial = 'chekhov';
    currentDept = 'Бармены';
    scheduleWeekStart = new Date('2026-08-24T00:00:00');
    invalidateScheduleEmps();
    await loadScheduleGrid();
    await openWeekFillPicker();
    await pickEmployeeForSchedule();
  });

  expect(asked.length, 'за списком сотрудников ходили').toBeGreaterThan(0);
  const unfiltered = asked.filter((u) => !u.includes('in_schedule'));
  expect(unfiltered, 'каждый запрос списка отсекает тех, кто вне смен').toEqual([]);
});

// Видео прихода. Копились две беды сразу: карточка сразу после отметки писала
// красным «видео не отправлено» (съёмка в этот момент только начиналась), люди
// жали «дослать» и снимались второй раз — второй файл база уже не принимает, и
// он оставался в хранилище мусором. А если запись в отметку не проходила, файл
// пропадал совсем: 21.08 так потерялось видео Соснина.
test('видео прихода не дублируется и не теряется', async ({ page }) => {
  let video = null;            // что сейчас в отметке
  let acceptUpdate = false;    // проходит ли запись
  const uploads = [];

  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/rest/v1/attendance**', (route) => {
    const m = route.request().method();
    if (m === 'PATCH') {
      const body = route.request().postDataJSON();
      if (acceptUpdate) video = body.checkin_video;
      return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 1, checkin_video: video }) });
  });
  await page.route('**/storage/v1/object/**', (route) => {
    uploads.push(route.request().url());
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"Key":"ok"}' });
  });

  await page.goto('/');
  await page.waitForFunction(() => typeof window.attachCheckinVideo === 'function');

  const mkFile = () => page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 32; c.height = 32;
    return new Promise((r) => c.toBlob((b) => { window.__f = new File([b], 'v.mp4', { type: 'video/mp4' }); r(true); }, 'image/jpeg'));
  });

  await page.evaluate(() => {
    currentUser = { id: 'u1' };
    currentProfile = { role: 'employee', name: 'Бармен', employee_id: 5 };
    localStorage.removeItem('slon_pending_checkin_video');
  });
  await mkFile();

  // 1. Видео уже приложено — второй файл в хранилище не летит
  await page.evaluate(() => { window.__v = 'https://x/старое.mp4'; });
  video = 'https://x/старое.mp4';
  const already = await page.evaluate(() => attachCheckinVideo(1, window.__f));
  expect(already, 'считаем, что видео на месте').toBe(true);
  expect(uploads, 'повторно ничего не заливаем').toEqual([]);

  // 2. Видео нет, а запись не проходит — файл запоминаем, чтобы не потерять
  video = null;
  acceptUpdate = false;
  const failed = await page.evaluate(() => attachCheckinVideo(1, window.__f));
  expect(failed, 'честно говорим, что не долетело').toBe(false);
  expect(uploads.length, 'файл при этом залит').toBe(1);
  const pending = await page.evaluate(() => localStorage.getItem('slon_pending_checkin_video'));
  expect(pending, 'недосланное запомнили').toBeTruthy();

  // 3. Связь вернулась — дописываем при следующем открытии приложения
  acceptUpdate = true;
  await page.evaluate(() => flushPendingCheckinVideo());
  expect(video, 'видео дописалось к отметке').toContain('checkin-5-');
  const left = await page.evaluate(() => localStorage.getItem('slon_pending_checkin_video'));
  expect(left, 'больше досылать нечего').toBeNull();
});


// Ведомость за месяц не видела правок руками: премии выдавали через дневную
// ведомость, а в расчёт месяца они не попадали вовсе — 180 000 сум за август
// прошли мимо. Правка теперь бывает и со знаком минус (вычет).
test('месячная ведомость считает правки руками, включая вычет', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/rest/v1/employees_view**', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify([
      { id: 5, name: 'Бармен', role: 'Бармен', department: 'Бармены', salary: 100000, filials: ['chekhov'] },
      { id: 6, name: 'Второй бармен', role: 'Бармен', department: 'Бармены', salary: 0, filials: ['chekhov'] },
    ]),
  }));
  await page.route('**/rest/v1/attendance**', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify([{ employee_id: 5, date: '2026-08-03', check_in_time: '11:30', penalty: 0 }]),
  }));
  await page.route('**/rest/v1/schedules**', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify([
      { employee_id: 5, date: '2026-08-03', shift_start: '11:30', is_day_off: false },
      { employee_id: 6, date: '2026-08-03', shift_start: '15:00', is_day_off: false },
    ]),
  }));
  await page.route('**/rest/v1/premiums**', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify([
      { id: 1, employee_id: 5, amount: 70000, note: 'помог на кухне', date: '2026-08-05', created_by_name: 'Менеджер' },
      { id: 2, employee_id: 5, amount: -20000, note: 'бой посуды', date: '2026-08-06', created_by_name: 'Менеджер' },
    ]),
  }));

  await page.goto('/');
  await page.waitForFunction(() => typeof window.openPayroll === 'function');

  const html = await page.evaluate(async () => {
    currentUser = { id: 'u1' };
    currentProfile = { role: 'admin', name: 'Управляющий' };
    currentFilial = 'chekhov';
    await openPayroll();
    // innerHTML \u043E\u0442\u0434\u0430\u0451\u0442 \u043D\u0435\u0440\u0430\u0437\u0440\u044B\u0432\u043D\u044B\u0439 \u043F\u0440\u043E\u0431\u0435\u043B \u0441\u0443\u0449\u043D\u043E\u0441\u0442\u044C\u044E &nbsp; \u2014 \u0441\u0440\u0430\u0432\u043D\u0438\u0432\u0430\u0435\u043C \u043F\u043E \u043E\u0431\u044B\u0447\u043D\u044B\u043C
    return document.getElementById('payroll-body').innerHTML.replace(/&nbsp;|\u00A0/g, ' ');
  });

  // одна смена по 100 000 + 70 000 − 20 000 = 150 000
  expect(html, 'правки вошли в итог').toContain('150 000');
  expect(html, 'доплата видна со знаком плюс').toContain('+70 000');
  expect(html, 'вычет виден со знаком минус').toContain('−20 000');
  expect(html, 'видно, за что').toContain('бой посуды');
});

// Ноль — опечатка, а минус — законный вычет. Раньше отсекалось всё, что <= 0.
test('правка зарплаты принимает минус, но не ноль', async ({ page }) => {
  const posted = [];
  await page.route('**/rest/v1/**', (route) => {
    if (route.request().method() === 'POST' && route.request().url().includes('premiums')) {
      posted.push(route.request().postDataJSON());
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });
  await page.goto('/');
  await page.waitForFunction(() => typeof window.savePremium === 'function');

  const toasts = await page.evaluate(async () => {
    currentUser = { id: 'u1' };
    currentProfile = { role: 'manager', name: 'Менеджер' };
    currentFilial = 'chekhov';
    const said = [];
    window.showToast = (m) => said.push(m);
    openAddPremium(5, 'Бармен', 'month');
    document.getElementById('premium-amount').value = '0';
    await savePremium();
    document.getElementById('premium-amount').value = '-25000';
    await savePremium();
    return said;
  });

  expect(posted.length, 'ноль не сохраняем, минус — сохраняем').toBe(1);
  expect(posted[0].amount, 'вычет ушёл со знаком минус').toBe(-25000);
  expect(toasts.some((m) => /минус/i.test(m)), 'на ноль объяснили, чего ждём').toBe(true);
});

// Установка на iPhone. Кнопкой её не сделать — у Safari нет такого API, — поэтому
// вся ценность в подсказке: она должна показать нарисованную панель Safari со
// стрелкой к «Поделиться», а не список текстом. Проверяем и Chrome на iOS: там
// кнопка спрятана в меню, и человека надо честно увести в Safari.
const IPHONE_SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';

async function openInstallHelpAs(page, ua) {
  await page.addInitScript((agent) => {
    Object.defineProperty(navigator, 'userAgent', { get: () => agent });
    // userAgentData есть только в Chromium, а Chromium на iOS не существует —
    // без этого проверка isIOSDevice() сразу отсекает «айфон»
    delete Object.getPrototypeOf(navigator).userAgentData;
    Object.defineProperty(navigator, 'userAgentData', { get: () => undefined });
    Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5 });
  }, ua);
  await page.goto('/');
  await page.waitForFunction(() => typeof window.installApp === 'function');
  await page.evaluate(() => installApp());
  return page.locator('#install-help-steps');
}

test('на айфоне подсказка рисует панель Safari со стрелкой к «Поделиться»', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  const steps = await openInstallHelpAs(page, IPHONE_SAFARI);
  await expect(page.locator('#modal-install-help')).toBeVisible();
  await expect(steps).toContainText('Поделиться');
  await expect(steps).toContainText('На экран «Домой»');
  // Значок «Поделиться» нарисован, а не описан словами
  expect(await steps.locator('svg').count(), 'иконка «Поделиться» на панели').toBeGreaterThan(0);
  expect(await steps.locator('[style*="install-point"]').count(), 'стрелка к кнопке').toBe(1);
  // Инструкции для Android тут быть не должно
  await expect(steps).not.toContainText('три точки');
  expect(errors).toEqual([]);
});

test('в Chrome на айфоне подсказка уводит в Safari', async ({ page }) => {
  const steps = await openInstallHelpAs(page, IPHONE_SAFARI.replace('Version/17.5 Mobile', 'CriOS/126.0 Mobile'));
  await expect(steps).toContainText('Chrome');
  await expect(steps).toContainText('Safari');
});

// Заявки: отклонённые должны быть видны. Раньше список решённых сортировался по
// статусу (approved < cancelled < rejected) и резался на двадцатой карточке —
// за неделю накапливалось два десятка одобренных, и отказы не показывались
// вообще, хотя в базе лежали.
function reqRow(id, status, date, decidedAt, name) {
  return { id, kind: 'late', status, date, decided_at: decidedAt, created_at: decidedAt,
           employee_id: 900 + id, employee_name: name, department: 'Официанты',
           filial: 'chekhov', late_minutes: 15, reason: null, decided_by_name: 'Руководитель' };
}

async function openInboxWith(page, rows) {
  // Отказы приложение просит отдельным запросом (status=eq.rejected): они не
  // удаляются из базы, и в фильтре показывается вся история, а не неделя.
  await page.route('**/rest/v1/shift_requests*', (route) => {
    const onlyRejected = route.request().url().includes('status=eq.rejected');
    const body = onlyRejected ? rows.filter((r) => r.status === 'rejected') : rows;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.goto('/');
  await page.waitForFunction(() => typeof window.openRequestsInbox === 'function');
  await page.evaluate(() => { currentProfile = { role: 'boss', employee_id: null }; });
  await page.evaluate(() => openRequestsInbox());
  await page.waitForSelector('#requests-inbox-body .badge');
}

test('отклонённые заявки видны, даже когда одобренных больше двадцати', async ({ page }) => {
  const rows = [];
  for (let i = 1; i <= 22; i++) rows.push(reqRow(i, 'approved', '2026-08-2' + (i % 9), `2026-08-2${i % 9}T10:00:00Z`, 'Одобренный ' + i));
  rows.push(reqRow(50, 'rejected', '2026-08-29', '2026-08-29T13:27:00Z', 'Иксанов Александр'));

  await openInboxWith(page, rows);
  const body = page.locator('#requests-inbox-body');
  await expect(body).toContainText('Иксанов Александр');
  // и фильтр оставляет только отказы
  await page.evaluate(() => setDecidedFilter('rejected'));
  await expect(body).toContainText('Иксанов Александр');
  await expect(body).not.toContainText('Одобренный 1');
});

// Лимит: одна заявка об опоздании в неделю. Базовое правило живёт в триггере,
// здесь проверяем, что форма не предлагает подать вторую.
test('форма опоздания не открывается, если заявка на этой неделе уже была', async ({ page }) => {
  await page.route('**/rest/v1/schedules*', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify([{ id: 1, date: '2026-08-28', shift_start: '11:00', shift_end: '23:00', filial: 'chekhov' }]) }));
  await page.route('**/rest/v1/shift_requests*', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify([{ date: '2026-08-26', status: 'rejected' }]) }));

  await page.goto('/');
  await page.waitForFunction(() => typeof window.openLateRequest === 'function');
  await page.evaluate(() => {
    currentProfile = { role: 'employee', employee_id: 7 };
    currentEmployee = { name: 'Тест', department: 'Официанты' };
    // «сегодня» внутри той же недели, что и смена
    businessToday = () => '2026-08-27';
  });
  await page.evaluate(() => openLateRequest());
  const body = page.locator('#late-form-body');
  await expect(body).toContainText('уже была');
  await expect(body).not.toContainText('На сколько опоздаю');
});

// Отказы из базы не удаляются (shift_requests_cleanup их пропускает), поэтому
// фильтр «Отклонённые» показывает историю целиком, а не недельное окно списка.
test('фильтр отклонённых показывает историю глубже недели', async ({ page }) => {
  const week = [reqRow(1, 'approved', '2026-08-28', '2026-08-28T10:00:00Z', 'Свежий одобренный')];
  const history = [reqRow(2, 'rejected', '2026-06-01', '2026-06-01T10:00:00Z', 'Старый отказ')];
  await page.route('**/rest/v1/shift_requests*', (route) => {
    const rejected = route.request().url().includes('status=eq.rejected');
    return route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify(rejected ? history : week) });
  });
  await page.goto('/');
  await page.waitForFunction(() => typeof window.openRequestsInbox === 'function');
  await page.evaluate(() => { currentProfile = { role: 'boss', employee_id: null }; });
  await page.evaluate(() => openRequestsInbox());
  await page.waitForSelector('#requests-inbox-body .badge');

  const body = page.locator('#requests-inbox-body');
  await expect(body).not.toContainText('Старый отказ');      // в недельном окне его нет
  await page.evaluate(() => setDecidedFilter('rejected'));
  await expect(body).toContainText('Старый отказ');           // а в истории — есть
  await expect(body).toContainText('июня');                   // и дата читается целиком
});


// Увольнение одной кнопкой. Статус «Уволен» был только в выпадающем списке, его
// не находили и удаляли человека целиком — вместе с историей и зарплатой.
// Кнопка ставит тот же статус, снимает будущие смены и умеет вернуть в штат.
async function openEmpCard(page, emp) {
  await page.route('**/rest/v1/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  const calls = { patch: [], del: [], ban: [] };
  await page.route('**/functions/v1/admin-set-user-ban', (route) => {
    calls.ban.push(route.request().postDataJSON());
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, authChanged: true }) });
  });
  await page.route(/\/rest\/v1\/employees_view/, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(emp) }));
  await page.route(/\/rest\/v1\/employees\?/, (route) => {
    const req = route.request();
    if (req.method() === 'PATCH') calls.patch.push({ url: req.url(), body: req.postDataJSON() });
    return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });
  await page.route(/\/rest\/v1\/schedules/, (route) => {
    const req = route.request();
    if (req.method() === 'DELETE') calls.del.push(req.url());
    return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });

  await page.goto('/');
  await page.waitForFunction(() => typeof window.toggleEmployeeFired === 'function');
  await page.evaluate(async (e) => {
    currentUser = { id: '00000000-0000-0000-0000-000000000001', email: 'x@slon.uz' };
    currentProfile = { role: 'admin', name: 'Админ', employee_id: 1 };
    currentEmployee = { id: 1, role: 'Управляющий', department: '', filials: ['istikbol'] };
    currentFilial = 'istikbol';
    confirmDialog = async () => true;      // диалог подтверждения в тесте всегда «да»
    sb.auth.getSession = async () => ({ data: { session: { access_token: 'test-token' } } });
    businessToday = () => '2026-09-08';
    await openEditEmployee(e.id);
  }, emp);
  return calls;
}

test('кнопка увольнения ставит статус и снимает будущие смены', async ({ page }) => {
  const emp = { id: 7, name: 'Бармен Уходящий', role: 'Бармен', department: 'Бармены',
    status: 'Активен', filials: ['istikbol'], salary: 200000, in_schedule: true };
  const calls = await openEmpCard(page, emp);

  await expect(page.locator('#edit-emp-fire-btn')).toContainText('Уволить');
  await page.evaluate(() => toggleEmployeeFired());

  expect(calls.patch.length, 'статус сохранён одним запросом').toBe(1);
  expect(calls.patch[0].body, 'ставим «Уволен», остального не трогаем').toEqual({ status: 'Уволен' });
  expect(calls.patch[0].url).toContain('id=eq.7');
  expect(calls.del.length, 'будущие смены сняты').toBe(1);
  expect(calls.del[0], 'только будущие: сегодня и прошлое нужны для зарплаты').toContain('date=gt.2026-09-08');
  expect(calls.del[0]).toContain('employee_id=eq.7');
  // Статус — это только данные: пока учётка жива, уволенный входит логином и паролем
  expect(calls.ban, 'учётка блокируется вместе с увольнением').toEqual([{ employeeId: 7, banned: true }]);
});

test('уволенного та же кнопка возвращает в штат, смены при этом не трогает', async ({ page }) => {
  const emp = { id: 7, name: 'Бармен Вернувшийся', role: 'Бармен', department: 'Бармены',
    status: 'Уволен', filials: ['istikbol'], salary: 200000, in_schedule: true };
  const calls = await openEmpCard(page, emp);

  await expect(page.locator('#edit-emp-fire-btn')).toContainText('Вернуть в штат');
  await page.evaluate(() => toggleEmployeeFired());

  expect(calls.patch[0].body).toEqual({ status: 'Активен' });
  expect(calls.del.length, 'график чужой рукой не чистим').toBe(0);
  expect(calls.ban, 'и вход открывается обратно').toEqual([{ employeeId: 7, banned: false }]);
});

// Второй рубеж: даже с живой учёткой (функция не ответила, статус поставили из
// базы) приложение разворачивает уволенного на входе.
async function loginAs(page, emp) {
  await page.route('**/rest/v1/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route(/\/rest\/v1\/profiles/, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ id: 1, user_id: 'u-7', employee_id: 7, role: 'employee', name: emp.name }) }));
  await page.route(/\/rest\/v1\/employees/, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(emp) }));
  await page.route('**/auth/v1/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));

  await page.goto('/');
  await page.waitForFunction(() => typeof window.loadProfile === 'function');
  return await page.evaluate(async () => {
    currentUser = { id: 'u-7', email: 'barmen@slon.uz' };
    const res = await loadProfile();
    return {
      ok: res.ok, reason: res.reason,
      err: document.getElementById('login-error').textContent,
      loginPage: document.getElementById('login-page').style.display,
      appPage: document.getElementById('app-page').style.display,
    };
  });
}

test('уволенного не пускают в приложение под его логином', async ({ page }) => {
  const r = await loginAs(page, { id: 7, name: 'Бармен Уволенный', role: 'Бармен',
    department: 'Бармены', salary: 200000, filials: ['istikbol'], status: 'Уволен' });

  expect(r.ok, 'вход не состоялся').toBe(false);
  expect(r.reason).toBe('fired');
  expect(r.err, 'и сказано, почему').toContain('уволен');
  expect(r.loginPage, 'остаётся экран входа').toBe('block');
  expect(r.appPage, 'приложение не показано').toBe('none');
});

test('работающего сотрудника проверка увольнения не трогает', async ({ page }) => {
  const r = await loginAs(page, { id: 7, name: 'Бармен Работающий', role: 'Бармен',
    department: 'Бармены', salary: 200000, filials: ['istikbol'], status: 'Активен' });

  expect(r.ok, 'входит как обычно').toBe(true);
  expect(r.err).toBe('');
});

test('свою карточку кнопкой не уволишь', async ({ page }) => {
  const emp = { id: 7, name: 'Сам Себе Админ', role: 'Управляющий', department: 'Менеджеры',
    status: 'Активен', filials: ['istikbol'], in_schedule: true };
  await openEmpCard(page, emp);
  await page.evaluate(() => { currentProfile.employee_id = 7; return openEditEmployee(7); });
  await expect(page.locator('#edit-emp-fire-group')).toBeHidden();
});


// Скачивание APK ссылкой на части телефонов доходит до 100% и обрывается —
// файл в чате обходит и браузер, и запрет установки из неизвестных источников.
test('APK уходит в Telegram файлом, а не ссылкой', async ({ page }) => {
  const sent = [];
  await page.route('**/rest/v1/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/functions/v1/send-telegram', (route) => {
    sent.push(route.request().postDataJSON());
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });

  await page.goto('/');
  await page.waitForFunction(() => typeof window.sendApkToTelegram === 'function');

  const r = await page.evaluate(async () => {
    const url = 'https://github.com/Jendossina/slon-app/releases/download/apk-v1.2-4/slon-1.2.apk';
    currentProfile = { role: 'admin', telegram_id: 555000111 };
    const withChat = apkTelegramBtn({ url, version: '1.2.4' });
    await sendApkToTelegram(url, '1.2.4');
    const okToast = document.getElementById('toast').textContent;
    // без привязанного чата кнопки нет и отправлять некуда
    currentProfile = { role: 'admin', telegram_id: null };
    const noChat = apkTelegramBtn({ url, version: '1.2.4' });
    await sendApkToTelegram(url, '1.2.4');
    return { withChat, noChat, okToast, noChatToast: document.getElementById('toast').textContent };
  });

  expect(r.withChat, 'с привязанным чатом кнопка есть').toContain('Telegram');
  expect(r.noChat, 'без привязки кнопки нет').toBe('');
  expect(sent.length, 'без чата запрос не уходит').toBe(1);
  expect(sent[0].chat_id).toBe(555000111);
  expect(sent[0].document, 'шлём ссылку на релиз, файл качает функция').toContain('slon-1.2.apk');
  expect(sent[0].filename, 'с расширением .apk, иначе Telegram не предложит установку').toBe('slon-1.2.4.apk');
  expect(r.okToast).toContain('чате');
  expect(r.noChatToast, 'и сказано, что нужна привязка').toContain('Telegram');
});

// ===== ЭКРАНЫ В ГОСТЕВОЙ ЗОНЕ =====

// Пункт меню видит пока только владелец: функция обкатывается на живом зале.
// Проверяем обе стороны, иначе «скрыли» легко превращается в «скрыли от всех»
// или, наоборот, в «видно всем».
test('вкладка «Экраны» есть у владельца и её нет у других управляющих', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.openMoreMenu === 'function');

  const menuFor = async (userId) => page.evaluate((id) => {
    currentUser = { id };
    currentProfile = { role: 'admin', name: 'Тест', employee_id: 1 };
    currentEmployee = { department: null, role: null };
    openMoreMenu();
    return document.getElementById('more-menu-items').textContent;
  }, userId);

  const owner = await menuFor('8d0f1022-502a-4d46-95bf-743d564ba505');
  expect(owner, 'владельцу пункт показываем').toContain('Экраны');

  const other = await menuFor('b907ff29-fbc9-4488-98a8-9deba49ccdbf');
  expect(other, 'второму управляющему — пока нет').not.toContain('Экраны');
  expect(other, 'остальные пункты при этом на месте').toContain('Админ');
});

// Ссылку на ролик люди копируют в пяти разных видах, и каждый раз это должен
// быть один и тот же ролик, иначе экран молча покажет чёрный квадрат.
test('ссылка на YouTube разбирается в любом виде', async ({ page }) => {
  await page.addInitScript(() => { window.__TV_NO_AUTOSTART = true; });
  await page.goto('/tv');
  await page.waitForFunction(() => typeof window.parseYoutube === 'function');

  const r = await page.evaluate(() => ({
    watch: parseYoutube('https://www.youtube.com/watch?v=dQw4w9WgXcQ'),
    short: parseYoutube('https://youtu.be/dQw4w9WgXcQ?t=42'),
    embed: parseYoutube('https://www.youtube.com/embed/dQw4w9WgXcQ'),
    list: parseYoutube('https://www.youtube.com/playlist?list=PL1234567890'),
    bare: parseYoutube('dQw4w9WgXcQ'),
    junk: parseYoutube('просто текст'),
    empty: parseYoutube(''),
  }));

  expect(r.watch.videoId).toBe('dQw4w9WgXcQ');
  expect(r.short.videoId).toBe('dQw4w9WgXcQ');
  expect(r.embed.videoId).toBe('dQw4w9WgXcQ');
  expect(r.list.listId).toBe('PL1234567890');
  expect(r.bare.videoId).toBe('dQw4w9WgXcQ');
  expect(r.junk, 'мусор не должен притворяться роликом').toBe(null);
  expect(r.empty).toBe(null);
});

// Расписание врезок. Самое коварное тут — окно через полночь: заведение
// работает до трёх ночи, и «с 18 до 3» обязано включать час ночи, а не быть
// пустым промежутком.
test('врезка показывается только в свои дни и часы', async ({ page }) => {
  await page.addInitScript(() => { window.__TV_NO_AUTOSTART = true; });
  await page.goto('/tv');
  await page.waitForFunction(() => typeof window.slideDue === 'function');

  const r = await page.evaluate(() => {
    // 24 сентября 2026 — четверг (getDay() === 4)
    const at = (h) => new Date(2026, 8, 24, h, 30, 0);
    const check = (slide, h) => slideDue(slide, at(h));
    return {
      weekday: new Date(2026, 8, 24, 12, 0, 0).getDay(),
      always: check({}, 12),
      nightIn: check({ hour_from: 18, hour_to: 3 }, 1),
      nightIn2: check({ hour_from: 18, hour_to: 3 }, 20),
      nightOut: check({ hour_from: 18, hour_to: 3 }, 12),
      dayIn: check({ hour_from: 10, hour_to: 16 }, 12),
      dayOut: check({ hour_from: 10, hour_to: 16 }, 17),
      dowIn: check({ weekdays: [4, 5] }, 12),
      dowOut: check({ weekdays: [1, 2] }, 12),
      dateBefore: check({ date_from: '2026-09-25' }, 12),
      dateAfter: check({ date_to: '2026-09-23' }, 12),
      dateInside: check({ date_from: '2026-09-01', date_to: '2026-12-31' }, 12),
    };
  });

  expect(r.weekday, 'проверяем на четверге').toBe(4);
  expect(r.always, 'без ограничений — всегда').toBe(true);
  expect(r.nightIn, 'окно 18–3 включает час ночи').toBe(true);
  expect(r.nightIn2, 'и восемь вечера тоже').toBe(true);
  expect(r.nightOut, 'а полдень — нет').toBe(false);
  expect(r.dayIn).toBe(true);
  expect(r.dayOut).toBe(false);
  expect(r.dowIn, 'четверг в списке').toBe(true);
  expect(r.dowOut, 'четверга в списке нет').toBe(false);
  expect(r.dateBefore, 'до начала срока не показываем').toBe(false);
  expect(r.dateAfter, 'после конца — тоже').toBe(false);
  expect(r.dateInside).toBe(true);
});

// Экран должен привязываться без набора длинного адреса пультом: страница сама
// придумывает код, запоминает его и показывает на телевизоре. Проверяем, что
// код переживает перезагрузку — иначе после моргнувшего света в зале повиснет
// новый экран с новым кодом, а настроенный останется сиротой.
test('экран придумывает себе код один раз и помнит его', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: 'null' }));
  await page.addInitScript(() => { window.__TV_NO_AUTOSTART = true; });

  await page.goto('/tv');
  const first = await page.evaluate(() => ({ code: window.CODE_SAVED = localStorage.getItem('slon_tv_code'), made: makeCode() }));
  expect(first.code, 'код придуман и сохранён').toMatch(/^[ACDEFGHJKLMNPQRTUVWXY34679]{6}$/);
  expect(first.made, 'без нуля, единицы, O и I — их не разглядеть с другого конца зала').toMatch(/^[ACDEFGHJKLMNPQRTUVWXY34679]{6}$/);

  await page.reload();
  const second = await page.evaluate(() => localStorage.getItem('slon_tv_code'));
  expect(second, 'после перезагрузки код тот же').toBe(first.code);

  // Код из адреса главнее: так настроенный экран переносят на другой бокс
  await page.goto('/tv?code=ZZZZ99');
  const forced = await page.evaluate(() => localStorage.getItem('slon_tv_code'));
  expect(forced).toBe('ZZZZ99');
});

// Пока экраном не занялись, он не должен показывать чужие акции: в зале висит
// телевизор, про который ещё никто не знает, что это за телевизор.
test('непривязанный экран показывает только свой код', async ({ page }) => {
  await page.addInitScript(() => { window.__TV_NO_AUTOSTART = true; });
  await page.route('**/rest/v1/rpc/screen_announce', (route) => route.fulfill({ status: 200, body: '' }));
  await page.route('**/rest/v1/screens*', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ id: 1, code: 'AAA111', pending: true, name: 'Новый экран', youtube_url: 'https://youtu.be/dQw4w9WgXcQ' }),
  }));
  await page.route('**/rest/v1/screen_slides*', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));

  await page.goto('/tv?code=AAA111');
  await page.evaluate(() => { startTv(); });
  await page.waitForFunction(() => document.getElementById('status').textContent.indexOf('привязк') >= 0, { timeout: 10000 });

  const r = await page.evaluate(() => ({
    text: document.getElementById('status').textContent,
    frame: !!document.querySelector('#player-box iframe'),
    card: document.getElementById('card').classList.contains('on'),
  }));
  expect(r.text, 'на экране объяснение и код').toContain('AAA111');
  expect(r.frame, 'ролик не запускаем, пока экран ничей').toBe(false);
  expect(r.card, 'и врезок не показываем').toBe(false);
});

// Ссылку на ролик вставляют в телефон уже после того, как экран повесили, —
// это и есть первая настройка. Если бы страница не замечала правку, человек
// решил бы, что ничего не работает, и полез бы к боксу.
test('экран перезагружается, когда в приложении поменяли ссылку или ритм', async ({ page }) => {
  await page.addInitScript(() => { window.__TV_NO_AUTOSTART = true; });
  await page.goto('/tv');
  await page.waitForFunction(() => typeof window.settingsChanged === 'function');

  const r = await page.evaluate(() => {
    const was = 'https://youtu.be/AAA';
    return {
      nothing: settingsChanged({ youtube_url: was, insert_every_min: 15 }, was, 15),
      linkAdded: settingsChanged({ youtube_url: was, insert_every_min: 15 }, null, 15),
      linkChanged: settingsChanged({ youtube_url: 'https://youtu.be/BBB', insert_every_min: 15 }, was, 15),
      rhythm: settingsChanged({ youtube_url: was, insert_every_min: 5 }, was, 15),
      unpaired: settingsChanged({ youtube_url: was, insert_every_min: 15, pending: true }, was, 15),
      noRow: settingsChanged(null, was, 15),
    };
  });

  expect(r.nothing, 'ничего не менялось — не дёргаем экран').toBe(false);
  expect(r.linkAdded, 'ссылку вставили после привязки').toBe(true);
  expect(r.linkChanged, 'ролик поменяли').toBe(true);
  expect(r.rhythm, 'поменяли, как часто врезаться').toBe(true);
  expect(r.unpaired, 'экран отвязали — возвращаемся к коду').toBe(true);
  expect(r.noRow, 'связи нет и строки нет — сидим тихо').toBe(false);
});

// Полоса браузера сверху убирается только полноэкранным режимом, а он
// включается лишь по нажатию. Проверяем, что подсказка появляется, нажатие
// её убирает и разворачивает страницу.
test('экран разворачивается на весь телевизор по нажатию пультом', async ({ page }) => {
  await page.addInitScript(() => { window.__TV_NO_AUTOSTART = true; });
  await page.goto('/tv');
  await page.waitForFunction(() => typeof window.hintFullscreen === 'function');

  const r = await page.evaluate(async () => {
    const hint = document.getElementById('go-full');
    let asked = 0;
    // Настоящий полноэкранный режим в тесте не включить — браузер требует
    // «настоящего» нажатия. Подменяем сам вызов и проверяем, что его делают.
    document.documentElement.requestFullscreen = function () { asked++; return Promise.resolve(); };
    hintFullscreen();
    const before = hint.classList.contains('on');
    document.body.click();
    return { before, asked, text: hint.textContent };
  });

  expect(r.before, 'пока не развернулись — подсказка видна').toBe(true);
  expect(r.asked, 'нажатие разворачивает экран').toBeGreaterThan(0);
  expect(r.text, 'подсказка объясняет, что нажать').toContain('ОК на пульте');
});

// Сжатие и отправка пяти снимков занимают секунд десять, и всё это время
// кнопка «Прикрепить» оставалась живой. 24.09 официант нажал её трижды: в
// хранилище легли пятнадцать файлов вместо пяти, а в чек-листе — дубли.
test('повторное нажатие «Прикрепить» не шлёт фото второй раз', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.uploadChecklistMedia === 'function');

  let uploads = 0;
  await page.route('**/storage/v1/object/task-reports/**', async (route) => {
    uploads += 1;
    await new Promise((r) => setTimeout(r, 800));   // отправка идёт небыстро
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"Key":"task-reports/x.jpg"}' });
  });

  const state = await page.evaluate(async () => {
    currentUser = { id: 'u1' };
    currentProfile = { name: 'Тест', employee_id: 1, role: 'employee' };
    currentFilial = 'chekhov';
    currentChecklistLog = { id: 1, media: [] };
    document.getElementById('cl-media-template-id').value = '1';

    const c = document.createElement('canvas');
    c.width = 40; c.height = 40;
    const blob = await new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.8));
    clMediaFiles = [new File([blob], 'photo.jpg', { type: 'image/jpeg' })];

    const btn = document.getElementById('cl-media-send');
    const first = uploadChecklistMedia();          // первое нажатие
    await new Promise((r) => setTimeout(r, 300));  // человек жмёт ещё раз
    const disabledWhileBusy = !!btn && btn.disabled;
    uploadChecklistMedia();
    uploadChecklistMedia();
    await first;
    return { disabledWhileBusy, disabledAfter: !!btn && btn.disabled };
  });

  expect(state.disabledWhileBusy, 'пока идёт отправка, кнопка погашена').toBe(true);
  expect(uploads, 'снимок ушёл ровно один раз, а не трижды').toBe(1);
  expect(state.disabledAfter, 'после отправки кнопка снова живая').toBe(false);
});

// Раньше телефон присылал ВЕСЬ список снимков целиком, и двое, нажавшие
// «Прикрепить» в одну секунду с разных телефонов, затирали фото друг друга.
// Теперь он шлёт только свои, а склеивает база.
test('телефон досылает только свои снимки, а не весь список', async ({ page }) => {
  const rpcCalls = [];
  let patchedLogs = 0;

  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/rest/v1/rpc/checklist_media_append', (route) => {
    rpcCalls.push(JSON.parse(route.request().postData() || '{}'));
    return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });
  await page.route('**/rest/v1/checklist_logs*', (route) => {
    if (route.request().method() === 'PATCH') patchedLogs += 1;
    return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });
  await page.route('**/storage/v1/object/task-reports/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{"Key":"task-reports/x.jpg"}' }));

  await page.goto('/');
  await page.waitForFunction(() => typeof window.uploadChecklistMedia === 'function');

  await page.evaluate(async () => {
    currentUser = { id: 'u1' };
    currentProfile = { name: 'Тест', employee_id: 1, role: 'employee' };
    currentFilial = 'chekhov';
    // В чек-листе уже лежат два чужих снимка
    currentChecklistLog = { id: 77, media: [{ url: 'chuzhoe-1.jpg', type: 'image' }, { url: 'chuzhoe-2.jpg', type: 'image' }] };
    document.getElementById('cl-media-template-id').value = '1';

    const c = document.createElement('canvas');
    c.width = 30; c.height = 30;
    const blob = await new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.8));
    clMediaFiles = [new File([blob], 'moe.jpg', { type: 'image/jpeg' })];
    await uploadChecklistMedia();
  });

  expect(rpcCalls.length, 'дописываем через базу').toBe(1);
  expect(rpcCalls[0].p_id, 'в тот самый чек-лист').toBe(77);
  expect(rpcCalls[0].p_media.length, 'шлём ровно свой снимок').toBe(1);
  expect(JSON.stringify(rpcCalls[0].p_media), 'чужих снимков в запросе быть не должно').not.toContain('chuzhoe');
  expect(patchedLogs, 'списком целиком больше не перезаписываем').toBe(0);
});

// Уволенные всплывали в двух местах: пустой строкой в сетке графика (там
// фильтра по статусу не было вовсе) и в списке сотрудников, где их путали с
// работающими. Совсем прятать нельзя — иначе человека не вернуть в штат.
test('уволенных нет в списке сотрудников, пока их не попросят показать', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/rest/v1/employees_view*', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify([
      { id: 1, name: 'Работающий Иван', role: 'Повар', department: 'Повара', status: 'Активен', filials: ['chekhov'], in_schedule: true },
      { id: 2, name: 'Уволенный Пётр', role: 'Повар', department: 'Повара', status: 'Уволен', filials: ['chekhov'], in_schedule: true },
    ]),
  }));

  await page.goto('/');
  await page.waitForFunction(() => typeof window.loadHR === 'function');

  const r = await page.evaluate(async () => {
    currentUser = { id: 'u1' };
    currentProfile = { role: 'admin', name: 'Тест', employee_id: 9 };
    currentEmployee = { department: 'Повара', role: 'Шеф повар' };
    currentFilial = 'chekhov';
    hrShowAll = false; hrShowFired = false; hrSearchQuery = '';
    await loadHR();
    const closed = document.getElementById('hr-list').textContent;
    hrShowFired = true;
    await loadHR();
    const opened = document.getElementById('hr-list').textContent;
    return { closed, opened };
  });

  expect(r.closed, 'работающий на месте').toContain('Работающий Иван');
  expect(r.closed, 'уволенного не видно').not.toContain('Уволенный Пётр');
  expect(r.closed, 'но кнопка про них есть').toContain('Уволенные');
  expect(r.opened, 'по кнопке уволенный показывается').toContain('Уволенный Пётр');
});

// Сетку графика строит отдельный запрос, и статус в нём не проверялся вовсе:
// уволенный висел пустой строкой каждую неделю. Ловим сам запрос — если
// условие потеряется, тест это увидит.
test('график не запрашивает уволенных', async ({ page }) => {
  const urls = [];
  await page.route('**/rest/v1/**', (route) => {
    const u = route.request().url();
    if (u.includes('employees')) urls.push(decodeURIComponent(u));
    return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });

  await page.goto('/');
  await page.waitForFunction(() => typeof window.loadSchedule === 'function');

  await page.evaluate(async () => {
    currentUser = { id: 'u1' };
    currentProfile = { role: 'admin', name: 'Тест', employee_id: 9 };
    currentEmployee = { department: 'Повара', role: 'Шеф повар' };
    currentFilial = 'chekhov';
    if (typeof invalidateScheduleEmps === 'function') invalidateScheduleEmps();
    await loadSchedule();
  });

  const gridQueries = urls.filter((u) => u.includes('employees_view') && u.includes('in_schedule'));
  expect(gridQueries.length, 'сетка вообще спросила сотрудников').toBeGreaterThan(0);
  for (const u of gridQueries) {
    expect(u, 'и в каждом запросе отсекает уволенных: ' + u).toContain('status=neq.Уволен');
  }
});

// Финансы выключены целиком: раздела в меню нет ни у кого, включая управляющего,
// а на дашборде нет вкладки «Обзор» — она и была витриной выручки, прибыли и
// доли ФОТ. Всё остальное на дашборде осталось на месте.
test('финансы убраны из меню и с дашборда, остальные вкладки на месте', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.dashTabList === 'function' && typeof window.openMoreMenu === 'function');

  const r = await page.evaluate(() => {
    currentUser = { id: 'u1' };
    currentProfile = { role: 'admin', name: 'Тест', employee_id: 9 };
    currentEmployee = { department: null, role: null };
    currentFilial = 'chekhov';
    openMoreMenu();
    return {
      menu: document.getElementById('more-menu-items').textContent,
      tabs: dashTabList().map((x) => x.id),
      fin: canSeeFinance(),
      salary: canSeeSalaryRole(),
    };
  });

  expect(r.fin, 'финансы закрыты даже управляющему').toBe(false);
  expect(r.menu, 'раздела «Финансы» в меню нет').not.toContain('Финансы');
  expect(r.menu, 'остальное меню на месте').toContain('Админ');
  expect(r.tabs, 'вкладки «Обзор» нет').not.toContain('overview');
  expect(r.tabs, 'остальные вкладки остались, «Касса» — первой').toEqual(['money', 'attendance', 'tasks', 'checklists', 'people', 'positions', 'hookah']);
  expect(r.salary, 'зарплаты это не затронуло').toBe(true);
});

// На айфоне нижняя панель во время инерционной прокрутки отрывалась и повисала
// посреди экрана — фотография из зала это и показывала. Лечится не подпорками:
// страница целиком больше не прокручивается, прокручивается только <main>, а
// панель стала обычной нижней строкой колонки. Сторожим оба свойства.
test('нижняя панель остаётся внизу, а прокручивается только содержимое', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/');

  const r = await page.evaluate(async () => {
    // Показываем оболочку так же, как это делает showApp() после входа
    document.getElementById('login-page').style.display = 'none';
    document.getElementById('app-page').style.display = 'flex';

    // Наполняем экран, чтобы было что прокручивать
    const home = document.getElementById('screen-home');
    const filler = document.createElement('div');
    filler.style.height = '3000px';
    home.appendChild(filler);

    const main = document.querySelector('#app-page > main');
    const nav = document.querySelector('.bottom-nav');
    const before = nav.getBoundingClientRect();

    main.scrollTop = 1500;
    await new Promise((ok) => requestAnimationFrame(ok));
    const after = nav.getBoundingClientRect();

    return {
      scrolled: main.scrollTop,
      mainScrolls: main.scrollHeight > main.clientHeight,
      pageScrollTop: document.scrollingElement.scrollTop,
      pageScrolls: document.scrollingElement.scrollHeight > window.innerHeight + 1,
      navTopBefore: Math.round(before.top),
      navTopAfter: Math.round(after.top),
      navBottom: Math.round(after.bottom),
      viewport: window.innerHeight,
    };
  });

  expect(r.mainScrolls, 'содержимое прокручивается внутри main').toBe(true);
  expect(r.scrolled, 'прокрутка дошла').toBeGreaterThan(1000);
  expect(r.pageScrolls, 'сама страница не прокручивается — иначе панель снова оторвётся').toBe(false);
  expect(r.pageScrollTop, 'и не сдвинулась').toBe(0);
  expect(r.navTopAfter, 'панель не уехала вместе с содержимым').toBe(r.navTopBefore);
  expect(r.navBottom, 'панель стоит ровно по низу экрана').toBe(r.viewport);
});


// В меню «Ещё» один пункт висел как «more.cleaning»: строки для него не было
// в словаре, а t() возвращает сам ключ, когда перевода нет. Заметно это только
// глазами, поэтому — тест.
test('в меню «Ещё» нет непереведённых ключей', async ({ page }) => {
  await page.route('**/rest/v1/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.openMoreMenu === 'function');
  const labels = await page.evaluate(() => {
    currentUser = { id: 'u1' };
    currentProfile = { role: 'admin', name: 'Тест', employee_id: 9 };
    currentEmployee = { department: null, role: null };
    currentFilial = 'chekhov';
    openMoreMenu();
    return Array.from(document.querySelectorAll('#more-menu-items .more-menu-item'))
      // Иконка-эмодзи приклеена к тексту без пробела — срезаем всё, что не буква
      .map((b) => b.textContent.replace(/^[^\p{L}]+/u, '').trim());
  });
  const isKey = (s) => /^[a-z][a-zA-Z]*\.[a-zA-Z]+$/.test(s);
  expect(labels.filter(isKey), 'в меню показывается ключ вместо перевода').toEqual([]);
});

test('кальянщику после отметки — напоминание про новогодние миксы, другим цехам нет', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => typeof renderShiftAndAttendance === 'function');
  const res = await page.evaluate(() => {
    const el = document.getElementById('home-attendance-card');
    const shift = { shift_start: '12:00', shift_end: '00:00', filial: 'chekhov' };
    const rec = { id: 1, check_in_time: '11:55', is_late: false, checkin_video: 'x' };
    const out = {};
    currentEmployee = { department: 'Кальянные мастера' };
    renderShiftAndAttendance(shift, null); out.before = el.textContent.includes('новогодние миксы');
    renderShiftAndAttendance(shift, rec); out.km = el.textContent.includes('новогодние миксы');
    currentEmployee = { department: 'Официанты' };
    renderShiftAndAttendance(shift, rec); out.waiter = el.textContent.includes('новогодние миксы');
    return out;
  });
  expect(res).toEqual({ before: false, km: true, waiter: false });
});

// «Чек-листы лагают» (23.12.2026): шаблон запрашивался дважды, всё шло по
// очереди и повторялось на каждой вкладке. А ответ медленной вкладки мог
// нарисоваться поверх той, на которую человек уже перешёл.
test('чек-листы: один заход в сеть на открытие, вкладка без запроса шаблонов, поздний ответ не рисуется', async ({ page }) => {
  const calls = { tpl: 0, logs: 0, emp: 0 };
  let failLogs = false;
  const tpl = (id, type) => ({ id, type, name: 'Лист ' + id, department: 'Бармены', is_active: true, items: [{ id: id * 10, text: 'пункт ' + id, section: 'с' }] });
  await page.route('**/rest/v1/employees**', (r) => { calls.emp++; return r.fulfill({ json: [] }); });
  await page.route('**/rest/v1/checklist_templates**', (r) => { calls.tpl++; return r.fulfill({ json: [tpl(1, 'a'), tpl(2, 'b'), tpl(3, 'c')] }); });
  await page.route('**/rest/v1/checklist_logs**', async (r) => {
    calls.logs++;
    if (failLogs) return r.fulfill({ status: 500, json: { message: 'сбой' } });
    if (r.request().url().includes('template_id=eq.2')) await new Promise((x) => setTimeout(x, 700));
    return r.fulfill({ json: [{ id: 5, template_id: 1, items_done: [10], items_by: { 10: 'Тест' } }] });
  });
  await page.goto('/');
  await page.waitForFunction(() => typeof window.initChecklistScreen === 'function');
  await page.evaluate(async () => {
    window.checklistsPaused = () => false;   // проверяем сам экран, а не временную заглушку
    eval(`currentUser = { id: 'u1' }; currentProfile = { name: 'Тест', role: 'employee', employee_id: 1 };
      currentEmployee = { id: 1, department: 'Бармены' }; currentFilial = 'chekhov';`);
    await window.initChecklistScreen();
  });
  expect(calls, 'карточка уже есть, шаблоны и отметки — по одному запросу').toEqual({ tpl: 1, logs: 1, emp: 0 });
  await expect(page.locator('#cl-progress-pct')).toHaveText('100%');

  await page.evaluate(async () => {
    const slow = window.switchChecklistTab('b');
    const fast = window.switchChecklistTab('c');
    await Promise.all([slow, fast]);
  });
  await page.waitForTimeout(900);
  expect(calls.tpl, 'вкладки не перечитывают шаблоны').toBe(1);
  await expect(page.locator('#checklist-content')).toContainText('пункт 3');
  expect(await page.evaluate(() => eval('currentChecklistTemplate.id'))).toBe(3);

  failLogs = true;
  await page.evaluate(() => window.switchChecklistTab('a'));
  await expect(page.locator('#cl-row-10'), 'сбой сети не выглядит как пустой чек-лист').toHaveCount(0);
});

// Чек-листы временно закрыты (23.12.2026). Когда откроются — тест удалить.
test('чек-листы на паузе: сотрудник и менеджер видят «идут работы», владелец — сам экран', async ({ page }) => {
  let calls = 0;
  await page.route('**/rest/v1/checklist_*', (r) => { calls++; return r.fulfill({ json: [] }); });
  await page.goto('/');
  await page.waitForFunction(() => typeof window.initChecklistScreen === 'function');
  for (const role of ['employee', 'manager', 'admin', 'boss']) {
    await page.evaluate((r) => { eval(`currentUser = { id: 'u1' }; currentProfile = { name: 'Тест', role: '${r}' };`); window.showScreen('checklist', null); }, role);
    await expect(page.locator('#checklist-content')).toHaveText(/Временно недоступно, идут работы/);
    await expect(page.locator('#checklist-tabs')).toBeEmpty();
  }
  expect(calls, 'закрытый экран в базу не ходит').toBe(0);
  await page.evaluate(async () => { eval("currentUser = { id: OWNER_USER_ID }; currentProfile = { name: 'Владелец', role: 'admin' };"); await window.initChecklistScreen(); });
  await expect(page.locator('#checklist-content')).not.toHaveText(/идут работы/);
  expect(calls).toBeGreaterThan(0);
});
