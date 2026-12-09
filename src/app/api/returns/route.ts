import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerUser } from '@/lib/firebase/server-auth';
import { projectCustomerReturn, projectCustomerReturnItems } from '@/lib/returns/domain';

export async function GET(request: NextRequest) {
  const user = await requireServerUser(request);
  if (!user) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  try {
    const snapshot = await adminDb.collection('returnRequests').where('customerId', '==', user.uid)
      .orderBy('createdAt', 'desc').limit(50).get();
    const returns = await Promise.all(snapshot.docs.map(async (doc) => {
      const [record, items] = await Promise.all([
        Promise.resolve(projectCustomerReturn({ id: doc.id, ...doc.data() })),
        doc.ref.collection('items').get(),
      ]);
      return { ...record, items: projectCustomerReturnItems(items.docs.map((item) => item.data())) };
    }));
    return NextResponse.json({ returns }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Return requests could not be loaded.' }, { status: 503 });
  }
}
