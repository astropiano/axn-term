import type { Page } from 'playwright-core';

const TEST_USER = process.env.TEST_USER ?? 'demo';
const TEST_PASSWORD = process.env.TEST_PASSWORD ?? 'changeme';

const SETTINGS_KEY = 'axn-term:settings';
const PLUGINS_KEY = 'axn-term:plugins.yaml';

/**
 * Text of the visible terminal. xterm's default WebGL/canvas renderers paint
 * into a <canvas>, so the DOM renderer (forced below) is what makes the rows
 * readable here.
 */
function terminalText(page: Page): Promise<string> {
  return page
    .locator('.xterm-rows')
    .first()
    .innerText()
    .catch(() => '');
}

export default async function login(page: Page, baseUrl: string) {
  const appHost = new URL(baseUrl).host;

  // Force xterm's DOM renderer and a fixed UI language before the app loads:
  // merge into the stored settings on the app origin only (the init script
  // also runs on the Keycloak pages). Pinning `language: 'en'` keeps
  // data-tip/text selectors deterministic regardless of the host OS locale.
  await page.context().addInitScript(
    ([host, key, pluginsKey]) => {
      if (location.host !== host) return;
      let stored: Record<string, unknown> = {};
      try {
        stored = JSON.parse(localStorage.getItem(key) ?? '{}') ?? {};
      } catch {
        // corrupt blob — overwrite
      }
      localStorage.setItem(
        key,
        JSON.stringify({ ...stored, terminalRenderer: 'dom', language: 'en' }),
      );
      // Flows exercise the opt-in devin plugin (axn-devin-resume). Seed
      // plugins.yaml only when absent so existing flow state survives.
      if (!localStorage.getItem(pluginsKey)) {
        localStorage.setItem(pluginsKey, 'devin:\n  enabled: true\n');
      }
    },
    [appHost, SETTINGS_KEY, PLUGINS_KEY] as const,
  );

  await page.goto(baseUrl, { waitUntil: 'networkidle' });

  const loginButton = page.locator('button:has-text("Log in with Keycloak")');
  const needsLogin = await loginButton.isVisible().catch(() => false);

  if (needsLogin) {
    await loginButton.click();

    // Keycloak lives under /auth (single origin) or on its own host — the
    // realm path is common to both.
    await page.waitForURL(/\/realms\//, { timeout: 15000 });

    await page.locator('input[name="username"]').fill(TEST_USER);
    await page.locator('input[name="password"]').fill(TEST_PASSWORD);
    // Keycloak 26: <button id="kc-login" type="submit">Sign In</button>
    await page.locator('#kc-login').click();

    await page.waitForURL((url) => url.host === appHost, { timeout: 15000 });
  }

  // Two deployments land differently after sign-in:
  //  - cloud (hosted sessions): the shell UI with a workspace sidebar
  //  - remote-only (AXN_REMOTE_ONLY): the "no desktop is publishing"
  //    waiting screen — cloud is disabled server-side, so a shell can
  //    never appear here.
  // Locale-free landing signals: a mounted xterm (cloud session or an
  // attached mirror painted), or the remote-only waiting UI —
  // RemoteStatusView's role=status overlay / the remote-status line's
  // pulsing dot. All visible strings are translated; never select on text.
  const landed = page.locator('.xterm, div[role="status"], span[class*="animate-ping"]');
  const waiting = page.locator('div[role="status"], span[class*="animate-ping"]');
  try {
    await landed.first().waitFor({ state: 'visible', timeout: 15000 });
  } catch (e) {
    await page.screenshot({ path: '/tmp/login-debug.png', fullPage: true });
    console.log('DEBUG landed at:', page.url());
    console.log('DEBUG title:', await page.title());
    console.log('DEBUG body:', (await page.locator('body').innerText()).slice(0, 500));
    throw e;
  }
  if (await waiting.first().isVisible().catch(() => false)) {
    return 'Shell login verified — remote-only deployment, waiting screen shown';
  }
  // A cloud shell mounts the terminal; the ~$ prompt confirms the session
  // host is up (spawned on first connect — allow for a cold start).
  const deadline = Date.now() + 60000;
  let text = '';
  while (Date.now() < deadline) {
    text = await terminalText(page);
    if (text.includes('~$')) break;
    await page.waitForTimeout(250);
  }
  if (!text.includes('~$')) {
    throw new Error(`Shell prompt was not rendered. Terminal text:\n${text.slice(0, 500)}`);
  }

  return 'Shell login and WebSocket connection verified';
}
