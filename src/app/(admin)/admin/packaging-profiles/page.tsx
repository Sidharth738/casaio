'use client';

import { useEffect, useState } from 'react';
import { PACKAGING_PROFILE_IDS, PACKAGING_PROFILE_NAMES, type PackagingProfileId } from '@/lib/products/packaging-profiles';

type ProfileRow = {
  id: PackagingProfileId;
  displayName: string;
  isConfigured: boolean;
  isActive: boolean;
  configurationVersion: number;
  lengthCm?: number;
  widthCm?: number;
  heightCm?: number;
  tareWeightKg?: number;
  maxSupportedGrossWeightKg?: number;
};

const emptyProfile = (id: PackagingProfileId): ProfileRow => ({
  id,
  displayName: PACKAGING_PROFILE_NAMES[id],
  isConfigured: false,
  isActive: false,
  configurationVersion: 0,
});

export default function PackagingProfilesPage() {
  const [profiles, setProfiles] = useState<ProfileRow[]>(PACKAGING_PROFILE_IDS.map(emptyProfile));
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState<PackagingProfileId | null>(null);
  const [message, setMessage] = useState('');

  async function refresh() {
    setLoading(true);
    try {
      const response = await fetch('/api/admin/packaging-profiles', { cache: 'no-store' });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || 'Could not load packaging profiles.');
      setProfiles(PACKAGING_PROFILE_IDS.map((id) => body.profiles?.find((profile: ProfileRow) => profile.id === id) || emptyProfile(id)));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not load packaging profiles.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const response = await fetch('/api/admin/packaging-profiles', { cache: 'no-store' });
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || 'Could not load packaging profiles.');
        if (active) setProfiles(PACKAGING_PROFILE_IDS.map((id) => body.profiles?.find((profile: ProfileRow) => profile.id === id) || emptyProfile(id)));
      } catch (error) {
        if (active) setMessage(error instanceof Error ? error.message : 'Could not load packaging profiles.');
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => { active = false; };
  }, []);

  function update(id: PackagingProfileId, patch: Partial<ProfileRow>) {
    setProfiles((current) => current.map((profile) => profile.id === id ? { ...profile, ...patch } : profile));
  }

  async function save(profile: ProfileRow) {
    const values = [profile.lengthCm, profile.widthCm, profile.heightCm, profile.tareWeightKg, profile.maxSupportedGrossWeightKg];
    if (values.some((value) => typeof value !== 'number' || !Number.isFinite(value) || value <= 0)) {
      setMessage(`${profile.displayName}: enter positive finite measurements for every field.`);
      return;
    }
    if (profile.maxSupportedGrossWeightKg! <= profile.tareWeightKg!) {
      setMessage(`${profile.displayName}: maximum gross weight must exceed packaging tare weight.`);
      return;
    }
    setSaving(profile.id); setMessage('');
    try {
      const response = await fetch(`/api/admin/packaging-profiles/${profile.id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: profile.configurationVersion,
          configuration: {
            lengthCm: profile.lengthCm,
            widthCm: profile.widthCm,
            heightCm: profile.heightCm,
            tareWeightKg: profile.tareWeightKg,
            maxSupportedGrossWeightKg: profile.maxSupportedGrossWeightKg,
            isActive: profile.isActive,
          },
        }),
      });
      const body = await response.json();
      if (!response.ok) {
        if (response.status === 409) await refresh();
        throw new Error(body.error || 'Could not save packaging profile.');
      }
      setMessage(`${profile.displayName} saved as configuration version ${body.profile.configurationVersion}.`);
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not save packaging profile.');
    } finally {
      setSaving(null);
    }
  }

  return <main className="mx-auto max-w-5xl space-y-6 p-6">
    <header>
      <h1 className="text-2xl font-semibold">Standard Packaging Profiles</h1>
      <p className="mt-2 text-sm text-zinc-600">Configure profile measurements centrally. No dimensions or weights are prefilled; an unconfigured profile cannot be assigned or used in shipment readiness.</p>
    </header>
    {message && <p role="status" className="rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">{message}</p>}
    {loading && <p className="text-sm text-zinc-500">Loading profiles…</p>}
    <div className="grid gap-5 lg:grid-cols-3">
      {profiles.map((profile) => <section key={profile.id} className="space-y-4 rounded-xl border bg-white p-5">
        <div className="flex items-start justify-between gap-3">
          <div><h2 className="text-lg font-semibold">{profile.displayName}</h2><p className="text-xs text-zinc-500">{profile.isConfigured ? `Configured · version ${profile.configurationVersion}` : 'Not configured'}</p></div>
          <span className={`rounded-full px-2 py-1 text-xs ${profile.isConfigured && profile.isActive ? 'bg-emerald-50 text-emerald-700' : 'bg-zinc-100 text-zinc-600'}`}>{profile.isActive && profile.isConfigured ? 'Active' : 'Inactive'}</span>
        </div>
        <div className="grid grid-cols-2 gap-3">
          {([
            ['lengthCm', 'Length (cm)'], ['widthCm', 'Width (cm)'], ['heightCm', 'Height (cm)'],
            ['tareWeightKg', 'Tare (kg)'], ['maxSupportedGrossWeightKg', 'Maximum gross (kg)'],
          ] as const).map(([field, label]) => <label key={field} className="text-xs text-zinc-600">
            {label}<input aria-label={`${profile.displayName} ${label}`} type="number" min="0.001" step="any" value={profile[field] ?? ''}
              onChange={(event) => update(profile.id, { [field]: event.target.value === '' ? undefined : Number(event.target.value) })}
              className="mt-1 w-full rounded border px-3 py-2 text-sm text-zinc-900" />
          </label>)}
        </div>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={profile.isActive} onChange={(event) => update(profile.id, { isActive: event.target.checked })} />Active for product assignments</label>
        <button type="button" disabled={loading || saving !== null} onClick={() => void save(profile)} className="rounded bg-zinc-900 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
          {saving === profile.id ? 'Saving…' : 'Save profile'}
        </button>
      </section>)}
    </div>
  </main>;
}
