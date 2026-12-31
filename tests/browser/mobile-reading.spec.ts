import { test, expect, type Page, type APIRequestContext } from '@playwright/test';
import { randomUUID } from 'node:crypto';

async function createChat(request: APIRequestContext, title: string) {
  return (await request.post('/api/conversations', { data: { agent: 'codex', title } })).json();
}
async function deleteChat(request: APIRequestContext, id: string) {
  await request.post(`/api/conversations/${id}/cancel`, { data: {} });
  await expect
    .poll(async () => {
      const chat = await (await request.get(`/api/conversations/${id}`)).json();
      return chat.runs.some((run: { status: string }) =>
        ['running', 'transcribing'].includes(run.status),
      );
    })
    .toBe(false);
  await request.post(`/api/conversations/${id}/delete`, { data: {} });
}
async function historyFixture(page: Page, id: string) {
  const messages = Array.from({ length: 24 }, (_, i) => ({
    id: randomUUID(),
    conversation_id: id,
    run_id: 'history',
    role: i % 2 ? 'assistant' : 'user',
    text: `Messaggio storico ${i + 1}\n\n${'Una riga di contenuto da leggere sul telefono. '.repeat(5)}`,
    voice: '',
    created_at: i,
    attachments: [],
  }));
  await page.route(`**/api/conversations/${id}`, async (route) => {
    const data = await (await route.fetch()).json();
    await route.fulfill({ json: { ...data, messages: [...messages, ...data.messages] } });
  });
  const receipts: string[] = [];
  await page.route(`**/api/conversations/${id}/read`, async (route) => {
    receipts.push(route.request().postDataJSON().messageId);
    await route.fulfill({ json: { unreadCount: 0 } });
  });
  return { messages, receipts };
}
const scrollTop = (page: Page) => page.locator('.messages').evaluate((el) => el.scrollTop);
const bottomDistance = (page: Page) =>
  page.locator('.messages').evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);

test('touch Enter adds newlines in portrait and landscape; only the send button submits', async ({
  page,
  request,
}) => {
  const chat = await createChat(request, 'Scrittura mobile');
  try {
    await request.post(`/api/conversations/${chat.id}/queue/pause`, { data: { paused: true } });
    await page.goto(`/?chat=${chat.id}`);
    const input = page.getByRole('textbox', { name: 'Messaggio', exact: true });
    for (const viewport of [
      { width: 320, height: 700 },
      { width: 844, height: 390 },
    ]) {
      await page.setViewportSize(viewport);
      await input.fill('Prima riga');
      await input.press('End');
      await input.press('Enter');
      await input.pressSequentially('Seconda riga');
      await expect(input).toHaveValue('Prima riga\nSeconda riga');
      await expect(input).toHaveAttribute('enterkeyhint', 'enter');
      expect(
        (await (await request.get(`/api/conversations/${chat.id}`)).json()).queue,
      ).toHaveLength(0);
    }
    await page.getByRole('button', { name: 'Aggiungi alla coda', exact: true }).click();
    await expect(input).toHaveValue('');
    const data = await (await request.get(`/api/conversations/${chat.id}`)).json();
    expect(data.queue).toHaveLength(1);
    expect(data.queue[0].text).toBe('Prima riga\nSeconda riga');
  } finally {
    await deleteChat(request, chat.id);
  }
});

test('desktop retains Enter to send, Shift+Enter for newlines and IME composition protection', async ({
  browser,
  baseURL,
  request,
}) => {
  const chat = await createChat(request, 'Scrittura desktop');
  const context = await browser.newContext({
    baseURL,
    viewport: { width: 1200, height: 800 },
    hasTouch: false,
  });
  const page = await context.newPage();
  try {
    await request.post(`/api/conversations/${chat.id}/queue/pause`, { data: { paused: true } });
    await page.goto(`/?chat=${chat.id}`);
    const input = page.getByRole('textbox', { name: 'Messaggio', exact: true });
    await input.fill('Prima riga');
    await input.press('End');
    await input.press('Shift+Enter');
    await input.pressSequentially('Seconda riga');
    await expect(input).toHaveValue('Prima riga\nSeconda riga');
    await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
    await expect(input).toHaveValue('Prima riga\nSeconda riga');
    expect((await (await request.get(`/api/conversations/${chat.id}`)).json()).queue).toHaveLength(
      0,
    );
    await input.press('Enter');
    await expect(input).toHaveValue('');
    expect((await (await request.get(`/api/conversations/${chat.id}`)).json()).queue).toHaveLength(
      1,
    );
  } finally {
    await context.close();
    await deleteChat(request, chat.id);
  }
});

