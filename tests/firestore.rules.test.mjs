import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';

const projectId = 'demo-casaio-rules';
const customerId = 'customer-one';
const strangerId = 'customer-two';
const sellerId = 'seller-one';
const otherSellerId = 'seller-two';
const adminId = 'admin-one';
const productId = 'seller-product-one';
const policyVersions = { termsVersion: '2026-12-02', privacyVersion: '2026-12-02' };

let testEnv;

function userProfile(uid, role = 'customer') {
  return {
    uid,
    email: `${uid}@example.test`,
    displayName: uid,
    role,
    status: 'active',
    createdAt: '2026-10-19T00:00:00.000Z',
    updatedAt: '2026-10-19T00:00:00.000Z',
  };
}

function validNewCustomerProfile(uid) {
  return {
    ...userProfile(uid),
    photoURL: null,
  };
}

function policyAcceptanceId(uid) {
  return `${uid}__terms-${policyVersions.termsVersion}__privacy-${policyVersions.privacyVersion}`;
}

function policyAcceptance(uid, method = 'email_password') {
  return {
    uid,
    ...policyVersions,
    acceptedAt: new Date('2026-12-02T00:00:00.000Z'),
    method,
  };
}

function asUser(uid, emailVerified = true) {
  return testEnv.authenticatedContext(uid, { email_verified: emailVerified }).firestore();
}

before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId,
    firestore: {
      rules: readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8'),
    },
  });
});

after(async () => {
  await testEnv?.cleanup();
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await Promise.all([
      setDoc(doc(db, 'users', customerId), userProfile(customerId)),
      setDoc(doc(db, 'users', strangerId), userProfile(strangerId)),
      setDoc(doc(db, 'users', sellerId), userProfile(sellerId, 'seller')),
      setDoc(doc(db, 'users', otherSellerId), userProfile(otherSellerId, 'seller')),
      setDoc(doc(db, 'users', adminId), userProfile(adminId, 'admin')),
      ...[customerId, strangerId, sellerId, otherSellerId, adminId, 'new-admin-attempt', 'new-seller-attempt', 'new-customer', 'new-applicant', 'seller-pending']
        .map((uid) => setDoc(doc(db, 'policyAcceptances', policyAcceptanceId(uid)), policyAcceptance(uid))),
      setDoc(doc(db, 'sellers', sellerId), {
        id: sellerId,
        status: 'approved',
        storeName: 'Test Store',
        payoutDetails: {
          accountHolderName: 'Private Test Owner',
          accountNumber: '1234567890',
          ifscCode: 'TEST0001234',
          upiId: 'private@example.test',
        },
        commissionRatePercent: 10,
        metrics: { totalSalesAmount: 2000, totalOrdersCount: 3 },
      }),
      setDoc(doc(db, 'orders', 'order-one'), {
        customerId,
        sellerIds: [sellerId],
        orderNumber: 'TEST-ORDER-1',
      }),
      setDoc(doc(db, 'categories', 'category-one'), {
        name: 'Decor', slug: 'decor', isActive: true,
      }),
      setDoc(doc(db, 'categories', 'category-two'), {
        name: 'Home', slug: 'home', isActive: true,
      }),
      setDoc(doc(db, 'categories', 'category-inactive'), {
        name: 'Inactive', slug: 'inactive', isActive: false,
      }),
      setDoc(doc(db, 'products', productId), {
        id: productId,
        sellerId,
        sellerStoreName: 'Test Store',
        title: 'Test product',
        slug: 'test-product',
        description: 'A valid product description for testing.',
        shortDescription: 'Test product',
        price: 100,
        compareAtPrice: 120,
        sku: 'TEST-1',
        stock: 5,
        lowStockThreshold: 2,
        categoryId: 'category-one',
        categorySlug: 'decor',
        tags: ['test'],
        images: [{ url: 'https://example.test/product.jpg', path: 'products/product.jpg', isPrimary: true }],
        hasVariants: false,
        status: 'active',
        ratings: { average: 4.5, count: 2 },
        salesCount: 9,
        isFeatured: false,
        createdAt: '2026-10-19T00:00:00.000Z',
        updatedAt: '2026-10-19T00:00:00.000Z',
      }),
      setDoc(doc(db, 'productPrivate', productId), { costPerItem: 50 }),
    ]);
  });
});

test('a customer cannot create a profile with role admin', async () => {
  const db = asUser('new-admin-attempt');
  await assertFails(setDoc(
    doc(db, 'users', 'new-admin-attempt'),
    { ...validNewCustomerProfile('new-admin-attempt'), role: 'admin' },
  ));
});

