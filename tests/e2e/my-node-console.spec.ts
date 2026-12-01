import { expect, test } from '@playwright/test';
import { launchApp } from './support/launch';

// My node's console drawer in the real app: ⌃` opens it on My node, a line
// runs through the registry against the replayed radio, and ⌃` closes it again
// with the last result in the bar.

test('My Node: the console opens with ⌃` and runs a command', async () => {
  const { page, close } = await launchApp();
  try {
    await expect(page.getByTestId('owner-name')).toHaveText('egrme.sh Hand');
    await page.getByTestId('owner-name').click();
    const drawer = page.getByTestId('node-console');
    await expect(drawer).toHaveAttribute('data-open', 'false');

    await page.keyboard.press('Control+Backquote');
    await expect(drawer).toHaveAttribute('data-open', 'true');
    const prompt = page.getByRole('combobox', { name: 'Node console command' });
    await expect(prompt).toBeFocused();

    await prompt.fill('get name');
    await prompt.press('Enter');
    await expect(drawer.getByTestId('cli-echo')).toHaveText('get name');
    await expect(drawer.getByText('egrme.sh Hand', { exact: true })).toBeVisible();

    await page.keyboard.press('Control+Backquote');
    await expect(drawer).toHaveAttribute('data-open', 'false');
    await expect(drawer.getByTestId('console-last-result')).toContainText('egrme.sh Hand');
  } finally {
    await close();
  }
});
