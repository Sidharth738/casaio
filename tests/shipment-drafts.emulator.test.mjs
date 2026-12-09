import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import Module from 'node:module';
import { resolve } from 'node:path';

const PROJECT_ID = 'demo-casaio-rules';
const FIRESTORE_HOST = '127.0.0.1:18080';
const WEBHOOK_TOKEN = 'synthetic-shipment-emulator-webhook-key';

function assertSafeEmulatorEnvironment() {
  if (process.env.NODE_ENV === 'production' || process.env.SHIPROCKET_OPERATIONS_ENABLED === 'true' ||
      process.env.SHIPROCKET_RATE_LOOKUPS_ENABLED === 'true' || process.env.RAZORPAY_MODE === 'live' ||
      process.env.RAZORPAY_LIVE_PAYMENTS_ENABLED === 'true') {
    throw new Error('Shipment emulator tests refuse production, live payments, and live Shiprocket settings.');
  }
  const projectIds = [
    process.env.FIREBASE_PROJECT_ID,
    process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
    process.env.GCLOUD_PROJECT,
    process.env.GOOGLE_CLOUD_PROJECT,
  ].filter(Boolean);
  if (projectIds.some((projectId) => projectId !== PROJECT_ID)) {
    throw new Error('Shipment emulator tests require the explicit demo project ID.');
  }
  if (process.env.FIRESTORE_EMULATOR_HOST && process.env.FIRESTORE_EMULATOR_HOST !== FIRESTORE_HOST) {
    throw new Error('Shipment emulator tests require the configured loopback Firestore endpoint.');
  }
}

assertSafeEmulatorEnvironment();
Object.assign(process.env, {
  NODE_ENV: 'test',
  NEXT_PUBLIC_CASAIO_FIREBASE_EMULATORS: 'true',
  FIREBASE_PROJECT_ID: PROJECT_ID,
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: PROJECT_ID,
  GCLOUD_PROJECT: PROJECT_ID,
  GOOGLE_CLOUD_PROJECT: PROJECT_ID,
});
delete process.env.FIREBASE_CONFIG;

const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'server-only') return resolve(process.cwd(), 'node_modules/next/dist/compiled/server-only/empty.js');
  return originalResolveFilename.call(this, request, ...args);
};
const { adminAuth, adminDb } = await import('@/lib/firebase/admin');
const { CURRENT_POLICY_VERSIONS, getPolicyAcceptanceDocumentId } = await import('@/lib/auth/policy-acceptance');
const { POST: createDraft } = await import('@/app/api/admin/shipments/route');
const { POST: trackingWebhook } = await import('@/app/api/delivery/tracking-webhook/route');
const { POST: reconcileShipment } = await import('@/app/api/admin/shipments/[id]/reconcile/route');
Module._resolveFilename = originalResolveFilename;

const sessionOwners = new Map();
const fixtures = new Set();
const originalWebhookToken = process.env.SHIPROCKET_WEBHOOK_TOKEN;

mock.method(adminAuth, 'verifySessionCookie', async (session) => {
  const owner = sessionOwners.get(session);
  if (!owner) throw new Error('Invalid synthetic emulator session');
  return { uid: owner.uid, email: owner.email };
});

function request(session, body) {
  return {
    cookies: { get: (name) => name === 'casaio_session' && session ? { value: session } : undefined },
    json: async () => body,
  };
}

function webhookRequest(payload) {
  return {
    headers: new Headers({ 'x-api-key': WEBHOOK_TOKEN }),
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify(payload)));
        controller.close();
      },
    }),
  };
}

function item(itemId, supplierId, quantity) {
  return {
    itemId,
    productId: `product-${itemId}`,
    title: 'Emulator parcel',
    slug: 'emulator-parcel',
    imageUrl: '',
    unitPrice: 100,
    quantity,
    totalPrice: 100 * quantity,
    sellerId: supplierId,
    sellerStoreName: 'Test supplier',
    fulfillmentStatus: 'packed',
    packageDimensions: { weightKg: 0.4, lengthCm: 10, widthCm: 8, heightCm: 4 },
    packagingProfileSnapshot: {
      profileId: 'small',
      profileName: 'Small',
      configurationVersion: 1,
      lengthCm: 10,
      widthCm: 8,
      heightCm: 4,
      tareWeightKg: 0.1,
      maxSupportedGrossWeightKg: 2,
      productWeightKg: 0.3,
      estimatedGrossWeightKg: 0.4,
      snapshotAt: '2026-12-05T00:00:00.000Z',
    },
  };
}

