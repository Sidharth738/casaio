'use client';

import React, { useId, useRef, useState } from 'react';
import Link from 'next/link';
import type { ReturnReasonCode } from '@/types/returns';
import { CustomerReturnApiError, submitCustomerReturn, type CustomerReturnSubmission } from '@/lib/returns/customer-api';
import { LEGACY_RETURN_SUPPORT_MESSAGE, RETURN_REASON_OPTIONS, validateReturnForm } from '@/lib/returns/customer-view';

export function ReturnRequestForm({ orderId, itemId, title, quantity }: {
  orderId: string; itemId?: string; title: string; quantity: number;
}) {
  const idPrefix = useId();
  const [expanded, setExpanded] = useState(false);
  const [reasonCode, setReasonCode] = useState<ReturnReasonCode>('damaged');
  const [description, setDescription] = useState('');
  const [unitIndexes, setUnitIndexes] = useState<number[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const [success, setSuccess] = useState<{ returnId: string; message: string } | null>(null);
  const retryRef = useRef<{ key: string; payload: CustomerReturnSubmission } | null>(null);
  const submittingRef = useRef(false);

  if (!itemId) {
    return <p className="mt-3 max-w-md text-xs text-amber-800" role="note">{LEGACY_RETURN_SUPPORT_MESSAGE}</p>;
  }

  const toggleUnit = (index: number) => {
    setUnitIndexes((current) => current.includes(index) ? current.filter((value) => value !== index) : [...current, index].sort((a, b) => a - b));
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submittingRef.current) return;
    setError(null);
    let attempt = retryRef.current;
    if (!attempt) {
      const validationError = validateReturnForm({ reasonCode, description, unitIndexes, quantity });
      if (validationError) { setError(validationError); return; }
      attempt = {
        key: crypto.randomUUID(),
        payload: {
          reasonCode,
          ...(description.trim() ? { description: description.trim() } : {}),
          items: [{ itemId, unitIndexes: [...unitIndexes] }],
        },
      };
      retryRef.current = attempt;
    }
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const result = await submitCustomerReturn(orderId, attempt.payload, attempt.key);
      retryRef.current = null;
      setUncertain(false);
      setSuccess({ returnId: result.returnId, message: result.message });
    } catch (cause) {
      const apiError = cause instanceof CustomerReturnApiError ? cause : null;
      setError(apiError?.message || 'Return request could not be recorded.');
      setUncertain(apiError?.uncertain ?? true);
      if (!apiError?.uncertain) retryRef.current = null;
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <section className="mt-3 rounded-lg border border-zinc-200 p-3 sm:p-4" aria-label={`Return request for ${title}`}>
      <button type="button" className="min-h-10 rounded-md border border-zinc-300 px-3 py-2 text-sm font-medium text-zinc-800 hover:bg-zinc-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-orange-700" onClick={() => setExpanded((value) => !value)} aria-expanded={expanded}>
        Request return
      </button>
      {expanded && !success && (
        <form className="mt-4 space-y-4" onSubmit={handleSubmit} aria-busy={submitting}>
          <fieldset disabled={submitting || uncertain} className="space-y-3">
            <legend className="text-sm font-semibold text-zinc-900">Select the units you want to request a return for</legend>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {Array.from({ length: Math.max(0, Math.min(quantity, 100)) }, (_, index) => {
                const checkboxId = `${idPrefix}-unit-${index}`;
                return <label key={index} htmlFor={checkboxId} className="flex min-h-11 items-center gap-3 rounded-md border border-zinc-200 px-3 py-2 text-sm text-zinc-700">
                  <input id={checkboxId} type="checkbox" checked={unitIndexes.includes(index)} onChange={() => toggleUnit(index)} className="h-4 w-4 accent-orange-700" />
                  Unit {index + 1}
                </label>;
              })}
            </div>
            {quantity > 100 && <p className="text-xs text-zinc-600">For large quantities, contact support to select units.</p>}
            <label htmlFor={`${idPrefix}-reason`} className="block text-sm font-medium text-zinc-800">Reason</label>
            <select id={`${idPrefix}-reason`} value={reasonCode} onChange={(event) => setReasonCode(event.target.value as ReturnReasonCode)} className="min-h-11 w-full rounded-md border border-zinc-300 bg-white px-3 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-orange-700">
              {RETURN_REASON_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
            <label htmlFor={`${idPrefix}-description`} className="block text-sm font-medium text-zinc-800">Details {reasonCode === 'other' ? '(required)' : '(optional)'}</label>
            <textarea id={`${idPrefix}-description`} value={description} onChange={(event) => setDescription(event.target.value)} maxLength={1000} rows={4} aria-describedby={`${idPrefix}-description-help`} className="w-full rounded-md border border-zinc-300 px-3 py-2 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-orange-700" placeholder="Tell us a little more about the issue." />
            <p id={`${idPrefix}-description-help`} className="text-xs text-zinc-500">For “Other”, enter at least 10 characters. Maximum 1,000 characters.</p>
          </fieldset>
          <p className="text-xs text-zinc-600">Requests are reviewed by Casaio. Approval does not mean a refund has been issued.</p>
          {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
          {uncertain && <p role="status" className="text-sm text-amber-900">Your request may have been recorded. Check <Link href="/account/returns" className="underline">Return History</Link> before retrying. A retry will reuse the same request key.</p>}
          <button type="submit" disabled={submitting} className="min-h-11 rounded-md bg-zinc-900 px-4 py-2 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-orange-700">
            {submitting ? 'Submitting…' : uncertain ? 'Retry request safely' : 'Submit return request'}
          </button>
        </form>
      )}
      {success && <div className="mt-4 space-y-2" role="status"><p className="text-sm text-emerald-800">{success.message}</p><Link href={`/account/returns/${encodeURIComponent(success.returnId)}`} className="text-sm font-medium text-orange-800 underline">View return request</Link><p className="text-xs text-zinc-600">No refund has been initiated by this request.</p></div>}
    </section>
  );
}
