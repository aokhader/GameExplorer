import { test, expect } from '@playwright/test';

/**
 * The store-facing compliance surfaces.
 *
 * These exist because both app stores require them and because a build already
 * went to Play testers without any terms at all. They have no in-app traffic
 * driving them, so nothing else would notice if a link rotted or a page stopped
 * building — which is exactly the failure mode worth a test.
 */

test('terms and privacy are reachable from the landing footer', async ({ page }) => {
  await page.goto('/');

  const footer = page.locator('footer');
  for (const href of ['/terms', '/privacy', '/delete-account', '/licenses', '/support']) {
    await expect(footer.locator(`a[href="${href}"]`)).toBeVisible();
  }
});

test('the terms page states the rules the app actually enforces', async ({ page }) => {
  await page.goto('/terms');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Terms of Service');

  // The sections a store reviewer looks for, and the ones the moderation
  // controls in the app depend on being written down.
  for (const heading of ['Fair play', 'Community rules', 'Your account']) {
    await expect(page.getByRole('heading', { name: heading })).toBeVisible();
  }
  await expect(page.locator('a[href="/privacy"]').first()).toBeVisible();
});

test('the privacy policy covers chat, which mobile shipped in August 2026', async ({ page }) => {
  await page.goto('/privacy');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Privacy Policy');

  // Chat is the item the stores' data-safety declarations were filed without.
  // If this wording disappears, the policy and those declarations have drifted.
  await expect(page.getByText(/Online chat and emotes/i)).toBeVisible();
  await expect(page.getByText(/never written to our database/i)).toBeVisible();

  // Retention had never been stated at all before this pass.
  await expect(page.getByRole('heading', { name: /How long/i })).toBeVisible();
});

test('the privacy policy says how data is protected', async ({ page }) => {
  // Google Play requires the policy to describe secure data handling, and it
  // said nothing about it until December 2026.
  await page.goto('/privacy');
  await expect(page.getByRole('heading', { name: 'How we protect it' })).toBeVisible();
  await expect(page.getByText(/encrypted connection/)).toBeVisible();
  // The chat filter reads messages on their way through, so the policy says so.
  await expect(page.getByText(/replaces abusive words with asterisks/)).toBeVisible();
});

test('the support page gives a real way to make contact, without signing in', async ({ page }) => {
  // Apple requires a Support URL that leads to one. The address has to be
  // readable as text too, for anyone with no mail app set up.
  const response = await page.goto('/support');
  expect(response?.status()).toBe(200);
  await expect(page).toHaveURL(/\/support$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Support');

  const email = page.getByRole('main').getByRole('link', { name: 'gameexploreradmin@gmail.com' });
  await expect(email).toBeVisible();
  await expect(email).toHaveAttribute('href', /^mailto:gameexploreradmin@gmail\.com/);

  for (const href of ['/delete-account', '/privacy', '/terms']) {
    await expect(page.getByRole('main').locator(`a[href="${href}"]`)).toBeVisible();
  }
});

test('signup states assent to the terms, and links to both documents', async ({ page }) => {
  await page.goto('/auth/signup');

  const notice = page.getByText(/By creating an account you agree/i);
  await expect(notice).toBeVisible();
  // Assent is meaningless if the documents are not reachable from the notice.
  await expect(page.locator('a[href="/terms"]')).toBeVisible();
  await expect(page.locator('a[href="/privacy"]')).toBeVisible();
});

test('the browser icon is first-party, not the create-next-app default', async ({ page }) => {
  await page.goto('/');

  // The scaffold shipped Vercel's logo at /favicon.ico and it stayed the site's
  // only icon for five months. Both halves matter: the new icon is served, and
  // the old path no longer is.
  const icon = page.locator('link[rel~="icon"]');
  await expect(icon).toHaveAttribute('href', /icon\.svg/);

  const stale = await page.request.get('/favicon.ico');
  expect(stale.status()).toBe(404);
});

test('the licenses page records the puzzle corpus provenance', async ({ page }) => {
  // The repo has been burned once by a dependency whose licence text was
  // missing and whose origin could not be reconstructed. Imported puzzle
  // content gets its dedication named on the page, not just in a data file.
  await page.goto('/licenses');
  await expect(page.getByRole('heading', { name: 'Puzzle content' })).toBeVisible();
  await expect(page.getByText(/Lichess open puzzle database/)).toBeVisible();
  await expect(page.getByText(/CC0 1\.0 Universal/).first()).toBeVisible();
  // …and says plainly which content is first-party, so the two are never
  // conflated by someone reading only this page.
  await expect(page.getByText(/composed or engine-generated for this app/)).toBeVisible();
});

test('the licenses page credits the bundled fonts and icons', async ({ page }) => {
  // Both ship to every visitor (and in the app binary), and the OFL and MIT
  // both ask for their notice to travel with them. Neither was on this page
  // until September 2026, and the fonts were credited nowhere at all.
  await page.goto('/licenses');
  await expect(page.getByRole('heading', { name: 'Fonts' })).toBeVisible();
  for (const family of ['DM Sans', 'Space Grotesk', 'Spectral', 'Nunito Sans']) {
    await expect(page.getByText(new RegExp(family)).first()).toBeVisible();
  }
  await expect(page.getByRole('link', { name: 'SIL Open Font License 1.1' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Phosphor Icons' })).toBeVisible();
});

test('the privacy policy names every processor the apps contact', async ({ page }) => {
  // It is written as "the complete list", so a missing name makes it false. Expo
  // (app updates, contacted on every launch) and Vercel Web Analytics were both
  // missing until September 2026 (security audit v2, GX-33).
  await page.goto('/privacy');
  await expect(page.getByText(/Four companies handle data/)).toBeVisible();
  for (const name of ['Supabase', 'Vercel', 'Render', 'Expo']) {
    await expect(page.locator('li > span.text-fg', { hasText: new RegExp('^' + name + '$') })).toBeVisible();
  }
  await expect(page.getByText(/Vercel Web Analytics/)).toBeVisible();
  // Sign-in is offered through three providers, not only Google.
  await expect(page.getByText(/Google, Facebook or Apple/)).toBeVisible();
});

test('the terms charge training hints to the Practice level, not the online Rating', async ({ page }) => {
  // Since the rating split (a4f009e) hints never touch the online Rating; the
  // terms said they cost "rating points" until September 2026.
  await page.goto('/terms');
  await expect(page.getByText(/training hints already cost you Practice level points/)).toBeVisible();
});
