import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerUser } from '@/lib/firebase/server-auth';
import { projectCustomerReturn, projectCustomerReturnHistoryEvent } from '@/lib/returns/domain';

export async function GET(request: NextRequest, { params }: { params: Promise<{ returnId: string }> }) {
  const user = await requireServerUser(request);
  if (!user) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  const { returnId } = await params;
  if (!/^[a-f0-9]{64}$/.test(returnId)) return NextResponse.json({ error: 'Return request not found' }, { status: 404 });
  try {
    const ref = adminDb.collection('returnRequests').doc(returnId);
    const snapshot = await ref.get();
    if (!snapshot.exists || snapshot.data()?.customerId !== user.uid) return NextResponse.json({ error: 'Return request not found' }, { status: 404 });
    const [items, events] = await Promise.all([
      ref.collection('items').get(),
      ref.collection('events').orderBy('nextVersion', 'asc').get(),
    ]);
    return NextResponse.json({
      returnRequest: projectCustomerReturn({ id: snapshot.id, ...snapshot.data() }),
      items: items.docs.map((doc) => {
        const item = doc.data();
        return {
          title: typeof item.title === 'string' ? item.title : 'Order item',
          variantSku: typeof item.variantSku === 'string' ? item.variantSku : undefined,
          unitIndex: Number.isSafeInteger(item.unitIndex) ? item.unitIndex : undefined,
        };
      }),
      history: events.docs.map((doc) => {
        return projectCustomerReturnHistoryEvent(doc.data());
      }).filter((event): event is NonNullable<typeof event> => event !== null),
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Return request could not be loaded.' }, { status: 503 });
  }
}
