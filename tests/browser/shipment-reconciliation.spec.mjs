import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';

const PROJECT_ID = 'demo-casaio-rules';
const APP_ORIGIN = 'http://127.0.0.1:3010';
const AUTH_ORIGIN = 'http://127.0.0.1:9099';
const FIRESTORE_ORIGIN = 'http://127.0.0.1:18080';
const STORAGE_ORIGIN = 'http://127.0.0.1:9199';
const IDENTITY_API = `${AUTH_ORIGIN}/identitytoolkit.googleapis.com/v1`;
const FIRESTORE_API = `${FIRESTORE_ORIGIN}/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
const DEMO_API_KEY = 'demo-api-key';
const TERMS_VERSION = '2026-12-02';
const PRIVACY_VERSION = '2026-12-02';
const allowedOrigins = new Set([
  APP_ORIGIN,
  'ws://127.0.0.1:3010',
  AUTH_ORIGIN,
  FIRESTORE_ORIGIN,
  'ws://127.0.0.1:19150',
  STORAGE_ORIGIN,
]);
const ownedFirestorePaths = new Set();
const createdAccounts = [];

let fixture;

function assertEmulatorEnvironment() {
  const expected = {
    NEXT_PUBLIC_CASAIO_FIREBASE_EMULATORS: 'true',
    FIREBASE_PROJECT_ID: PROJECT_ID,
    NEXT_PUBLIC_FIREBASE_PROJECT_ID: PROJECT_ID,
    GCLOUD_PROJECT: PROJECT_ID,
    GOOGLE_CLOUD_PROJECT: PROJECT_ID,
    FIRESTORE_EMULATOR_HOST: '127.0.0.1:18080',
    FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
    FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199',
    STORAGE_EMULATOR_HOST: 'http://127.0.0.1:9199',
  };
  for (const [name, value] of Object.entries(expected)) {
    assert.equal(process.env[name], value, `test process must use the explicit local setting for ${name}`);
  }
  for (const name of [
    'GOOGLE_APPLICATION_CREDENTIALS', 'FIREBASE_CONFIG', 'FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY',
    'FIREBASE_SERVICE_ACCOUNT', 'FIREBASE_SERVICE_ACCOUNT_KEY', 'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET',
    'RAZORPAY_WEBHOOK_SECRET', 'RAZORPAY_LIVE_KEY_ID', 'RAZORPAY_LIVE_KEY_SECRET',
    'RAZORPAY_LIVE_WEBHOOK_SECRET',
  ]) {
    assert.equal(process.env[name], '', `test process must clear ${name}`);
  }
  for (const name of ['SHIPROCKET_RATE_LOOKUPS_ENABLED', 'SHIPROCKET_OPERATIONS_ENABLED']) {
    assert.notEqual(process.env[name], 'true', `test process must not enable ${name}`);
  }
}

async function emulatorJson(url, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(8000) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Local emulator request failed with HTTP ${response.status}.`);
  return body;
}

async function createSyntheticAccount(role, suffix) {
  const account = {
    email: `shipment-browser-${suffix}-${role}@example.test`,
    password: `CasaioLocal-${randomUUID()}-A9!`,
    uid: undefined,
    idToken: undefined,
  };
  createdAccounts.push(account);

  const signup = await emulatorJson(`${IDENTITY_API}/accounts:signUp?key=${DEMO_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: account.email, password: account.password, returnSecureToken: true }),
  });
  account.uid = signup.localId;
  account.idToken = signup.idToken;

  await emulatorJson(`${IDENTITY_API}/accounts:sendOobCode?key=${DEMO_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestType: 'VERIFY_EMAIL', idToken: signup.idToken }),
  });
  const oobCodes = await emulatorJson(`${AUTH_ORIGIN}/emulator/v1/projects/${PROJECT_ID}/oobCodes`);
  const verificationCode = oobCodes.oobCodes?.find((entry) =>
    entry.email === account.email && entry.requestType === 'VERIFY_EMAIL',
  )?.oobCode;
  if (typeof verificationCode !== 'string') throw new Error('Auth Emulator did not produce a synthetic verification code.');
  await emulatorJson(`${IDENTITY_API}/accounts:update?key=${DEMO_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ oobCode: verificationCode }),
  });

  const signedIn = await emulatorJson(`${IDENTITY_API}/accounts:signInWithPassword?key=${DEMO_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: account.email, password: account.password, returnSecureToken: true }),
  });
  account.idToken = signedIn.idToken;
  return account;
}

