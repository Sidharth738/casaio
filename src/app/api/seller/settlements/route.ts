import { NextRequest, NextResponse } from 'next/server';
import { requireApprovedSeller } from '@/lib/seller/auth';
import { listSupplierOwnSettlementData } from '@/lib/suppliers/settlement-store';

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const auth = await requireApprovedSeller(request);
  if (auth instanceof NextResponse) return auth;
  if (auth.user.role !== 'seller') return NextResponse.json({ error: 'Supplier access required' }, { status: 403 });
  try {
    const data = await listSupplierOwnSettlementData(auth.user.uid);
    return NextResponse.json(data, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Supplier settlement history could not be loaded.' }, { status: 503 });
  }
}