test('composer stays within a simulated keyboard viewport with long text and orientation changes', async ({
  page,
  request,
}) => {
  const chat = await createChat(request, 'Tastiera mobile');
  await page.addInitScript(() => {
    const viewport = new EventTarget();
    Object.assign(viewport, { height: innerHeight, width: innerWidth, offsetTop: 0, scale: 1 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
  });
  try {
    await request.post(`/api/conversations/${chat.id}/queue/pause`, { data: { paused: true } });
    await request.post(`/api/conversations/${chat.id}/turns`, {
      data: { text: 'Una richiesta in attesa' },
    });
    await page.goto(`/?chat=${chat.id}`);
    const input = page.getByRole('textbox', { name: 'Messaggio', exact: true });
    await input.fill('Una riga di richiesta\n'.repeat(30));
    for (const size of [
      { width: 320, height: 700, visible: 330, top: 0 },
      { width: 640, height: 400, visible: 250, top: 12 },
    ]) {
      await page.setViewportSize({ width: size.width, height: size.height });
      await page.evaluate(({ visible, top }) => {
        Object.assign(window.visualViewport!, { height: visible, offsetTop: top });
        window.visualViewport!.dispatchEvent(new Event('resize'));
      }, size);
      await expect
        .poll(async () => (await page.locator('.app-shell').boundingBox())!.height)
        .toBe(size.visible);
      for (const label of ['Messaggio', 'Aggiungi alla coda', 'Allega immagini e documenti']) {
        const box = (await page.getByLabel(label, { exact: true }).boundingBox())!;
        expect(box.y).toBeGreaterThanOrEqual(size.top);
        expect(box.y + box.height).toBeLessThanOrEqual(size.top + size.visible + 1);
        expect(box.x + box.width).toBeLessThanOrEqual(size.width);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
    }
    await page.screenshot({ path: test.info().outputPath('keyboard-landscape.png') });
    await page.evaluate(() => {
      Object.assign(window.visualViewport!, { scale: 2 });
      window.visualViewport!.dispatchEvent(new Event('resize'));
    });
    await expect
      .poll(() =>
        page.evaluate(() => document.documentElement.style.getPropertyValue('--app-height')),
      )
      .toBe('');
    await expect(input).toHaveValue('Una riga di richiesta\n'.repeat(30));
  } finally {
    await deleteChat(request, chat.id);
  }
});

test('streaming preserves reading position, unread replies and per-chat restoration; returning to bottom resumes following', async ({
  page,
  request,
}) => {
  const chat = await createChat(request, 'Lettura stabile');
  const other = await createChat(request, 'Altra lettura');
  const { receipts } = await historyFixture(page, chat.id);
  try {
    await page.goto(`/?chat=${chat.id}`);
    await expect.poll(() => bottomDistance(page)).toBeLessThan(2);
    await page.locator('.messages').evaluate((el) => {
      el.scrollTop = 500;
    });
    await expect(page.getByRole('button', { name: 'Torna in fondo', exact: true })).toBeVisible();
    const original = await scrollTop(page);
    await request.post(`/api/conversations/${chat.id}/turns`, {
      data: { text: 'Una nuova risposta mentre leggo' },
    });
    await expect(page.getByRole('button', { name: 'Nuova risposta', exact: true })).toBeVisible();
    await expect(page.locator('.message.assistant')).toHaveCount(13);
    const response = (
      await (await request.get(`/api/conversations/${chat.id}`)).json()
    ).messages.at(-1);
    expect(Math.abs((await scrollTop(page)) - original)).toBeLessThan(3);
    expect(receipts).not.toContain(response.id);
    await page.getByRole('button', { name: 'Apri menu', exact: true }).click();
    await page.locator('.chat-link').filter({ hasText: 'Altra lettura' }).click();
    await expect(page.locator('.chat-title')).toHaveText('Altra lettura');
    await page.getByRole('button', { name: 'Apri menu', exact: true }).click();
    await page.locator('.chat-link').filter({ hasText: 'Lettura stabile' }).click();
    await expect(page.locator('.message.assistant')).toHaveCount(13);
    await expect.poll(async () => Math.abs((await scrollTop(page)) - original)).toBeLessThan(3);
    await page.reload();
    await expect(page.locator('.message.assistant')).toHaveCount(13);
    await expect.poll(async () => Math.abs((await scrollTop(page)) - original)).toBeLessThan(3);
    expect(receipts).not.toContain(response.id);
    await page.getByRole('button', { name: /Torna in fondo|Nuova risposta/ }).click();
    await expect.poll(() => bottomDistance(page)).toBeLessThan(2);
    await expect.poll(() => receipts.includes(response.id)).toBe(true);
    await request.post(`/api/conversations/${chat.id}/turns`, {
      data: { text: 'Ora segui la risposta' },
    });
    await expect(page.locator('.message.assistant')).toHaveCount(14);
    await expect.poll(() => bottomDistance(page)).toBeLessThan(2);
    await expect(page.getByRole('button', { name: /Torna in fondo|Nuova risposta/ })).toHaveCount(
      0,
    );
  } finally {
    await deleteChat(request, chat.id);
    await deleteChat(request, other.id);
  }
});

test('search targets override saved positions and dialogs prevent premature read receipts', async ({
  page,
  request,
}) => {
  const chat = await createChat(request, 'Ricerca e lettura');
  const { messages, receipts } = await historyFixture(page, chat.id);
  try {
    await page.goto(`/?chat=${chat.id}&message=${messages[2].id}`);
    await expect(page.locator(`#message-${messages[2].id}`)).toBeInViewport();
    await page.reload();
    await expect(page.locator(`#message-${messages[2].id}`)).toBeInViewport();
    expect(receipts).toHaveLength(0);
    await page.getByRole('button', { name: 'Apri browser della chat', exact: true }).click();
    await page.locator('.messages').evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    // Give the receipt dwell timer time to run while the dialog covers the chat.
    await page.waitForTimeout(650);
    expect(receipts).toHaveLength(0);
    await page.getByRole('button', { name: 'Chiudi browser', exact: true }).click();
    await expect.poll(() => receipts.includes(messages.at(-1)!.id)).toBe(true);
  } finally {
    await deleteChat(request, chat.id);
  }
});
