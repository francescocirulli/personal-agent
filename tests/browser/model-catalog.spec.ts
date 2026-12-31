import { test, expect } from '@playwright/test';

for (const width of [320, 390]) {
  test(`versioned catalog refresh preserves selections at ${width}px`, async ({
    page,
    request,
  }) => {
    const chat = await (
      await request.post('/api/conversations', {
        data: { agent: 'codex', title: 'Catalog refresh' },
      })
    ).json();
    const route = `/api/conversations/${chat.id}`;
    await request.post(route + '/model', { data: { model: 'gpt-6-astra' } });
    let refreshed = false;
    await page.route(`**${route}/models*`, async (intercept) => {
      if (new URL(intercept.request().url()).searchParams.get('refresh') === '1') refreshed = true;
      await intercept.fulfill({
        json: {
          models: refreshed
            ? [
                { id: 'gpt-6.3-astra', name: 'Astra' },
                { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' },
              ]
            : [{ id: 'gpt-6-astra', name: 'Astra' }],
          source: 'Catalogo di test.',
          fetchedAt: '2026-12-31T12:00:00.000Z',
        },
      });
    });
    try {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`/?chat=${chat.id}`);
      await page.locator('.model-picker summary').click();
      const picker = page.locator('.model-picker');
      const select = page.getByRole('combobox', { name: 'Modello della chat', exact: true });
      await expect(select).toHaveValue('gpt-6-astra');
      await expect(select.locator('option[value="gpt-6-astra"]')).toHaveText('Astra (gpt-6-astra)');
      await page.getByRole('button', { name: 'Aggiorna modelli', exact: true }).click();
      await expect(select.locator('option[value="gpt-6.3-astra"]')).toHaveText(
        'Astra (gpt-6.3-astra)',
      );
      await expect(select.locator('option[value="gpt-6.2-sol"]')).toHaveText('GPT-6.2 Sol');
      await expect(select).toHaveValue('gpt-6-astra');
      expect((await (await request.get(route)).json()).model).toBe('gpt-6-astra');
      await expect(picker.getByText(/Catalogo letto:/)).toBeVisible();
      await select.selectOption('gpt-6.3-astra');
      await expect(picker.locator('summary')).toContainText('Astra (gpt-6.3-astra)');
      await expect(select).toBeEnabled();
      expect((await (await request.get(route)).json()).model).toBe('gpt-6.3-astra');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      await page.screenshot({ path: `test-results/model-catalog-${width}.png`, fullPage: true });
      await page.reload();
      await page.locator('.model-picker summary').click();
      await expect(select).toHaveValue('gpt-6.3-astra');
    } finally {
      await request.post(route + '/delete', { data: {} });
    }
  });
}

test('catalog errors remain retryable and opening the picker fetches new data', async ({
  page,
  request,
}) => {
  const chat = await (
    await request.post('/api/conversations', {
      data: { agent: 'codex', title: 'Catalog errors' },
    })
  ).json();
  const route = `/api/conversations/${chat.id}`;
  let fail = false;
  let stale = false;
  let reads = 0;
  await page.route(`**${route}/models*`, async (intercept) => {
    reads++;
    if (fail) return intercept.fulfill({ status: 503, json: { error: 'Unavailable' } });
    await intercept.fulfill({
      json: {
        models: [{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' }],
        fetchedAt: null,
        stale,
        source: stale
          ? 'Aggiornamento non riuscito: catalogo salvato, potrebbe non includere le ultime versioni.'
          : 'Catalogo di test.',
      },
    });
  });
  try {
    await page.goto(`/?chat=${chat.id}`);
    await page.locator('.model-picker summary').click();
    const refresh = page.getByRole('button', { name: 'Aggiorna modelli', exact: true });
    await expect(refresh).toBeEnabled();
    const readsBefore = reads;
    fail = true;
    await refresh.click();
    await expect(page.getByRole('alert')).toContainText('Catalogo non disponibile');
    await expect(refresh).toBeEnabled();
    await expect(page.locator('option[value="gpt-6.3-astra"]')).toHaveCount(1);
    fail = false;
    stale = true;
    await refresh.click();
    await expect(page.getByText(/Aggiornamento non riuscito: catalogo salvato/)).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await page.locator('.model-picker summary').click();
    stale = false;
    await page.locator('.model-picker summary').click();
    await expect(page.getByText(/Catalogo di test/)).toBeVisible();
    expect(reads).toBeGreaterThan(readsBefore + 2);
  } finally {
    await request.post(route + '/delete', { data: {} });
  }
});

test('Claude refresh updates the alias version and keeps a pinned choice across reloads', async ({
  page,
  request,
}) => {
  const chat = await (
    await request.post('/api/conversations', {
      data: { agent: 'claude', title: 'Versioni Claude' },
    })
  ).json();
  const route = `/api/conversations/${chat.id}`;
  try {
    await request.post(route + '/model', { data: { model: 'opus' } });
    let next = false;
    await page.route(`**${route}/models*`, async (intercept) => {
      if (new URL(intercept.request().url()).searchParams.get('refresh') === '1') next = true;
      const name = next ? 'Opus 5.6' : 'Opus 5.5';
      const id = next ? 'claude-opus-5-6' : 'claude-opus-5-5';
      await intercept.fulfill({
        json: {
          models: [
            { id: 'opus', name },
            { id, name, pinned: true },
          ],
          defaultModel: id,
          source: 'Catalogo Claude Code.',
        },
      });
    });
    await page.setViewportSize({ width: 320, height: 780 });
    await page.goto(`/?chat=${chat.id}`);
    const summary = page.locator('.model-picker summary');
    await expect(summary).toContainText('Opus 5.5 (opus)');
    await summary.click();
    const select = page.getByLabel('Modello della chat');
    await page.getByRole('button', { name: 'Aggiorna modelli' }).click();
    await expect(summary).toContainText('Opus 5.6 (opus)');
    await expect(select).toHaveValue('opus');
    await expect(select.locator('optgroup[label="Versioni fisse"] option')).toHaveText(
      'Opus 5.6 (claude-opus-5-6)',
    );
    await select.selectOption('claude-opus-5-6');
    await expect(summary).toContainText('Opus 5.6 (claude-opus-5-6)');
    expect((await (await request.get(route)).json()).model).toBe('claude-opus-5-6');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    next = false;
    await page.reload();
    await summary.click();
    await expect(select.locator('option[value="opus"]')).toHaveText('Opus 5.5 (opus)');
    await expect(select).toHaveValue('claude-opus-5-6');
  } finally {
    await request.post(route + '/delete', { data: {} });
  }
});