function firestoreValue(value) {
  if (value === null) return { nullValue: 'NULL_VALUE' };
  if (value instanceof Date) return { timestampValue: value.toISOString() };
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (Number.isSafeInteger(value)) return { integerValue: String(value) };
  if (typeof value === 'number') return { doubleValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(firestoreValue) } };
  if (typeof value === 'object') {
    return { mapValue: { fields: Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, firestoreValue(entry)])) } };
  }
  throw new Error('Unsupported synthetic Firestore fixture value.');
}

async function writeOwnedDocument(path, value) {
  const response = await fetch(`${FIRESTORE_API}/${path}`, {
    method: 'PATCH',
    // Emulator-only owner token bypasses rules for isolated synthetic fixtures.
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner' },
    body: JSON.stringify({ fields: Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, firestoreValue(entry)])) }),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`Local Firestore fixture write failed with HTTP ${response.status}.`);
  ownedFirestorePaths.add(path);
}

async function deleteOwnedDocument(path) {
  const response = await fetch(`${FIRESTORE_API}/${path}`, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer owner' },
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok && response.status !== 404) {
    throw new Error(`Local Firestore fixture cleanup failed with HTTP ${response.status}.`);
  }
}

async function signInThroughBrowser(page, account) {
  await page.goto('/login');
  await page.getByLabel('Email Address').fill(account.email);
  await page.getByLabel('Password').fill(account.password);
  const sessionResponse = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/auth/session' && response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Sign In' }).click();
  expect((await sessionResponse).status()).toBe(200);
}

function monitorBrowser(page) {
  const diagnostics = { unexpectedOrigins: new Set(), pageErrors: 0 };
  page.on('pageerror', () => diagnostics.pageErrors++);
  page.on('request', (request) => {
    const origin = new URL(request.url()).origin;
    if (!allowedOrigins.has(origin)) diagnostics.unexpectedOrigins.add(origin);
  });
  page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.protocol === 'data:' || url.protocol === 'blob:' || allowedOrigins.has(url.origin)) {
      await route.continue();
      return;
    }
    diagnostics.unexpectedOrigins.add(url.origin);
    await route.abort('blockedbyclient');
  });
  return diagnostics;
}

function makeShipment(id, orderNumber, adminUid) {
  const updatedAt = '2026-12-05T09:00:00.000Z';
  return {
    id,
    orderId: `missing-order-${id}`,
    orderNumber,
    itemIds: [],
    itemPackageSnapshots: [],
    supplierId: 'shipment-browser-synthetic-supplier',
    parcels: [],
    pickupLocationName: 'Synthetic pickup mapping',
    pickupLocationId: 'synthetic-pickup',
    status: 'delivery_review_required',
    awbNumber: `TEST-AWB-${id.slice(-6)}`,
    courierName: 'Synthetic Carrier',
    latestProviderEventAt: '2026-12-05T08:55:00.000Z',
    latestProviderStatusId: 7,
    reconciliationRequired: true,
    createdAt: updatedAt,
    updatedAt,
    createdBy: adminUid,
  };
}

