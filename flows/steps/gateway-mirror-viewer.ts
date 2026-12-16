import type { Page } from 'playwright-core';

const TEST_USER = process.env.TEST_USER ?? 'demo';
const TEST_PASSWORD = process.env.TEST_PASSWORD ?? 'changeme';

const SETTINGS_KEY = 'axn-term:settings';

/**
 * Browser viewer through the gateway: log into the remote-only shell and
 * verify the mirrored desktop session attaches and paints. The desktop
 * side is the real app, signed in + publishing by the preceding
 * remoteSignIn/remoteApprove/remoteAuthAwait/remotePublish steps.
 */
export default async function gatewayMirrorViewer(page: Page, baseUrl: string) {
  const appHost = new URL(baseUrl).host;

  // Same as login.ts: xterm's default canvas/WebGL renderers paint no DOM —
  // force the DOM renderer so .xterm-rows is readable below.
  await page.context().addInitScript(
    ([host, key]) => {
      if (location.host !== host) return;
      let stored: Record<string, unknown> = {};
      try {
        stored = JSON.parse(localStorage.getItem(key) ?? '{}') ?? {};
      } catch {
        // corrupt blob — overwrite
      }
      localStorage.setItem(key, JSON.stringify({ ...stored, terminalRenderer: 'dom' }));
    },
    [appHost, SETTINGS_KEY] as const,
  );

  await page.goto(baseUrl, { waitUntil: 'networkidle' });

  const loginButton = page.locator('button:has-text("Log in with Keycloak")');
  if (await loginButton.isVisible().catch(() => false)) {
    await loginButton.click();
    await page.waitForURL(/\/realms\//, { timeout: 15000 });
    await page.locator('input[name="username"]').fill(TEST_USER);
    await page.locator('input[name="password"]').fill(TEST_PASSWORD);
    await page.locator('#kc-login').click();
    await page.waitForURL((url) => url.host === appHost, { timeout: 15000 });
  }

  // Discovery attaches the single owned session; the mirrored terminal
  // must paint the publisher's live buffer (the rolling tail).
  const rows = page.locator('.xterm-rows').first();
  try {
    await rows.waitFor({ state: 'visible', timeout: 90000 });
  } catch (err) {
    await page.screenshot({ path: '/tmp/gateway-mirror-debug.png', fullPage: true });
    throw new Error(
      `mirrored terminal never mounted; url=${page.url()} body:\n${(await page.locator('body').innerText()).slice(0, 800)}\ncause: ${err}`,
    );
  }
  const deadline = Date.now() + 60000;
  let text = '';
  while (Date.now() < deadline) {
    text = await rows.innerText().catch(() => '');
    if (text.trim().length > 0) break;
    await page.waitForTimeout(500);
  }
  if (!text.trim()) {
    await page.screenshot({ path: '/tmp/gateway-mirror-debug.png', fullPage: true });
    throw new Error(
      `mirrored terminal stayed empty; body:\n${(await page.locator('body').innerText()).slice(0, 600)}`,
    );
  }
  return `browser viewer attached through the gateway — terminal painted ${text.trim().length} chars`;
}