async function createFixture(t, { quantities = [2], suppliers = ['supplier-1'], invalidMapping = false } = {}) {
  const suffix = randomUUID().replaceAll('-', '');
  const orderId = `shipment-emulator-${suffix}`;
  const adminId = `admin-${suffix}`;
  const session = `session-${suffix}`;
  const awbNumber = `AWB${suffix.slice(0, 12).toUpperCase()}`;
  const orderRef = adminDb.collection('orders').doc(orderId);
  const adminRef = adminDb.collection('users').doc(adminId);
  const acceptanceRef = adminDb.collection('policyAcceptances').doc(getPolicyAcceptanceDocumentId(adminId));
  const itemIds = suppliers.map((_, index) => `line-${index + 1}-${suffix}`);
  const shipmentRefs = [];
  const fixture = { orderId, adminId, session, awbNumber, orderRef, adminRef, acceptanceRef, shipmentRefs, supplierIds: suppliers, itemIds };
  fixtures.add(fixture);
  sessionOwners.set(session, { uid: adminId, email: 'admin@example.test' });
  t.after(() => cleanupFixture(fixture));

  await Promise.all([
    adminRef.set({ role: 'admin', status: 'active' }),
    acceptanceRef.set({ termsVersion: CURRENT_POLICY_VERSIONS.terms, privacyVersion: CURRENT_POLICY_VERSIONS.privacy }),
    orderRef.set({
      orderNumber: `CS-${suffix.slice(0, 8)}`,
      orderStatus: 'confirmed',
      payment: { method: 'razorpay', status: 'captured' },
      shippingAddress: {
        fullName: 'Test Buyer', phoneNumber: '9876543210', addressLine1: '1 Buyer Road',
        city: 'Delhi', state: 'Delhi', country: 'India', postalCode: '110001',
      },
      customerDetails: { name: 'Test Buyer', email: 'buyer@example.test', phone: '9876543210' },
      items: suppliers.map((supplierId, index) => item(itemIds[index], supplierId, quantities[index] ?? 1)),
    }),
  ]);
  await Promise.all(suppliers.flatMap((supplierId) => [
    adminDb.collection('sellers').doc(supplierId).set({ status: 'approved', storeName: 'Test supplier' }),
    adminDb.collection('users').doc(supplierId).set({ role: 'seller', status: 'active' }),
    adminDb.collection('supplierPickupMappings').doc(supplierId).set({
      supplierId,
      status: invalidMapping ? 'inactive' : 'active',
      configurationVersion: 1,
      pickupLocationId: `pickup-${supplierId}`,
      pickupLocationName: 'Verified supplier pickup',
      shiprocketVerifiedAt: '2026-12-05T00:00:00.000Z',
      verifiedBy: adminId,
      addressSnapshot: {
        name: 'Test supplier', email: 'supplier@example.test', phone: '9876543210',
        address: '1 Supplier Road', city: 'Delhi', state: 'Delhi', country: 'India',
        postalCode: '110001',
      },
    }),
  ]));
  return fixture;
}

async function cleanupFixture(fixture) {
  const shipmentDocs = await adminDb.collection('shipments').where('orderId', '==', fixture.orderId).get();
  for (const shipmentDoc of shipmentDocs.docs) {
    for (const subcollection of ['events', 'history']) {
      const nested = await shipmentDoc.ref.collection(subcollection).get();
      await Promise.all(nested.docs.map((doc) => doc.ref.delete()));
    }
    await shipmentDoc.ref.delete();
  }
  const claims = await adminDb.collection('shipmentItemClaims').where('orderId', '==', fixture.orderId).get();
  await Promise.all(claims.docs.map((doc) => doc.ref.delete()));
  await Promise.all([
    fixture.orderRef.delete(),
    fixture.adminRef.delete(),
    fixture.acceptanceRef.delete(),
    ...fixture.supplierIds.flatMap((supplierId) => [
      adminDb.collection('sellers').doc(supplierId).delete(),
      adminDb.collection('users').doc(supplierId).delete(),
      adminDb.collection('supplierPickupMappings').doc(supplierId).delete(),
    ]),
  ]);
  sessionOwners.delete(fixture.session);
  fixtures.delete(fixture);
}

function checkLoopbackPort(host, port) {
  return new Promise((resolvePromise, reject) => {
    const socket = createConnection({ host, port });
    socket.setTimeout(1500);
    socket.once('connect', () => {
      socket.destroy();
      resolvePromise();
    });
    socket.once('timeout', () => {
      socket.destroy();
      reject(new Error('Configured Firestore emulator endpoint did not respond before timeout.'));
    });
    socket.once('error', () => reject(new Error('Firestore emulator is unavailable at the required loopback endpoint.')));
  });
}

async function draft(fixture, itemId) {
  return createDraft(request(fixture.session, { orderId: fixture.orderId, itemIds: [itemId] }));
}

test('Firestore emulator is available on the configured loopback endpoint', async () => {
  await checkLoopbackPort('127.0.0.1', 18080);
});