test('a customer cannot create a profile with role seller', async () => {
  const db = asUser('new-seller-attempt');
  await assertFails(setDoc(
    doc(db, 'users', 'new-seller-attempt'),
    { ...validNewCustomerProfile('new-seller-attempt'), role: 'seller' },
  ));
});

test('a customer can create a valid customer profile with string timestamps', async () => {
  const uid = 'new-customer';
  const db = asUser(uid);
  const profile = validNewCustomerProfile(uid);

  assert.equal(typeof profile.createdAt, 'string');
  assert.equal(typeof profile.updatedAt, 'string');
  await assertSucceeds(setDoc(doc(db, 'users', uid), profile));
});

test('a user without current policy acceptance cannot read protected data or gain elevated access', async () => {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await Promise.all([
      setDoc(doc(db, 'users', 'no-policy-customer'), userProfile('no-policy-customer')),
      setDoc(doc(db, 'users', 'no-policy-seller'), userProfile('no-policy-seller', 'seller')),
      setDoc(doc(db, 'users', 'no-policy-admin'), userProfile('no-policy-admin', 'admin')),
      setDoc(doc(db, 'sellers', 'no-policy-seller'), { id: 'no-policy-seller', status: 'approved' }),
      setDoc(doc(db, 'orders', 'no-policy-order'), { customerId: 'no-policy-customer', orderNumber: 'NO-POLICY' }),
    ]);
  });

  await assertFails(getDoc(doc(asUser('no-policy-customer'), 'users', 'no-policy-customer')));
  await assertFails(getDoc(doc(asUser('no-policy-customer'), 'orders', 'no-policy-order')));
  await assertFails(getDoc(doc(asUser('no-policy-seller'), 'sellers', 'no-policy-seller')));
  await assertFails(getDoc(doc(asUser('no-policy-admin', false), 'productPrivate', productId)));
  await assertFails(setDoc(
    doc(asUser('no-policy-new-user'), 'users', 'no-policy-new-user'),
    validNewCustomerProfile('no-policy-new-user'),
  ));
});

test('a customer cannot update their role or status', async () => {
  const db = asUser(customerId);
  const profileRef = doc(db, 'users', customerId);

  await assertFails(updateDoc(profileRef, { role: 'admin' }));
  await assertFails(updateDoc(profileRef, { status: 'suspended' }));
});

test('clients cannot add or change the trusted policy acceptance profile mirror', async () => {
  const customerProfile = doc(asUser(customerId), 'users', customerId);
  const otherProfileAsAdmin = doc(asUser(adminId), 'users', customerId);
  const mirror = { termsVersion: '2026-12-02', privacyVersion: '2026-12-02' };

  await assertFails(updateDoc(customerProfile, { policyAcceptance: mirror }));
  await assertFails(updateDoc(otherProfileAsAdmin, { policyAcceptance: mirror }));
});

test('a stranger cannot read an approved seller private document', async () => {
  const db = asUser(strangerId);
  await assertFails(getDoc(doc(db, 'sellers', sellerId)));
});

test('the seller owner can read their private seller document', async () => {
  const db = asUser(sellerId);
  const snapshot = await assertSucceeds(getDoc(doc(db, 'sellers', sellerId)));
  assert.equal(snapshot.data().payoutDetails.accountNumber, '1234567890');
});

test('an authorized admin can read a seller private document', async () => {
  const db = asUser(adminId, false);
  const snapshot = await assertSucceeds(getDoc(doc(db, 'sellers', sellerId)));
  assert.equal(snapshot.data().payoutDetails.accountNumber, '1234567890');
});

test('a stranger cannot read an active product or its private cost document', async () => {
  const db = asUser(strangerId);
  await assertFails(getDoc(doc(db, 'products', productId)));
  await assertFails(getDoc(doc(db, 'productPrivate', productId)));
});

test('the product owner and admin can read private product cost', async () => {
  const sellerDb = asUser(sellerId);
  const adminDb = asUser(adminId, false);
  const [sellerCost, adminCost] = await Promise.all([
    assertSucceeds(getDoc(doc(sellerDb, 'productPrivate', productId))),
    assertSucceeds(getDoc(doc(adminDb, 'productPrivate', productId))),
  ]);
  assert.equal(sellerCost.data().costPerItem, 50);
  assert.equal(adminCost.data().costPerItem, 50);
  await assertFails(setDoc(doc(sellerDb, 'productPrivate', productId), { costPerItem: 1 }));
});

test('packaging profile configuration cannot be read or changed by client SDKs', async () => {
  const customerDb = asUser(customerId);
  const adminClientDb = asUser(adminId, false);
  await assertFails(getDoc(doc(customerDb, 'packagingProfiles', 'small')));
  await assertFails(getDoc(doc(adminClientDb, 'packagingProfiles', 'small')));
  await assertFails(setDoc(doc(adminClientDb, 'packagingProfiles', 'small'), { isActive: true }));
});

