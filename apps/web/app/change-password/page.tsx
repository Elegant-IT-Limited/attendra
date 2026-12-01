// SPDX-License-Identifier: AGPL-3.0-only
'use client';
import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { AuthCard } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Alert } from '@/components/ui/feedback';
import { Field, PasswordInput } from '@/components/ui/input';
import { useMe } from '@/lib/api';
import { authClient } from '@/lib/auth-client';
import { signOutAndLeave } from '@/lib/next';

/**
 * First sign-in with a temporary password: the person picks their own before
 * anything else, two-step sign-in included, so whoever read the temporary one out
 * never holds a working password for them. Also where anyone changes their own
 * password, from Your account. Every other session ends when it is saved.
 */
export default function ChangePassword() {
  const queries = useQueryClient();
  const me = useMe();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  // a problem with one field is said under it (D1); one with no field (the connection) under the form
  const [error, setErrorState] = useState<{ field: 'current' | 'next' | 'again' | null; message: string } | null>(null);
  const setError = (message: string | null, field: 'current' | 'next' | 'again' | null = null) => setErrorState(message ? { field, message } : null);
  const [busy, setBusy] = useState(false);

  // anyone else changing theirs, from Your account
  const temporary = me.data?.user.mustChangePassword ?? true;
  const signOut = () => signOutAndLeave(() => authClient.signOut());

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (next.length < 12) return setError('Use at least 12 characters. A short sentence works well.', 'next');
    if (next !== again) return setError('The two new passwords are not the same.', 'again');
    if (next.length > 128) return setError('Use at most 128 characters.', 'next');
    setBusy(true);
    const res = await authClient.changePassword({ currentPassword: current, newPassword: next, revokeOtherSessions: true }).catch(() => null);
    setBusy(false);
    if (!res) return setError('Attendra could not be reached. Check your connection and try again.');
    if (res.error) {
      const code = (res.error as { error?: string; code?: string });
      if (code.error === 'same_password') return setError(`Choose a new password, not the ${temporary ? 'one you were given' : 'one you have now'}.`, 'next');
      if (code.code === 'PASSWORD_TOO_SHORT') return setError('Use at least 12 characters.', 'next');
      if (code.code === 'PASSWORD_TOO_LONG') return setError('Use at most 128 characters.', 'next');
      return res.error.status === 400 || res.error.status === 401
        ? setError(temporary ? 'The temporary password is not right. Check it, or ask your practice manager for a new one.' : 'Your current password is not right.', 'current')
        : setError('The password was not changed. Try again in a moment.');
    }
    await queries.invalidateQueries({ queryKey: ['me'] });
    // a first password: the home page sends them on (two-step setup, or where they were going)
    window.location.assign(temporary ? '/' : '/profile?changed=1');
  }

  return (
    <AuthCard title={temporary ? 'Choose your own password' : 'Change your password'} pending={me.isPending}
      subtitle={temporary ? 'You signed in with a temporary password. Replace it before you do anything else.' : 'Every other place you are signed in is signed out when you save.'}
      footer={temporary
        ? <button type="button" className="text-text-muted underline-offset-4 hover:underline" onClick={signOut}>Sign out</button>
        : <a className="font-medium text-primary underline-offset-4 hover:underline" href="/profile">Back to your profile</a>}>
      <form onSubmit={submit} className="space-y-4">
        <Field label={temporary ? 'Temporary password' : 'Current password'} id="current" error={error?.field === 'current' ? error.message : undefined}>
          {(f) => <PasswordInput {...f} autoComplete="current-password" required value={current} onChange={(e) => setCurrent(e.target.value)} />}
        </Field>
        <Field label="New password" id="next" hint="At least 12 characters. Only you should know it." error={error?.field === 'next' ? error.message : undefined}>
          {(f) => <PasswordInput {...f} autoComplete="new-password" required minLength={12} value={next} onChange={(e) => setNext(e.target.value)} />}
        </Field>
        <Field label="New password again" id="again" error={error?.field === 'again' ? error.message : undefined}>
          {(f) => <PasswordInput {...f} autoComplete="new-password" required value={again} onChange={(e) => setAgain(e.target.value)} />}
        </Field>
        {error && !error.field && <Alert tone="danger">{error.message}</Alert>}
        <Button type="submit" className="w-full" disabled={busy}>{busy ? 'Saving…' : 'Save my password'}</Button>
      </form>
    </AuthCard>
  );
}