test('real Firestore contention permits only one draft for the same order line and unit claims', async (t) => {
  const fixture = await createFixture(t, { quantities: [2] });
  const responses = await Promise.all([
    draft(fixture, fixture.itemIds[0]),
    draft(fixture, fixture.itemIds[0]),
  ]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [201, 409]);
  const shipments = await adminDb.collection('shipments').where('orderId', '==', fixture.orderId).get();
  const claims = await adminDb.collection('shipmentItemClaims').where('orderId', '==', fixture.orderId).get();
  assert.equal(shipments.size, 1);
  assert.equal(claims.size, 3);
  assert.equal(shipments.docs[0].data().parcels.length, 2);
});

test('real Firestore contention cannot claim one individual unit twice', async (t) => {
  const fixture = await createFixture(t, { quantities: [1] });
  const responses = await Promise.all([
    draft(fixture, fixture.itemIds[0]),
    draft(fixture, fixture.itemIds[0]),
  ]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [201, 409]);
  const shipments = await adminDb.collection('shipments').where('orderId', '==', fixture.orderId).get();
  const unitClaims = await adminDb.collection('shipmentItemClaims').where('orderId', '==', fixture.orderId).where('claimType', '==', 'unit').get();
  assert.equal(shipments.size, 1);
  assert.equal(unitClaims.size, 1);
});

test('a failed transaction leaves no shipment or claims', async (t) => {
  const fixture = await createFixture(t, { quantities: [1], invalidMapping: true });
  const response = await draft(fixture, fixture.itemIds[0]);
  assert.equal(response.status, 409);
  assert.equal((await adminDb.collection('shipments').where('orderId', '==', fixture.orderId).get()).size, 0);
  assert.equal((await adminDb.collection('shipmentItemClaims').where('orderId', '==', fixture.orderId).get()).size, 0);
});

test('different suppliers can create independent shipments from one order', async (t) => {
  const fixture = await createFixture(t, {
    quantities: [1, 1],
    suppliers: [`supplier-a-${randomUUID()}`, `supplier-b-${randomUUID()}`],
  });
  const responses = await Promise.all(fixture.itemIds.map((itemId) => draft(fixture, itemId)));
  assert.deepEqual(responses.map((response) => response.status), [201, 201]);
  const shipments = await adminDb.collection('shipments').where('orderId', '==', fixture.orderId).get();
  assert.equal(shipments.size, 2);
  assert.deepEqual(new Set(shipments.docs.map((doc) => doc.data().supplierId)), new Set(fixture.supplierIds));
});

test('concurrent carrier correction and stale admin reconciliation preserve the correction flag', async (t) => {
  process.env.SHIPROCKET_WEBHOOK_TOKEN = WEBHOOK_TOKEN;
  const fixture = await createFixture(t, { quantities: [1] });
  const shipmentRef = adminDb.collection('shipments').doc(`reconcile-emulator-${randomUUID()}`);
  const originalUpdatedAt = '2026-12-05T00:00:00.000Z';
  await shipmentRef.set({
    orderId: fixture.orderId,
    supplierId: fixture.supplierIds[0],
    status: 'delivered',
    awbNumber: fixture.awbNumber,
    reconciliationRequired: true,
    updatedAt: originalUpdatedAt,
    carrierConfirmedDeliveredAt: originalUpdatedAt,
  });
  fixture.shipmentRefs.push(shipmentRef);
  const reason = 'Reviewed before concurrent carrier correction.';
  const [webhookResponse, reconciliationResponse] = await Promise.all([
    trackingWebhook(webhookRequest({
      awb: fixture.awbNumber,
      courier_name: 'Synthetic carrier',
      current_status: 'RTO Initiated',
      shipment_status: 'RTO Initiated',
      shipment_status_id: 9,
      current_timestamp: 'provider-synthetic-time',
    })),
    reconcileShipment(request(fixture.session, { reason, expectedUpdatedAt: originalUpdatedAt }), {
      params: Promise.resolve({ id: shipmentRef.id }),
    }),
  ]);
  assert.equal(webhookResponse.status, 200);
  assert.ok([200, 409].includes(reconciliationResponse.status));
  const updatedShipment = (await shipmentRef.get()).data();
  assert.equal(updatedShipment.status, 'return_to_origin');
  assert.equal(updatedShipment.reconciliationRequired, true);
});

after(async () => {
  if (originalWebhookToken === undefined) delete process.env.SHIPROCKET_WEBHOOK_TOKEN;
  else process.env.SHIPROCKET_WEBHOOK_TOKEN = originalWebhookToken;
  for (const fixture of [...fixtures]) await cleanupFixture(fixture);
  mock.restoreAll();
});
