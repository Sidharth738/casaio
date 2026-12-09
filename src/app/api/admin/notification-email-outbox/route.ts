import { NextRequest, NextResponse } from 'next/server';
import { requireServerRole } from '@/lib/firebase/server-auth';
import { listCustomerNotificationEmailOutbox, retryCustomerNotificationEmail } from '@/lib/notifications/customer-lifecycle';

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const admin = await requireServerRole(request, ['admin']);
  if (!admin) return NextResponse.json({ error: 'Admin authorization required' }, { status: 403 });
  try {
    return NextResponse.json({ records: await listCustomerNotificationEmailOutbox() }, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch {
    return NextResponse.json({ error: 'Notification delivery status could not be loaded.' }, { status: 503 });
  }
}

export async function POST(request: NextRequest) {
  const admin = await requireServerRole(request, ['admin']);
  if (!admin) return NextResponse.json({ error: 'Admin authorization required' }, { status: 403 });
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body.outboxId !== 'string' || !/^[a-f0-9]{64}$/.test(body.outboxId)) {
    return NextResponse.json({ error: 'A valid notification outbox reference is required.' }, { status: 400 });
  }
  try {
    const result = await retryCustomerNotificationEmail(body.outboxId);
    if (result.kind === 'invalid') return NextResponse.json({ error: 'Invalid notification outbox reference.' }, { status: 400 });
    if (result.kind === 'not_retryable') return NextResponse.json({ state: result.state }, { status: 409 });
    return NextResponse.json({ state: result.state }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Notification email could not be retried.' }, { status: 503 });
  }
}