test('a seller cannot delete a product directly, and the admin SDK path remains separate', async () => {
  const sellerDb = asUser(sellerId);
  const adminClientDb = asUser(adminId, false);
  await assertFails(deleteDoc(doc(sellerDb, 'products', productId)));
  await assertFails(deleteDoc(doc(adminClientDb, 'products', productId)));
});

test('seller application create rules reject forged status, commission, and metrics', async () => {
  const db = asUser('new-applicant');
  const base = {
    id: 'new-applicant', storeName: 'Applicant Store', storeSlug: 'applicant-store',
    storeEmail: 'applicant@example.test', storePhone: '1234567890', description: 'A seller application',
    businessAddress: { street: 'Main Road', city: 'Pune', state: 'Maharashtra', postalCode: '411001', country: 'India' },
    status: 'pending', createdAt: '2026-10-19T00:00:00.000Z', updatedAt: '2026-10-19T00:00:00.000Z',
  };
  for (const extra of [
    { commissionRatePercent: 0 },
    { metrics: { totalSalesAmount: 999999 } },
    { status: 'approved' },
    { payoutDetails: { accountNumber: 'forged' } },
  ]) {
    await assertFails(setDoc(doc(db, 'sellers', 'new-applicant'), { ...base, ...extra }));
  }
});

test('seller direct updates cannot change commission, status, payout, or metrics', async () => {
  const db = asUser(sellerId);
  for (const update of [
    { commissionRatePercent: 0 },
    { metrics: { totalSalesAmount: 999999 } },
    { status: 'approved' },
    { payoutDetails: { accountNumber: 'forged' } },
    { storeName: 'Direct edit bypass' },
  ]) {
    await assertFails(updateDoc(doc(db, 'sellers', sellerId), update));
  }
});

test('clients cannot forge review publication or verified purchase on create', async () => {
  const db = asUser(customerId);
  for (const fields of [
    { status: 'published' },
    { isVerifiedPurchase: true },
    { status: 'published', isVerifiedPurchase: true },
  ]) {
    await assertFails(setDoc(doc(db, 'reviews', `forged-${Object.keys(fields).join('-')}`), {
      productId, userId: customerId, rating: 5, title: 'Forged', comment: 'Forged review', ...fields,
    }));
  }
});

test('clients cannot change or delete reviews, including publication and verified status', async () => {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'reviews', 'review-one'), {
      productId, userId: customerId, rating: 4, title: 'Review', comment: 'Review text',
      status: 'published', isVerifiedPurchase: false,
    });
  });
  const ownerDb = asUser(customerId);
  const strangerDb = asUser(strangerId);
  const reviewRef = doc(ownerDb, 'reviews', 'review-one');
  await assertFails(updateDoc(reviewRef, { status: 'published', isVerifiedPurchase: true }));
  await assertFails(updateDoc(reviewRef, { title: 'Changed review' }));
  await assertFails(deleteDoc(reviewRef));
  await assertFails(updateDoc(doc(strangerDb, 'reviews', 'review-one'), { status: 'published' }));
});

test('a customer cannot create an order directly in Firestore', async () => {
  const db = asUser(customerId);
  await assertFails(setDoc(doc(db, 'orders', 'client-created-order'), {
    customerId,
    sellerIds: [sellerId],
  }));
});

test('clients, including admins, cannot create or alter coupon definitions or code reservations', async () => {
  const customerDb = asUser(customerId);
  const adminDb = asUser(adminId, false);
  const couponRef = doc(adminDb, 'coupons', 'client-coupon');
  const coupon = {
    code: 'CLIENT10', description: 'Client forged', discountType: 'percentage', discountValue: 10,
    minOrderValue: 0, validFrom: '2026-10-01T00:00:00.000Z', validUntil: '2026-12-31T00:00:00.000Z',
    usageLimit: 100, usageCount: 0, perUserLimit: 1, isActive: true,
  };
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'coupons', 'existing-coupon'), coupon);
  });
  await assertFails(setDoc(doc(customerDb, 'coupons', 'client-coupon'), coupon));
  await assertFails(setDoc(couponRef, coupon));
  const existingRef = doc(adminDb, 'coupons', 'existing-coupon');
  await assertFails(updateDoc(existingRef, { usageCount: 0, discountValue: 99 }));
  await assertFails(deleteDoc(existingRef));
  await assertFails(setDoc(doc(adminDb, 'couponCodes', 'reserved-code'), { couponId: 'client-coupon' }));
});

