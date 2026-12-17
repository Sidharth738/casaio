import { FieldPath, Timestamp } from 'firebase-admin/firestore';
import { NextRequest, NextResponse } from 'next/server';
import type { ReturnCaseState } from '@/types/returns';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerRole } from '@/lib/firebase/server-auth';
import { projectAdminReturnListItem, RETURN_CASE_STATES } from '@/lib/returns/admin-view';

const MAX_PAGE_SIZE = 50;
const MAX_SCAN_PER_REQUEST = 500;
const SCAN_BATCH = 100;
type Cursor = { createdAtMs: number; id: string };

function parseDate(value: string | null, endExclusive = false): Date | null | false {
  if (!value) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) return false;
  if (endExclusive) date.setUTCDate(date.getUTCDate() + 1);
  return date;
}

function decodeCursor(value: string | null): Cursor | null | false {
  if (!value) return null;
  if (!/^[A-Za-z0-9_-]{1,512}$/.test(value)) return false;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Record<string, unknown>;
    return Number.isSafeInteger(parsed.createdAtMs) && (parsed.createdAtMs as number) >= 0 &&
      typeof parsed.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(parsed.id)
      ? { createdAtMs: parsed.createdAtMs as number, id: parsed.id }
      : false;
  } catch { return false; }
}

function encodeCursor(snapshot: FirebaseFirestore.QueryDocumentSnapshot): string | null {
  const createdAt = snapshot.get('createdAt');
  const createdAtMs = createdAt && typeof createdAt.toMillis === 'function'
    ? createdAt.toMillis()
    : typeof createdAt === 'string' ? Date.parse(createdAt) : NaN;
  if (!Number.isSafeInteger(createdAtMs) || createdAtMs < 0) return null;
  return Buffer.from(JSON.stringify({ createdAtMs, id: snapshot.id })).toString('base64url');
}

function includesSearch(value: unknown, search: string) {
  return typeof value === 'string' && value.toLocaleLowerCase().includes(search.toLocaleLowerCase());
}

function matches(record: Record<string, unknown>, id: string, filters: {
  orderReference: string; returnReference: string; reason: string;
}) {
  if (filters.orderReference && !includesSearch(record.orderNumber, filters.orderReference) && !includesSearch(record.orderId, filters.orderReference)) return false;
  if (filters.returnReference && !id.toLocaleLowerCase().includes(filters.returnReference.toLocaleLowerCase())) return false;
  if (filters.reason && record.reasonCode !== filters.reason) return false;
  return true;
}

export async function GET(request: NextRequest) {
  if (!await requireServerRole(request, ['admin'])) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  const params = request.nextUrl.searchParams;
  const selectedState = params.get('state') || 'all';
  const pageSizeValue = params.get('pageSize') || '25';
  const pageSize = Number(pageSizeValue);
  const fromDate = parseDate(params.get('from'));
  const toDate = parseDate(params.get('to'), true);
  const cursor = decodeCursor(params.get('cursor'));
  const reason = params.get('reason') || '';
  const orderReference = (params.get('orderReference') || '').trim();
  const returnReference = (params.get('returnReference') || '').trim();
  if ((selectedState !== 'all' && !RETURN_CASE_STATES.includes(selectedState as ReturnCaseState)) ||
      !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE ||
      fromDate === false || toDate === false || (fromDate instanceof Date && toDate instanceof Date && fromDate >= toDate) ||
      cursor === false || orderReference.length > 100 || returnReference.length > 100 ||
      (reason && !['damaged', 'defective', 'wrong_item', 'other'].includes(reason))) {
    return NextResponse.json({ error: 'Invalid return queue filters or pagination values.' }, { status: 400 });
  }

  try {
    const collection = adminDb.collection('returnRequests');
    const countEntries = await Promise.all(RETURN_CASE_STATES.map(async (state) => {
      const result = await collection.where('state', '==', state).count().get();
      return [state, result.data().count] as const;
    }));
    const counts = Object.fromEntries(countEntries) as Record<ReturnCaseState, number>;
    let query: FirebaseFirestore.Query = collection;
    if (selectedState !== 'all') query = query.where('state', '==', selectedState);
    if (fromDate) query = query.where('createdAt', '>=', Timestamp.fromDate(fromDate));
    if (toDate) query = query.where('createdAt', '<', Timestamp.fromDate(toDate));
    query = query.orderBy('createdAt', 'desc').orderBy(FieldPath.documentId(), 'desc');
    if (cursor) query = query.startAfter(Timestamp.fromMillis(cursor.createdAtMs), cursor.id);

    const matchesFound: Array<{ doc: FirebaseFirestore.QueryDocumentSnapshot; record: Record<string, unknown> }> = [];
    let scanned = 0;
    let done = false;
    let lastScanned: FirebaseFirestore.QueryDocumentSnapshot | null = null;
    while (scanned < MAX_SCAN_PER_REQUEST && matchesFound.length <= pageSize && !done) {
      const limit = Math.min(SCAN_BATCH, MAX_SCAN_PER_REQUEST - scanned);
      const snapshot = await query.limit(limit).get();
      if (snapshot.empty) { done = true; break; }
      let reachedPagePlusOne = false;
      for (const doc of snapshot.docs) {
        scanned += 1;
        lastScanned = doc;
        const record = doc.data();
        if (matches(record, doc.id, { orderReference, returnReference, reason })) {
          matchesFound.push({ doc, record });
          if (matchesFound.length > pageSize) { reachedPagePlusOne = true; break; }
        }
      }
      if (reachedPagePlusOne) { done = false; break; }
      query = query.startAfter(snapshot.docs[snapshot.docs.length - 1]);
      if (snapshot.size < limit) done = true;
    }

    const hasMoreMatches = matchesFound.length > pageSize;
    const visible = matchesFound.slice(0, pageSize);
    const nextCursor = hasMoreMatches
      ? encodeCursor(visible[visible.length - 1].doc)
      : !done && lastScanned ? encodeCursor(lastScanned) : null;
    const returns = await Promise.all(visible.map(async ({ doc, record }) => {
      const itemSnapshot = await collection.doc(doc.id).collection('items').get();
      return projectAdminReturnListItem(record, doc.id, itemSnapshot.docs.map((item) => item.data()));
    }));
    return NextResponse.json({ returns, counts, nextCursor }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Return review queue could not be loaded.' }, { status: 503 });
  }
}