async function cleanup() {
  const failures = [];
  for (const path of [...ownedFirestorePaths].reverse()) {
    try {
      await deleteOwnedDocument(path);
    } catch {
      failures.push(`Firestore fixture path: ${path}`);
    }
  }
  for (const account of createdAccounts) {
    if (!account.idToken) continue;
    try {
      await emulatorJson(`${IDENTITY_API}/accounts:delete?key=${DEMO_API_KEY}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: account.idToken }),
      });
    } catch {
      failures.push(`Auth fixture account: ${account.uid || 'creation-incomplete'}`);
    }
  }
  if (failures.length) throw new AggregateError(failures.map((entry) => new Error(entry)), 'Synthetic browser fixture cleanup failed.');
}

test.beforeAll(async () => {
  assertEmulatorEnvironment();
  const suffix = randomUUID().replaceAll('-', '');
  const admin = await createSyntheticAccount('admin', suffix);
  const customer = await createSyntheticAccount('customer', suffix);
  const now = new Date().toISOString();
  const shipmentCases = Object.fromEntries(['warning', 'success', 'stale', 'failure', 'duplicate'].map((scenario) => {
    const id = `ship_${suffix}_${scenario}`;
    return [scenario, makeShipment(id, `QA-SHIP-${scenario}-${suffix.slice(0, 8)}`, admin.uid)];
  }));

  await writeOwnedDocument(`users/${admin.uid}`, {
    uid: admin.uid, email: admin.email, displayName: 'Synthetic Shipment Admin', role: 'admin', status: 'active',
  });
  await writeOwnedDocument(`users/${customer.uid}`, {
    uid: customer.uid, email: customer.email, displayName: 'Synthetic Shipment Customer', role: 'customer', status: 'active',
  });
  await writeOwnedDocument(`policyAcceptances/${admin.uid}__terms-${TERMS_VERSION}__privacy-${PRIVACY_VERSION}`, {
    uid: admin.uid, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION, acceptedAt: new Date(now), method: 'email_password',
  });
  await writeOwnedDocument(`policyAcceptances/${customer.uid}__terms-${TERMS_VERSION}__privacy-${PRIVACY_VERSION}`, {
    uid: customer.uid, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION, acceptedAt: new Date(now), method: 'email_password',
  });
  for (const shipment of Object.values(shipmentCases)) {
    await writeOwnedDocument(`shipments/${shipment.id}`, shipment);
  }
  fixture = { admin, customer, shipmentCases };
});

test.afterAll(async () => cleanup());

test.describe('Admin shipment reconciliation', () => {
  test.beforeEach(async ({ page }) => {
    const diagnostics = monitorBrowser(page);
    page.__reconciliationDiagnostics = diagnostics;
    await signInThroughBrowser(page, fixture.admin);
    await page.goto('/admin/shipments');
    await expect(page.getByRole('heading', { name: 'Supplier shipments, parcels and tracking' })).toBeVisible();
  });

  test('shows the reconciliation warning and requires a reason in the confirmation dialog', async ({ page }) => {
    const shipment = fixture.shipmentCases.warning;
    const row = page.locator('li').filter({ hasText: shipment.orderNumber });
    const warning = row.getByRole('alert', { name: 'Shipment reconciliation required' });
    await expect(warning).toBeVisible();
    await expect(warning).toContainText('delivery_review_required');
    await expect(warning).toContainText(shipment.awbNumber);
    await expect(warning).toContainText('Synthetic Carrier');
    await expect(warning.getByRole('button', { name: 'Resolve Reconciliation' })).toBeEnabled();

    await warning.getByRole('button', { name: 'Resolve Reconciliation' }).click();
    const dialog = page.getByRole('dialog', { name: 'Resolve shipment reconciliation' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('delivery_review_required');
    await expect(dialog).toContainText(shipment.awbNumber);
    await expect(dialog).toContainText('Synthetic Carrier');
    await expect(dialog).toContainText(shipment.latestProviderEventAt);

    const confirm = dialog.getByRole('button', { name: /Confirm resolution|Resolving/ });
    await expect(confirm).toBeDisabled();
    let postCount = 0;
    page.on('request', (request) => {
      if (request.url().includes(`/api/admin/shipments/${shipment.id}/reconcile`) && request.method() === 'POST') postCount++;
    });
    await confirm.evaluate((element) => { element.click(); });
    expect(postCount).toBe(0);

    await dialog.getByLabel('Resolution reason (required)').fill('Reviewed the carrier correction against order evidence.');
    await expect(confirm).toBeEnabled();
    expect(postCount).toBe(0);
    const diagnostics = page.__reconciliationDiagnostics;
    expect([...diagnostics.unexpectedOrigins]).toEqual([]);
    expect(diagnostics.pageErrors).toBe(0);
  });

  test('resolves through the authorized API, refreshes the shipment and reloads audit history', async ({ page }) => {
    const shipment = fixture.shipmentCases.success;
    const row = page.locator('li').filter({ hasText: shipment.orderNumber });
    const warning = row.getByRole('alert', { name: 'Shipment reconciliation required' });
    await expect(warning).toBeVisible();
    await warning.getByRole('button', { name: 'Resolve Reconciliation' }).click();
    const dialog = page.getByRole('dialog', { name: 'Resolve shipment reconciliation' });
    const reason = 'Reviewed delivery correction against order evidence.';
    await dialog.getByLabel('Resolution reason (required)').fill(reason);

    let interceptedBody;
    let interceptedCount = 0;
    let releaseRequest;
    let requestSeen;
    const requestGate = new Promise((resolve) => { releaseRequest = resolve; });
    const firstRequest = new Promise((resolve) => { requestSeen = resolve; });
    await page.route(`**/api/admin/shipments/${shipment.id}/reconcile`, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      interceptedCount++;
      interceptedBody = route.request().postDataJSON();
      requestSeen();
      await requestGate;
      await route.continue();
    });

    const responsePromise = page.waitForResponse((response) =>
      new URL(response.url()).pathname === `/api/admin/shipments/${shipment.id}/reconcile`,
    );
    const confirm = dialog.getByRole('button', { name: /Confirm resolution|Resolving/ });
    await confirm.click();
    await firstRequest;
    await expect(confirm).toBeDisabled();
    await expect(page.getByText('The server confirmed that reconciliation was resolved.')).toHaveCount(0);
    await confirm.evaluate((element) => { element.click(); element.click(); });
    expect(interceptedCount).toBe(1);
    expect(interceptedBody).toEqual({ reason, expectedUpdatedAt: shipment.updatedAt });

    releaseRequest();
    const response = await responsePromise;
    expect(response.status()).toBe(200);
    expect(await response.json()).toEqual({ reconciliationRequired: false });
    await expect(page.getByText('The server confirmed that reconciliation was resolved.')).toBeVisible();
    await expect(row.getByRole('alert', { name: 'Shipment reconciliation required' })).toHaveCount(0);

    await expect(page.getByRole('heading', { name: 'Shipment event and measurement history' })).toBeVisible();
    await expect(page.getByText(`Resolution reason: ${reason}`)).toBeVisible();
    await expect(page.getByText(`Previous shipment status: ${shipment.status}`)).toBeVisible();
    await expect(page.getByText(new RegExp(`Reconciliation resolved at .* by admin ${fixture.admin.uid}\\.`))).toBeVisible();

    await page.reload();
    const refreshedRow = page.locator('li').filter({ hasText: shipment.orderNumber });
    await expect(refreshedRow.getByRole('alert', { name: 'Shipment reconciliation required' })).toHaveCount(0);
    await refreshedRow.getByRole('button', { name: 'View shipment and measurement history' }).click();
    await expect(page.getByText(`Resolution reason: ${reason}`)).toBeVisible();
    await expect(page.getByText(`Previous shipment status: ${shipment.status}`)).toBeVisible();
    await expect(page.getByText(new RegExp(`Reconciliation resolved at .* by admin ${fixture.admin.uid}\\.`))).toBeVisible();

    const diagnostics = page.__reconciliationDiagnostics;
    expect([...diagnostics.unexpectedOrigins]).toEqual([]);
    expect(diagnostics.pageErrors).toBe(0);
  });

  test('stale updatedAt closes the dialog, refreshes the shipment and requires review', async ({ page }) => {
    const shipment = fixture.shipmentCases.stale;
    const row = page.locator('li').filter({ hasText: shipment.orderNumber });
    await expect(row.getByRole('alert', { name: 'Shipment reconciliation required' }))
      .toContainText('Current status: delivery_review_required');
    const initialShipmentReads = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/admin/shipments' && request.method() === 'GET') initialShipmentReads.push(request);
    });

    const changed = { ...shipment, status: 'cancelled', updatedAt: '2026-12-05T09:01:00.000Z' };
    await writeOwnedDocument(`shipments/${shipment.id}`, changed);
    await row.getByRole('button', { name: 'Resolve Reconciliation' }).click();
    const dialog = page.getByRole('dialog', { name: 'Resolve shipment reconciliation' });
    await dialog.getByLabel('Resolution reason (required)').fill('Reviewed the carrier correction after refresh.');
    await dialog.getByRole('button', { name: 'Confirm resolution' }).click();

    await expect(dialog).toHaveCount(0);
    await expect(row.getByRole('alert', { name: 'Shipment reconciliation required' })).toContainText('Current status: cancelled');
    await expect(page.getByText(/Latest status: cancelled.*Review the refreshed tracking details/)).toBeVisible();
    await expect(page.getByText('The server confirmed that reconciliation was resolved.')).toHaveCount(0);
    expect(initialShipmentReads.length).toBeGreaterThanOrEqual(1);
    const historyResponse = await page.request.get(`/api/admin/shipments/${shipment.id}/events`);
    expect(historyResponse.status()).toBe(200);
    expect((await historyResponse.json()).history).toHaveLength(0);
  });

  test('server failure preserves the warning and allows a safe retry', async ({ page }) => {
    const shipment = fixture.shipmentCases.failure;
    const row = page.locator('li').filter({ hasText: shipment.orderNumber });
    await row.getByRole('button', { name: 'Resolve Reconciliation' }).click();
    const dialog = page.getByRole('dialog', { name: 'Resolve shipment reconciliation' });
    await dialog.getByLabel('Resolution reason (required)').fill('Reviewed the carrier correction before retry.');
    let requestCount = 0;
    await page.route(`**/api/admin/shipments/${shipment.id}/reconcile`, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      requestCount++;
      if (requestCount === 1) {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Shipment reconciliation could not be recorded' }),
        });
        return;
      }
      await route.continue();
    });

    await dialog.getByRole('button', { name: 'Confirm resolution' }).click();
    await expect(dialog.getByRole('alert')).toContainText('Shipment reconciliation could not be recorded');
    await expect(row.getByRole('alert', { name: 'Shipment reconciliation required' })).toBeVisible();
    await expect(page.getByText('The server confirmed that reconciliation was resolved.')).toHaveCount(0);
    const retry = dialog.getByRole('button', { name: 'Confirm resolution' });
    await expect(retry).toBeEnabled();
    await retry.click();
    await expect(page.getByText('The server confirmed that reconciliation was resolved.')).toBeVisible({ timeout: 15000 });
    await expect(row.getByRole('alert', { name: 'Shipment reconciliation required' })).toHaveCount(0);
    expect(requestCount).toBe(2);
  });

  test('a slow request disables confirmation and allows only one reconciliation POST', async ({ page }) => {
    const shipment = fixture.shipmentCases.duplicate;
    const row = page.locator('li').filter({ hasText: shipment.orderNumber });
    await row.getByRole('button', { name: 'Resolve Reconciliation' }).click();
    const dialog = page.getByRole('dialog', { name: 'Resolve shipment reconciliation' });
    await dialog.getByLabel('Resolution reason (required)').fill('Reviewed the carrier correction during concurrency test.');

    let requestCount = 0;
    let releaseResponse;
    let signalRequest;
    const responseGate = new Promise((resolve) => { releaseResponse = resolve; });
    const requestSeen = new Promise((resolve) => { signalRequest = resolve; });
    await page.route(`**/api/admin/shipments/${shipment.id}/reconcile`, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      requestCount++;
      signalRequest();
      await responseGate;
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Synthetic slow request completed without changing the shipment.' }),
      });
    });

    const confirm = dialog.getByRole('button', { name: /Confirm resolution|Resolving/ });
    await confirm.click();
    await requestSeen;
    await expect(confirm).toBeDisabled();
    await confirm.evaluate((element) => { element.click(); element.click(); });
    expect(requestCount).toBe(1);
    releaseResponse();
    await expect(dialog.getByRole('alert')).toContainText('Synthetic slow request completed');
    await expect(row.getByRole('alert', { name: 'Shipment reconciliation required' })).toBeVisible();
  });
});

test('unauthenticated and customer users cannot access shipment reconciliation', async ({ browser, page }) => {
  const anonymousResponse = await page.request.post(`${APP_ORIGIN}/api/admin/shipments/anonymous-reconciliation/reconcile`, {
    data: { reason: 'Unauthenticated attempt must fail.', expectedUpdatedAt: '2026-12-05T09:00:00.000Z' },
  });
  expect(anonymousResponse.status()).toBe(403);
  await page.goto('/admin/shipments');
  await expect(page).toHaveURL(/\/login\?redirect=/);

  const customerContext = await browser.newContext();
  const customerPage = await customerContext.newPage();
  const diagnostics = monitorBrowser(customerPage);
  try {
    await signInThroughBrowser(customerPage, fixture.customer);
    await customerPage.goto('/admin/shipments');
    await expect(customerPage.getByRole('heading', { name: 'Admin Privilege Required' })).toBeVisible();
    const customerResponse = await customerPage.evaluate(async ({ shipmentId, updatedAt }) => {
      const response = await fetch(`/api/admin/shipments/${shipmentId}/reconcile`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'Customer attempt must not reconcile.', expectedUpdatedAt: updatedAt }),
      });
      return { status: response.status, body: await response.json() };
    }, {
      shipmentId: fixture.shipmentCases.warning.id,
      updatedAt: fixture.shipmentCases.warning.updatedAt,
    });
    expect(customerResponse.status).toBe(403);
    expect(customerResponse.body).toEqual({ error: 'Admin access required' });
    expect(await customerPage.getByRole('button', { name: 'Resolve Reconciliation' }).count()).toBe(0);
    expect([...diagnostics.unexpectedOrigins]).toEqual([]);
    expect(diagnostics.pageErrors).toBe(0);
  } finally {
    await customerContext.close();
  }
});