test('the order customer can read their order and matching order-history query', async () => {
  const db = asUser(customerId);
  const snapshot = await assertSucceeds(getDoc(doc(db, 'orders', 'order-one')));
  assert.equal(snapshot.data().customerId, customerId);

  const orders = await assertSucceeds(getDocs(query(
    collection(db, 'orders'),
    where('customerId', '==', customerId),
  )));
  assert.equal(orders.size, 1);
});

test('a different customer cannot read another customer order', async () => {
  const db = asUser(strangerId);
  await assertFails(getDoc(doc(db, 'orders', 'order-one')));
});

test('sellers cannot read order documents directly via client SDK (privacy requires server projection)', async () => {
  const db = asUser(sellerId);
  await assertFails(getDoc(doc(db, 'orders', 'order-one')));
  await assertFails(getDocs(query(
    collection(db, 'orders'),
    where('sellerIds', 'array-contains', sellerId),
  )));
});

test('order assignment history is admin-readable only and never client-writable', async () => {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'orders', 'order-one', 'assignmentHistory', 'event-one'), {
      orderId: 'order-one', itemId: 'item-one', previousSupplierId: null,
      newSupplierId: sellerId, actorId: adminId, timestamp: '2026-12-04T00:00:00.000Z',
    });
    await setDoc(doc(context.firestore(), 'orders', 'order-one', 'fulfillmentHistory', 'event-one'), {
      orderId: 'order-one', itemId: 'item-one', supplierId: sellerId,
      actorId: sellerId, from: 'assigned', to: 'rejected', reason: 'Private test reason',
      timestamp: '2026-12-04T00:00:00.000Z',
    });
  });
  const customerEvent = doc(asUser(customerId), 'orders', 'order-one', 'assignmentHistory', 'event-one');
  const sellerEvent = doc(asUser(sellerId), 'orders', 'order-one', 'assignmentHistory', 'event-one');
  const adminEvent = doc(asUser(adminId, false), 'orders', 'order-one', 'assignmentHistory', 'event-one');
  const customerFulfillmentEvent = doc(asUser(customerId), 'orders', 'order-one', 'fulfillmentHistory', 'event-one');
  const adminFulfillmentEvent = doc(asUser(adminId, false), 'orders', 'order-one', 'fulfillmentHistory', 'event-one');
  await assertFails(getDoc(customerEvent));
  await assertFails(getDoc(sellerEvent));
  assert.equal((await assertSucceeds(getDoc(adminEvent))).exists(), true);
  await assertFails(getDoc(customerFulfillmentEvent));
  assert.equal((await assertSucceeds(getDoc(adminFulfillmentEvent))).exists(), true);
  await assertFails(setDoc(customerEvent, { itemId: 'forged' }));
  await assertFails(setDoc(adminEvent, { itemId: 'forged' }));
});

test('a customer can read their own order document', async () => {
  const db = asUser(customerId);
  const snapshot = await assertSucceeds(getDoc(doc(db, 'orders', 'order-one')));
  assert.equal(snapshot.data().customerId, customerId);
});

test('a seller not listed on the order cannot read it', async () => {
  const db = asUser(otherSellerId);
  await assertFails(getDoc(doc(db, 'orders', 'order-one')));
});

test('an authorized admin can read an order', async () => {
  const db = asUser(adminId, false);
  const snapshot = await assertSucceeds(getDoc(doc(db, 'orders', 'order-one')));
  assert.equal(snapshot.data().customerId, customerId);
});

test('a seller can update inventory directly without changing product status', async () => {
  const db = asUser(sellerId);
  const productRef = doc(db, 'products', productId);

  await assertSucceeds(updateDoc(productRef, {
    stock: 4,
    updatedAt: '2026-10-19T01:00:00.000Z',
  }));
  const snapshot = await getDoc(productRef);
  assert.equal(snapshot.data().stock, 4);
  assert.equal(snapshot.data().status, 'active');
});

test('a seller without an approved status document cannot update product inventory directly', async () => {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'sellers', 'seller-pending'), {
      id: 'seller-pending',
      status: 'pending',
    });
    await setDoc(doc(context.firestore(), 'users', 'seller-pending'), userProfile('seller-pending', 'seller'));
    await setDoc(doc(context.firestore(), 'products', 'pending-product'), {
      sellerId: 'seller-pending',
      status: 'active',
      stock: 10,
      updatedAt: '2026-10-19T00:00:00.000Z',
    });
  });

  const db = asUser('seller-pending');
  const productRef = doc(db, 'products', 'pending-product');
  await assertFails(updateDoc(productRef, { stock: 5, updatedAt: '2026-10-19T01:00:00.000Z' }));
});

