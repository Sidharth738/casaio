import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerRole } from '@/lib/firebase/server-auth';
import { financeApproverMatches } from '@/lib/refunds/manual-refunds';
import { listAdminSettlements, listSupplierEarningCandidates, recordManualSupplierSettlement, recordSupplierEarning } from '@/lib/suppliers/settlement-store';
import { validateBiweeklyPeriod } from '@/lib/suppliers/settlement-model';

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const admin = await requireServerRole(request, ['admin']);
  if (!admin) return NextResponse.json({ error: 'Admin authorization required' }, { status: 403 });
  try {
    const params = request.nextUrl.searchParams;
    const supplierId = params.get('supplierId') || undefined;
    const periodStart = params.get('periodStart') || undefined;
    const periodEnd = params.get('periodEnd') || undefined;
    if ((periodStart || periodEnd) && !validateBiweeklyPeriod(periodStart, periodEnd)) {
      return NextResponse.json({ error: 'Choose a valid 14-day UTC settlement period.' }, { status: 400 });
    }
    const [candidateResult, settlements] = await Promise.all([
      listSupplierEarningCandidates({ db: adminDb, supplierId, limit: 50 }),
      listAdminSettlements(adminDb),
    ]);
    const candidates = candidateResult.candidates.filter((candidate) => {
      if (!periodStart || !periodEnd || typeof candidate.readyAfter !== 'string') return true;
      return candidate.readyAfter >= periodStart && candidate.readyAfter < periodEnd;
    });
    return NextResponse.json({
      candidates,
      settlements: settlements.filter((settlement) => (!supplierId || settlement.supplierId === supplierId) &&
        (!periodStart || settlement.periodStart === periodStart && settlement.periodEnd === periodEnd)),
      truncated: candidateResult.truncated,
      canRecordFinanceActions: financeApproverMatches(admin.uid),
      financeActionConfigured: Boolean(process.env.CASAIO_FINANCE_APPROVER_UID),
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Supplier settlement records could not be loaded.' }, { status: 503 });
  }
}

export async function POST(request: NextRequest) {
  const admin = await requireServerRole(request, ['admin']);
  if (!admin) return NextResponse.json({ error: 'Admin authorization required' }, { status: 403 });
  const approverUid = process.env.CASAIO_FINANCE_APPROVER_UID;
  if (!approverUid) return NextResponse.json({ error: 'Finance approver is not configured.' }, { status: 503 });
  if (!financeApproverMatches(admin.uid, approverUid)) return NextResponse.json({ error: 'Finance approver authorization required.' }, { status: 403 });
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ error: 'Invalid request.' }, { status: 400 });
  try {
    const result = body.action === 'record_earning'
      ? await recordSupplierEarning({
          orderId: String(body.orderId || ''), itemId: String(body.itemId || ''),
          unitIndex: typeof body.unitIndex === 'number' ? body.unitIndex : Number.NaN,
          amountPaise: typeof body.amountPaise === 'number' ? body.amountPaise : Number.NaN,
          reason: String(body.reason || ''), evidenceReference: String(body.evidenceReference || ''),
          accountingEvidenceReference: String(body.accountingEvidenceReference || ''),
        }, admin.uid)
      : body.action === 'record_settlement'
        ? await recordManualSupplierSettlement({
            actionId: request.headers.get('idempotency-key') || '', supplierId: String(body.supplierId || ''),
            earningIds: Array.isArray(body.earningIds) && body.earningIds.every((value) => typeof value === 'string')
              ? body.earningIds as string[] : ['invalid'],
            periodStart: String(body.periodStart || ''), periodEnd: String(body.periodEnd || ''),
            settlementReference: String(body.settlementReference || ''), evidenceReference: String(body.evidenceReference || ''),
            reason: String(body.reason || ''),
          }, admin.uid)
        : { kind: 'invalid' as const };
    if (result.kind === 'invalid') return NextResponse.json({ error: 'Required settlement details are invalid.' }, { status: 400 });
    if (result.kind === 'blocked') return NextResponse.json({ error: 'The earning is not currently eligible; review the item and refresh.' }, { status: 409 });
    if (result.kind === 'conflict' || result.kind === 'idempotency_conflict') return NextResponse.json({ error: 'The existing financial record conflicts with this request.' }, { status: 409 });
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Supplier settlement action could not be recorded.' }, { status: 503 });
  }
}
