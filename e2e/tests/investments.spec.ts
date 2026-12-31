import { test, expect, open, isoDay, typeAmount } from './fixtures';

test.describe('investments', () => {
  test('records a buy trade, updates manual price, and tracks cash vs holdings', async ({
    page,
    api,
  }) => {
    const brokerage = await api.createAccount('Fidelity Brokerage', 1_000_000, 'investment');
    await open(page, `/accounts/${brokerage.id}`);

    // Investment accounts do not show Update value (use trades/prices instead)
    await expect(page.getByRole('button', { name: /Update value/i })).toHaveCount(0);

    await page.getByRole('button', { name: 'Trade' }).click();
    const dialog = page.getByRole('dialog', { name: 'Record Trade' });
    await dialog.getByRole('textbox', { name: 'Ticker symbol' }).fill('AAPL');
    await dialog.getByRole('textbox', { name: 'Shares / Quantity' }).fill('10');
    await typeAmount(dialog.getByRole('textbox', { name: 'Price per share' }), '150');
    await dialog.getByRole('button', { name: 'Record Buy' }).click();
    await expect(dialog).toBeHidden();

    // Cash = $10,000 - $1,500 = $8,500; Holdings = $1,500; Total = $10,000
    await expect(page.getByText('Holdings (1)')).toBeVisible();
    await expect(page.getByText('AAPL', { exact: true }).first()).toBeVisible();

    const accounts = await api.accounts();
    const updated = accounts.find((a) => a.id === brokerage.id) as unknown as {
      cashBalance: number;
      holdingsValue: number;
      balance: number;
    };
    expect(updated.cashBalance).toBe(850_000);
    expect(updated.holdingsValue).toBe(150_000);
    expect(updated.balance).toBe(1_000_000);

    // Update manual price for AAPL to $180 -> Holdings = $1,800
    await page.getByTitle(/click to update/i).click();
    const priceDialog = page.getByRole('dialog', { name: 'Update AAPL Price' });
    await typeAmount(priceDialog.getByRole('textbox', { name: 'Price per share' }), '180');
    await priceDialog.getByRole('button', { name: 'Save' }).click();
    await expect(priceDialog).toBeHidden();

    await expect
      .poll(async () => {
        const list = await api.accounts();
        return (list.find((a) => a.id === brokerage.id) as unknown as { holdingsValue: number })
          .holdingsValue;
      })
      .toBe(180_000);
  });

  test('links an existing transaction to a trade and confirms before changing account type', async ({
    page,
    api,
  }) => {
    const brokerage = await api.createAccount('Schwab IRA', 500_000, 'investment');
    await api.createTransaction({
      accountId: brokerage.id,
      date: isoDay(),
      amount: -200_000,
      payeeName: 'VTI Purchase',
    });

    await open(page, `/accounts/${brokerage.id}`);
    await page.getByText('VTI Purchase').click();

    const panel = page.getByRole('complementary', { name: 'Transaction details' });
    await panel.getByRole('button', { name: 'Link to stock trade' }).click();

    const dialog = page.getByRole('dialog', { name: 'Link to Stock Trade' });
    await dialog.getByRole('textbox', { name: 'Ticker symbol' }).fill('VTI');
    await dialog.getByRole('textbox', { name: 'Shares / Quantity' }).fill('8');
    await typeAmount(dialog.getByRole('textbox', { name: 'Price per share' }), '250');
    await dialog.getByRole('button', { name: 'Link Trade' }).click();
    await expect(dialog).toBeHidden();

    await expect(page.getByText('Holdings (1)')).toBeVisible();

    // Attempting to change account type away from investment asks for confirmation
    await page.getByRole('button', { name: 'Edit' }).click();
    const editDialog = page.getByRole('dialog', { name: 'Edit Account' });
    await editDialog.getByRole('combobox', { name: 'Account type' }).selectOption('checking');
    await editDialog.getByRole('button', { name: 'Save' }).click();

    const confirmDialog = page.getByRole('dialog', { name: 'Change Account Type?' });
    await expect(confirmDialog).toBeVisible();
    await confirmDialog.getByRole('button', { name: 'Change Type' }).click();
    await expect(editDialog).toBeHidden();
    await expect(page.getByText('Holdings (1)')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Trade' })).toHaveCount(0);

    await expect
      .poll(async () => {
        const list = await api.accounts();
        return list.find((a) => a.id === brokerage.id) as unknown as {
          type: string;
          holdingsValue: number;
        };
      })
      .toMatchObject({ type: 'checking', holdingsValue: 0 });
  });

  test('toggles EOD price settings in Settings -> Investments', async ({ page, api }) => {
    await api.createAccount('Checking', 100_000);
    await open(page, '/settings');
    await page.getByRole('button', { name: 'Investments' }).click();

    const toggle = page.getByRole('checkbox', {
      name: /Automatically fetch end-of-day ticker prices/i,
    });
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    await expect(toggle).toBeChecked();

    await page.reload();
    await page.getByRole('button', { name: 'Investments' }).click();
    await expect(
      page.getByRole('checkbox', { name: /Automatically fetch end-of-day ticker prices/i }),
    ).toBeChecked();
  });
});