test('direct seller writes cannot bypass the seller API for product edits', async () => {
  const db = asUser(sellerId);
  const productRef = doc(db, 'products', productId);
  for (const update of [
    { hasVariants: true },
    { slug: 'direct-slug-change' },
    { price: -1 },
    { price: '100' },
    { compareAtPrice: 0 },
    { costPerItem: -5 },
    { stock: 1.5 },
    { stock: -1 },
    { lowStockThreshold: -1 },
    { tags: ['valid', 2] },
    { tags: Array.from({ length: 21 }, (_, index) => `tag-${index}`) },
    { images: [{ url: 'javascript:alert(1)', path: 'products/x.jpg', isPrimary: true }] },
    { images: [{ url: 'https://example.test/x.jpg', path: 'products/x.jpg', isPrimary: 'yes' }] },
    { status: 'approved' },
  ]) {
    await assertFails(updateDoc(productRef, { ...update, updatedAt: '2026-10-19T01:00:00.000Z' }));
  }
});

test('seller category changes must go through the validated seller API', async () => {
  const db = asUser(sellerId);
  const productRef = doc(db, 'products', productId);
  await assertFails(updateDoc(productRef, { categoryId: 'missing', categorySlug: 'missing' }));
  await assertFails(updateDoc(productRef, { categoryId: 'category-inactive', categorySlug: 'inactive' }));
  await assertFails(updateDoc(productRef, { categoryId: 'category-two', categorySlug: 'decor' }));
  await assertFails(updateDoc(productRef, { categoryId: 'category-two', categorySlug: 'home' }));
});

test('restocking a draft product can preserve its status', async () => {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'products', 'draft-product'), {
      sellerId,
      status: 'draft',
      stock: 0,
      updatedAt: '2026-10-19T00:00:00.000Z',
    });
  });
  const db = asUser(sellerId);
  const draftRef = doc(db, 'products', 'draft-product');
  await assertSucceeds(updateDoc(draftRef, { stock: 4, updatedAt: '2026-10-19T01:00:00.000Z' }));
  assert.equal((await getDoc(draftRef)).data().status, 'draft');
});

test('a seller cannot update product metrics, feature flags, or protected identity fields', async () => {
  const db = asUser(sellerId);
  const productRef = doc(db, 'products', productId);

  for (const update of [
    { ratings: { average: 5, count: 500 } },
    { salesCount: 500 },
    { isFeatured: true },
    { sellerId: otherSellerId },
    { sellerStoreName: 'Impersonated Store' },
    { createdAt: '2030-01-01T00:00:00.000Z' },
    { status: 'approved' },
  ]) {
    await assertFails(updateDoc(productRef, update));
  }
});

test('a seller cannot update another seller product', async () => {
  const db = asUser(otherSellerId);
  await assertFails(updateDoc(doc(db, 'products', productId), { title: 'Tampered title' }));
});

test('a seller cannot bypass product validation by creating a product directly', async () => {
  const db = asUser(sellerId);
  await assertFails(setDoc(doc(db, 'products', 'client-created-product'), {
    sellerId,
    title: 'Unvalidated product',
    ratings: { average: 5, count: 1000 },
    salesCount: 9999,
    isFeatured: true,
  }));
});

test('shipping quote details and quote consumption are inaccessible to browser clients', async () => {
  const customerDb = asUser(customerId);
  const adminDb = asUser(adminId);
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'shippingQuotes', 'private-quote'), {
      userId: customerId, currency: 'INR', totalShippingAmount: 12.5,
      supplierGroups: [{ pickupAddressSnapshot: { addressLine1: 'private' } }],
    });
    await setDoc(doc(context.firestore(), 'shippingQuoteConsumptions', 'private-quote'), {
      userId: customerId, orderId: 'order-one',
    });
  });
  for (const db of [customerDb, adminDb]) {
    await assertFails(getDoc(doc(db, 'shippingQuotes', 'private-quote')));
    await assertFails(setDoc(doc(db, 'shippingQuotes', 'new-quote'), { totalShippingAmount: 1 }));
    await assertFails(updateDoc(doc(db, 'shippingQuotes', 'private-quote'), { totalShippingAmount: 0 }));
    await assertFails(getDoc(doc(db, 'shippingQuoteConsumptions', 'private-quote')));
    await assertFails(setDoc(doc(db, 'shippingQuoteConsumptions', 'other'), { orderId: 'order-two' }));
  }
});

