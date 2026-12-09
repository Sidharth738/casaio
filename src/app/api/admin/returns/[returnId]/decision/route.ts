import { NextRequest, NextResponse } from 'next/server';
import type { ReturnCaseState } from '@/types/returns';
import { adminDb } from '@/lib/firebase/admin';
import { requireServerRole } from '@/lib/firebase/server-auth';
import { transitionReturnRequest } from '@/lib/returns/repository';
import { notifyReturnDecision } from '@/lib/notifications/customer-lifecycle';

const STATES: ReturnCaseState[] = ['requested', 'under_review', 'approved', 'rejected', 'evidence_review', 'closed'];

export async function POST(request: NextRequest, { params }: { params: Promise<{ returnId: string }> }) {
  const admin = await requireServerRole(request, ['admin']);
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  const { returnId } = await params;
  if (!/^[a-f0-9]{64}$/.test(returnId)) return NextResponse.json({ error: 'Return request not found' }, { status: 404 });
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || !STATES.includes(body.nextState as ReturnCaseState) || !Number.isSafeInteger(body.expectedVersion) ||
      typeof body.reason !== 'string' || body.reason.trim().length < 10 || body.reason.trim().length > 500 ||
      (body.evidenceReference !== undefined && typeof body.evidenceReference !== 'string')) {
    return NextResponse.json({ error: 'A valid target state, current version, and 10–500 character reason are required.' }, { status: 400 });
  }
  try {
    const result = await transitionReturnRequest(adminDb, {
      returnId, expectedVersion: body.expectedVersion as number, nextState: body.nextState as ReturnCaseState,
      actor: { uid: admin.uid, role: 'admin' }, reason: body.reason,
      ...(typeof body.evidenceReference === 'string' ? { evidenceReference: body.evidenceReference } : {}),
    });
    if (result.kind === 'not_found') return NextResponse.json({ error: 'Return request not found' }, { status: 404 });
    if (result.kind === 'conflict') {
      try {
        const current = await adminDb.collection('returnRequests').doc(returnId).get();
        if (Number.isSafeInteger(current.data()?.stateVersion)) await notifyReturnDecision(returnId, current.data()!.stateVersion as number);
      } catch { /* Retry the persisted notification on the next admin refresh if needed. */ }
      return NextResponse.json({ error: 'Return request changed. Refresh before deciding.' }, { status: 409 });
    }
    if (result.kind !== 'transitioned') return NextResponse.json({ error: 'This return transition is not allowed or lacks required evidence.' }, { status: 400 });
    try { await notifyReturnDecision(returnId, result.stateVersion); } catch { /* Persisted return decision remains authoritative. */ }
    return NextResponse.json({ state: result.state, stateVersion: result.stateVersion }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Return decision could not be recorded.' }, { status: 503 });
  }
}