test('customers, suppliers and admins cannot directly access or mutate shipment parcels, tracking events or unit claims', async () => {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'shipments', 'server-only-shipment'), { orderId: 'order-one', parcels: [{ id: 'parcel-one' }] });
    await setDoc(doc(context.firestore(), 'shipments', 'server-only-shipment', 'events', 'event-one'), { shipmentStatus: 'in_transit' });
    await setDoc(doc(context.firestore(), 'shipments', 'server-only-shipment', 'history', 'history-one'), { action: 'parcel_measured' });
    await setDoc(doc(context.firestore(), 'shipmentItemClaims', 'unit-claim'), { orderId: 'order-one', unitIndex: 0 });
  });
  for (const db of [asUser(customerId), asUser(sellerId), asUser(adminId)]) {
    const shipmentRef = doc(db, 'shipments', 'server-only-shipment');
    const eventRef = doc(db, 'shipments', 'server-only-shipment', 'events', 'event-one');
    const historyRef = doc(db, 'shipments', 'server-only-shipment', 'history', 'history-one');
    const claimRef = doc(db, 'shipmentItemClaims', 'unit-claim');
    await assertFails(getDoc(shipmentRef));
    await assertFails(setDoc(doc(db, 'shipments', 'client-created'), { parcels: [] }));
    await assertFails(updateDoc(shipmentRef, { 'parcels.0.measuredPackage.weightKg': 1 }));
    await assertFails(getDoc(eventRef));
    await assertFails(setDoc(eventRef, { shipmentStatus: 'delivered' }));
    await assertFails(getDoc(historyRef));
    await assertFails(getDoc(claimRef));
    await assertFails(setDoc(claimRef, { unitIndex: 0 }));
  }
});

test('refund webhook evidence, review state, review history, and admin cancellation audit stay server-only', async () => {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'refundWebhookReview', 'event'), { reason: 'legacy_balance_missing' });
    await setDoc(doc(db, 'refundWebhookReviewState', 'event'), { reviewed: true, version: 1 });
    await setDoc(doc(db, 'refundWebhookReviewActions', 'event_v1'), { note: 'review note' });
    await setDoc(doc(db, 'razorpayWebhookEvents', 'event-key'), { eventId: 'evt_test', state: 'pending' });
    await setDoc(doc(db, 'razorpayWebhookEvents', 'event-key', 'evidence', 'receipt'), { payloadHash: 'a'.repeat(64) });
    await setDoc(doc(db, 'razorpayWebhookEvents', 'event-key', 'history', 'received'), { action: 'received' });
    await setDoc(doc(db, 'razorpayWebhookEventConflicts', 'conflict-key'), { reasonCode: 'event_id_payload_conflict' });
    await setDoc(doc(db, 'razorpayWebhookEffects', 'effect-key'), { status: 'prepared' });
    await setDoc(doc(db, 'webhookRecoveryInvocations', 'invocation'), { status: 'started' });
    await setDoc(doc(db, 'webhookRecoveryInvocations', 'invocation', 'receipts', 'receipt-key'), { previousState: 'pending' });
    await setDoc(doc(db, 'webhookRecoveryInvocations', 'invocation', 'results', 'receipt-key'), { category: 'applied' });
    await setDoc(doc(db, 'webhookRecoveryInvocations', 'invocation', 'completions', 'final'), { status: 'completed' });
    await setDoc(doc(db, 'webhookInboxReviewState', 'event-key'), { version: 1 });
    await setDoc(doc(db, 'webhookInboxReviewState', 'event-key', 'actions', 'v1'), { action: 'reviewed_unresolved' });
    await setDoc(doc(db, 'manualRefundCases', 'case-one'), { state: 'approval_recorded', amountPaise: 100 });
    await setDoc(doc(db, 'manualRefundCases', 'case-one', 'events', 'action-one'), { actorUid: 'owner-one' });
    await setDoc(doc(db, 'manualRefundCases', 'case-one', 'observations', 'event-one'), { eventType: 'refund.processed' });
    await setDoc(doc(db, 'manualRefundProviderFacts', 'fact-one'), { amountPaise: 100, refundId: 'rfnd-one' });
    await setDoc(doc(db, 'orders', 'order-one'), { customerId, orderStatus: 'confirmed' });
    await setDoc(doc(db, 'orders', 'order-one', 'adminCancellationActions', 'action'), { reason: 'reviewed' });
  });
  for (const db of [testEnv.unauthenticatedContext().firestore(), asUser(customerId), asUser(sellerId), asUser(adminId)]) {
    for (const collectionName of ['refundWebhookReview', 'refundWebhookReviewState', 'refundWebhookReviewActions']) {
      await assertFails(getDoc(doc(db, collectionName, 'event')));
      await assertFails(setDoc(doc(db, collectionName, 'browser-write'), { note: 'forged' }));
    }
    await assertFails(getDocs(collection(db, 'razorpayWebhookEvents')));
    await assertFails(updateDoc(doc(db, 'razorpayWebhookEvents', 'event-key'), { state: 'applied' }));
    await assertFails(deleteDoc(doc(db, 'razorpayWebhookEvents', 'event-key')));
    await assertFails(getDoc(doc(db, 'razorpayWebhookEvents', 'event-key', 'history', 'received')));
    await assertFails(setDoc(doc(db, 'razorpayWebhookEvents', 'event-key', 'evidence', 'receipt'), { payloadHash: 'forged' }));
    await assertFails(getDoc(doc(db, 'razorpayWebhookEvents', 'event-key')));
    await assertFails(setDoc(doc(db, 'razorpayWebhookEvents', 'forged-event'), { state: 'processed' }));
    await assertFails(getDoc(doc(db, 'razorpayWebhookEvents', 'event-key', 'evidence', 'receipt')));
    await assertFails(setDoc(doc(db, 'razorpayWebhookEvents', 'event-key', 'history', 'forged'), { action: 'processed' }));
    await assertFails(getDoc(doc(db, 'razorpayWebhookEventConflicts', 'conflict-key')));
    await assertFails(setDoc(doc(db, 'razorpayWebhookEventConflicts', 'forged'), { eventId: 'spoofed' }));
    await assertFails(getDoc(doc(db, 'razorpayWebhookEffects', 'effect-key')));
    await assertFails(setDoc(doc(db, 'razorpayWebhookEffects', 'forged-effect'), { status: 'reconciled' }));
    await assertFails(getDoc(doc(db, 'webhookRecoveryInvocations', 'invocation')));
    await assertFails(setDoc(doc(db, 'webhookRecoveryInvocations', 'forged'), { adminUid: 'spoofed' }));
    await assertFails(getDoc(doc(db, 'webhookRecoveryInvocations', 'invocation', 'receipts', 'receipt-key')));
    await assertFails(updateDoc(doc(db, 'webhookRecoveryInvocations', 'invocation', 'results', 'receipt-key'), { category: 'conflicting' }));
    await assertFails(getDoc(doc(db, 'webhookRecoveryInvocations', 'invocation', 'completions', 'final')));
    await assertFails(getDoc(doc(db, 'webhookInboxReviewState', 'event-key')));
    await assertFails(setDoc(doc(db, 'webhookInboxReviewState', 'event-key', 'actions', 'forged'), { action: 'applied' }));
    await assertFails(getDoc(doc(db, 'manualRefundCases', 'case-one')));
    await assertFails(setDoc(doc(db, 'manualRefundCases', 'case-one'), { state: 'provider_processed_verified' }));
    await assertFails(getDoc(doc(db, 'manualRefundCases', 'case-one', 'events', 'action-one')));
    await assertFails(setDoc(doc(db, 'manualRefundCases', 'case-one', 'events', 'forged'), { actorUid: 'spoofed' }));
    await assertFails(getDoc(doc(db, 'manualRefundCases', 'case-one', 'observations', 'event-one')));
    await assertFails(setDoc(doc(db, 'manualRefundCases', 'case-one', 'observations', 'forged'), { eventType: 'refund.processed' }));
    await assertFails(getDoc(doc(db, 'manualRefundProviderFacts', 'fact-one')));
    await assertFails(setDoc(doc(db, 'manualRefundProviderFacts', 'forged'), { refundId: 'spoofed' }));
    await assertFails(getDoc(doc(db, 'orders', 'order-one', 'adminCancellationActions', 'action')));
    await assertFails(setDoc(doc(db, 'orders', 'order-one', 'adminCancellationActions', 'browser-write'), { reason: 'forged' }));
  }
});

test('return cases, nested item and event records, and deterministic unit claims are server-only', async () => {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'returnRequests', 'return-one'), { customerId, state: 'requested' });
    await setDoc(doc(db, 'returnRequests', 'return-one', 'items', 'unit-one'), { orderItemId: 'item-one' });
    await setDoc(doc(db, 'returnRequests', 'return-one', 'events', 'v1'), { nextState: 'requested' });
    await setDoc(doc(db, 'returnUnitClaims', 'claim-one'), { orderId: 'order-one', returnId: 'return-one' });
  });
  for (const db of [asUser(customerId), asUser(strangerId), asUser(sellerId), asUser(adminId), testEnv.unauthenticatedContext().firestore()]) {
    await assertFails(getDoc(doc(db, 'returnRequests', 'return-one')));
    await assertFails(setDoc(doc(db, 'returnRequests', 'client-return'), { state: 'approved' }));
    await assertFails(getDoc(doc(db, 'returnRequests', 'return-one', 'items', 'unit-one')));
    await assertFails(updateDoc(doc(db, 'returnRequests', 'return-one', 'items', 'unit-one'), { unitIndex: 99 }));
    await assertFails(getDoc(doc(db, 'returnRequests', 'return-one', 'events', 'v1')));
    await assertFails(setDoc(doc(db, 'returnRequests', 'return-one', 'events', 'forged'), { nextState: 'approved' }));
    await assertFails(getDoc(doc(db, 'returnUnitClaims', 'claim-one')));
    await assertFails(setDoc(doc(db, 'returnUnitClaims', 'forged'), { state: 'released' }));
  }
});

test('customers can read only their own notifications and nobody can access the private email outbox', async () => {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'notifications', 'customer-notice'), {
      userId: customerId, title: 'Order placed', message: 'Your order was placed.', type: 'order', read: false,
    });
    await setDoc(doc(db, 'notifications', 'other-notice'), {
      userId: strangerId, title: 'Order placed', message: 'Your order was placed.', type: 'order', read: false,
    });
    await setDoc(doc(db, 'notificationEmailOutbox', 'private-email'), {
      userId: customerId, to: 'customer@example.test', state: 'queued', message: 'Private delivery content',
    });
  });
  assert.equal((await getDoc(doc(asUser(customerId), 'notifications', 'customer-notice'))).exists(), true);
  await assertFails(getDoc(doc(asUser(customerId), 'notifications', 'other-notice')));
  await assertFails(setDoc(doc(asUser(customerId), 'notifications', 'client-forged'), {
    userId: customerId, title: 'Forged', message: 'Forged lifecycle event', type: 'refund', read: false,
  }));
  for (const db of [asUser(customerId), asUser(strangerId), asUser(sellerId), asUser(adminId), testEnv.unauthenticatedContext().firestore()]) {
    await assertFails(getDoc(doc(db, 'notificationEmailOutbox', 'private-email')));
    await assertFails(setDoc(doc(db, 'notificationEmailOutbox', 'forged'), { state: 'sent' }));
  }
});

test('supplier wholesale snapshots, unit earnings, settlements, and audit entries are server-only', async () => {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'orderItemFinanceSnapshots', 'snapshot-one'), { orderId: 'order-one', wholesaleUnitAmountPaise: 1000 });
    await setDoc(doc(db, 'supplierEarnings', 'earning-one'), { supplierId: sellerId, amountPaise: 800, state: 'eligible' });
    await setDoc(doc(db, 'supplierEarnings', 'earning-one', 'events', 'recorded'), { actorUid: adminId });
    await setDoc(doc(db, 'supplierSettlements', 'settlement-one'), { supplierId: sellerId, amountPaise: 800 });
    await setDoc(doc(db, 'supplierSettlements', 'settlement-one', 'items', 'earning-one'), { amountPaise: 800 });
    await setDoc(doc(db, 'supplierSettlements', 'settlement-one', 'events', 'recorded'), { actorUid: adminId });
  });
  for (const db of [testEnv.unauthenticatedContext().firestore(), asUser(customerId), asUser(sellerId), asUser(adminId)]) {
    await assertFails(getDoc(doc(db, 'orderItemFinanceSnapshots', 'snapshot-one')));
    await assertFails(setDoc(doc(db, 'orderItemFinanceSnapshots', 'forged'), { wholesaleUnitAmountPaise: 1 }));
    await assertFails(getDoc(doc(db, 'supplierEarnings', 'earning-one')));
    await assertFails(updateDoc(doc(db, 'supplierEarnings', 'earning-one'), { amountPaise: 1 }));
    await assertFails(getDoc(doc(db, 'supplierEarnings', 'earning-one', 'events', 'recorded')));
    await assertFails(setDoc(doc(db, 'supplierEarnings', 'earning-one', 'events', 'forged'), { amountPaise: 1 }));
    await assertFails(getDoc(doc(db, 'supplierSettlements', 'settlement-one')));
    await assertFails(setDoc(doc(db, 'supplierSettlements', 'forged'), { amountPaise: 1 }));
    await assertFails(getDoc(doc(db, 'supplierSettlements', 'settlement-one', 'items', 'earning-one')));
    await assertFails(updateDoc(doc(db, 'supplierSettlements', 'settlement-one', 'items', 'earning-one'), { amountPaise: 1 }));
    await assertFails(getDoc(doc(db, 'supplierSettlements', 'settlement-one', 'events', 'recorded')));
    await assertFails(setDoc(doc(db, 'supplierSettlements', 'settlement-one', 'events', 'forged'), { actorUid: 'spoofed' }));
  }
});
