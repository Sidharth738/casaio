'use client';

import React, { createContext, useContext, useEffect, useState, useCallback, useMemo, useRef } from 'react';
import type { ActionCodeSettings, User } from 'firebase/auth';
import type { Firestore } from 'firebase/firestore';
import { UserProfile, UserRole } from '@/types/user';
import { getVerificationDeliveryMessage, type VerificationDelivery } from '@/lib/auth/verification-delivery';
import { createProfileBootstrapLoader, getProfileFailureCategory } from '@/lib/auth/profile-bootstrap';
import { persistPolicyAcceptance } from '@/lib/auth/policy-acceptance-client';
import { assertPolicyAcknowledged, type PolicyAcceptanceMethod } from '@/lib/auth/policy-acceptance';

interface AuthContextType {
  user: UserProfile | null;
  firebaseUser: User | null;
  role: UserRole;
  isLoading: boolean;
  isAuthenticated: boolean;
  policyAcceptanceRequired: boolean;
  loginWithEmail: (email: string, pass: string) => Promise<UserRole>;
  registerWithEmail: (email: string, pass: string, name: string, policiesAcknowledged: boolean) => Promise<{ verificationDelivery: VerificationDelivery; profileSaved: boolean }>;
  loginWithGoogle: () => Promise<UserRole>;
  registerWithGoogle: (policiesAcknowledged: boolean) => Promise<UserRole>;
  completePolicyAcceptance: (policiesAcknowledged: boolean) => Promise<UserRole>;
  logout: () => Promise<void>;
  resetPassword: (email: string) => Promise<void>;
  resendVerificationEmail: (email: string, password: string) => Promise<VerificationDelivery>;
  refreshSession: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

type FirebaseAuthApi = typeof import('firebase/auth');
type FirebaseFirestoreApi = typeof import('firebase/firestore');

interface FirebaseServices {
  authApi: FirebaseAuthApi;
  firestoreApi: FirebaseFirestoreApi;
  auth: import('firebase/auth').Auth;
  db: Firestore;
  isFirebaseEmulatorMode: boolean;
}

let firebaseServicesPromise: Promise<FirebaseServices> | undefined;

function getFirebaseServices() {
  firebaseServicesPromise ??= Promise.all([
    import('firebase/auth'),
    import('firebase/firestore'),
    import('@/lib/firebase/client'),
  ]).then(([authApi, firestoreApi, client]) => ({
    authApi,
    firestoreApi,
    auth: client.auth,
    db: client.db,
    isFirebaseEmulatorMode: client.isFirebaseEmulatorMode,
  }));

  return firebaseServicesPromise;
}

function getActionCodeSettings(continuePath: string): ActionCodeSettings {
  return {
    url: new URL(continuePath, window.location.origin).toString(),
    handleCodeInApp: false,
  };
}

async function sendVerificationEmail(user: User): Promise<VerificationDelivery> {
  const { authApi, isFirebaseEmulatorMode } = await getFirebaseServices();
  try {
    await authApi.sendEmailVerification(user, getActionCodeSettings('/login?verified=1'));
  } catch (error) {
    const code = (error as { code?: string }).code;
    // A misconfigured authorized continue URL should not prevent Firebase from
    // sending its standard verification link, which still verifies the account.
    if (code !== 'auth/unauthorized-continue-uri' && code !== 'auth/invalid-continue-uri') throw error;
    console.warn('Custom verification return URL was rejected; sending the standard Firebase verification link instead.');
    await authApi.sendEmailVerification(user);
  }
  return isFirebaseEmulatorMode ? 'emulator' : 'email';
}

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [user, setUser] = useState<UserProfile | null>(null);
  const [role, setRole] = useState<UserRole>('customer');
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [policyAcceptanceRequired, setPolicyAcceptanceRequired] = useState(false);
  const authOperationInProgress = useRef(false);

  const logProfileBootstrapFailure = useCallback((stage: 'session' | 'profile', error: unknown) => {
    if (process.env.NODE_ENV === 'production') return;
    const fallback = stage === 'session' ? 'session-failed' : 'profile-failed';
    const category = getProfileFailureCategory(error, fallback);
    console.warn(`Firebase ${stage} bootstrap failed (category: ${category}).`);
  }, []);

  // Sync token with server session cookie
  const syncServerSession = useCallback(async (fbUser: User | null) => {
    if (fbUser) {
      const idToken = await fbUser.getIdToken(true);
      const response = await fetch('/api/auth/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        const error = new Error(data?.error || 'Could not establish a secure session. Please try again.') as Error & { code?: string };
        error.code = data?.code;
        throw error;
      }
      return await response.json() as { success: boolean; user: { uid: string; email: string | null; role: UserRole } };
    } else {
      const response = await fetch('/api/auth/logout', { method: 'POST' });
      if (!response.ok) throw new Error('Could not end the server session. Please try again.');
    }
  }, []);

  const establishSession = useCallback(async (fbUser: User) => {
    try {
      await syncServerSession(fbUser);
      setPolicyAcceptanceRequired(false);
    } catch (error) {
      if ((error as { code?: string })?.code === 'auth/policy-acceptance-required') {
        setUser(null);
        setFirebaseUser(fbUser);
        setRole('customer');
        setPolicyAcceptanceRequired(true);
        throw error;
      }
      setUser(null);
      setFirebaseUser(null);
      setRole('customer');
      const { authApi, auth } = await getFirebaseServices();
      await authApi.signOut(auth);
      throw error;
    }
  }, [syncServerSession]);

  // Fetch or create Firestore user profile
  const fetchUserProfile = useCallback(async (fbUser: User): Promise<UserProfile> => {
    const { firestoreApi, db } = await getFirebaseServices();
    const userDocRef = firestoreApi.doc(db, 'users', fbUser.uid);
    const userDoc = await firestoreApi.getDoc(userDocRef);

    if (!userDoc.exists()) {
      throw Object.assign(new Error('The authenticated user profile was not initialized.'), {
        code: 'profile-missing',
      });
    }

    const data = userDoc.data() as UserProfile;
    return {
      ...data,
      uid: fbUser.uid,
      email: fbUser.email || data.email,
      displayName: data.displayName || fbUser.displayName || 'Customer',
      photoURL: fbUser.photoURL || data.photoURL || null,
      role: data.role || 'customer',
      status: data.status || 'active',
    };
  }, []);

  // The verified session route is the sole profile-bootstrap authority. It
  // verifies the token and creates a missing profile with the Admin SDK before
  // the client reads it. Concurrent callers for the same UID share this work.
  const loadAuthenticatedProfile = useMemo(() => createProfileBootstrapLoader(
    async (fbUser: User) => {
      try {
        await establishSession(fbUser);
      } catch (error) {
        logProfileBootstrapFailure('session', error);
        const code = (error as { code?: string })?.code;
        if (code === 'auth/email-not-verified' || code === 'auth/policy-acceptance-required') throw error;
        throw Object.assign(new Error('Could not establish a secure session.'), {
          code: 'auth/session-creation-failed',
          failureCategory: getProfileFailureCategory(error, 'session-failed'),
        });
      }
    },
    async (fbUser: User) => {
      try {
        return await fetchUserProfile(fbUser);
      } catch (error) {
        logProfileBootstrapFailure('profile', error);
        throw Object.assign(new Error('Could not load the authenticated user profile.'), {
          code: 'auth/profile-initialization-failed',
          failureCategory: getProfileFailureCategory(error, 'profile-failed'),
        });
      }
    },
  ), [establishSession, fetchUserProfile, logProfileBootstrapFailure]);

  // Listen to Auth State changes
  useEffect(() => {
    let unsubscribe = () => {};
    let disposed = false;

    void getFirebaseServices().then(({ authApi, auth }) => {
      if (disposed) return;
      unsubscribe = authApi.onAuthStateChanged(auth, async (fbUser) => {
      if (authOperationInProgress.current) return;
      setIsLoading(true);
      if (fbUser) {
        setFirebaseUser(fbUser);
        try {
          // The server enforces email verification and bootstraps missing
          // profiles before this client performs its read.
          const profile = await loadAuthenticatedProfile(fbUser);
          setUser(profile);
          setRole(profile.role);
          setPolicyAcceptanceRequired(false);
        } catch (error) {
          if ((error as { code?: string })?.code === 'auth/policy-acceptance-required') {
            setUser(null);
            setFirebaseUser(fbUser);
            setRole('customer');
            setPolicyAcceptanceRequired(true);
            setIsLoading(false);
            return;
          }
          // Keep authentication failures out of the Next error overlay. Only a
          // safe category is logged by the bootstrap callbacks above.
          setUser(null);
          setFirebaseUser(null);
          setRole('customer');
          setPolicyAcceptanceRequired(false);
          try {
            await authApi.signOut(auth);
            await syncServerSession(null);
          } catch (clearError) {
            logProfileBootstrapFailure('session', clearError);
          }
        }
      } else {
        setFirebaseUser(null);
        setUser(null);
        setRole('customer');
        setPolicyAcceptanceRequired(false);
      }
      setIsLoading(false);
      });
    });

    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [loadAuthenticatedProfile, logProfileBootstrapFailure, syncServerSession]);

  const loginWithEmail = async (email: string, pass: string) => {
    const { authApi, auth } = await getFirebaseServices();
    setIsLoading(true);
    setPolicyAcceptanceRequired(false);
    authOperationInProgress.current = true;
    try {
      const cred = await authApi.signInWithEmailAndPassword(auth, email, pass);
      if (!cred.user.emailVerified) {
        try {
          const profile = await loadAuthenticatedProfile(cred.user);
          if (profile.role !== 'admin') {
            throw Object.assign(new Error('Verify your email before signing in.'), { code: 'auth/email-not-verified' });
          }
          setUser(profile);
          setFirebaseUser(cred.user);
          setRole('admin');
          setPolicyAcceptanceRequired(false);
          return 'admin';
        } catch (cause) {
          const code = (cause as { code?: string })?.code;
          if (code === 'auth/policy-acceptance-required') {
            setUser(null);
            setFirebaseUser(cred.user);
            setRole('customer');
            setPolicyAcceptanceRequired(true);
            throw cause;
          }
          await authApi.signOut(auth);
          try { await syncServerSession(null); } catch (clearError) {
            console.error('Unable to clear rejected login session:', clearError);
          }
          if (code === 'auth/email-not-verified') {
            let verificationDelivery: VerificationDelivery = 'failed';
            try {
              verificationDelivery = await sendVerificationEmail(cred.user);
            } catch (emailError) {
              console.error('Unable to send verification email:', emailError);
            }
            const error = new Error(
              `Your email is not verified yet. ${getVerificationDeliveryMessage(verificationDelivery)}`
            ) as Error & { code: string; verificationDelivery: VerificationDelivery };
            error.code = 'auth/email-not-verified';
            error.verificationDelivery = verificationDelivery;
            throw error;
          }
          const error = new Error('Your credentials are valid, but we could not establish your secure session. Please try again.') as Error & { code: string; cause?: unknown };
          error.code = 'auth/session-creation-failed';
          error.cause = cause;
          throw error;
        }
      }
      let profile: UserProfile;
      try {
        profile = await loadAuthenticatedProfile(cred.user);
      } catch (cause) {
        if ((cause as { code?: string })?.code === 'auth/policy-acceptance-required') {
          setUser(null);
          setFirebaseUser(cred.user);
          setRole('customer');
          setPolicyAcceptanceRequired(true);
          throw cause;
        }
        await authApi.signOut(auth).catch(() => undefined);
        await syncServerSession(null).catch((error: unknown) => logProfileBootstrapFailure('session', error));
        const sessionFailure = (cause as { code?: string })?.code === 'auth/session-creation-failed';
        const error = new Error(sessionFailure
          ? 'Your credentials are valid, but we could not establish your secure session. Please try again.'
          : 'Your credentials are valid, but we could not load your user profile. Please try again.') as Error & { code: string };
        error.code = sessionFailure ? 'auth/session-creation-failed' : 'auth/profile-initialization-failed';
        throw error;
      }
      setUser(profile);
      setRole(profile.role);
      setPolicyAcceptanceRequired(false);
      return profile.role;
    } finally {
      authOperationInProgress.current = false;
      setIsLoading(false);
    }
  };

  const registerWithEmail = async (
    email: string,
    pass: string,
    displayName: string,
    policiesAcknowledged: boolean,
  ): Promise<{ verificationDelivery: VerificationDelivery; profileSaved: boolean }> => {
    assertPolicyAcknowledged(policiesAcknowledged);
    const { authApi, auth } = await getFirebaseServices();
    setIsLoading(true);
    authOperationInProgress.current = true;
    try {
      // This is the only step that determines whether registration itself failed.
      const cred = await authApi.createUserWithEmailAndPassword(auth, email, pass);

      // Acceptance is recorded only after Firebase has successfully created the account.
      try {
        await persistPolicyAcceptance(await cred.user.getIdToken(), 'email_password');
      } catch (error) {
        await authApi.signOut(auth).catch(() => undefined);
        await syncServerSession(null).catch((sessionError: unknown) => logProfileBootstrapFailure('session', sessionError));
        setUser(null);
        setFirebaseUser(null);
        setRole('customer');
        throw error;
      }

      // Follow-up operations can fail after Firebase has permanently created the account.
      // Report those outcomes separately so the UI never suggests the account is absent.
      let profileSaved = true;
      try {
        await authApi.updateProfile(cred.user, { displayName });
      } catch (error) {
        profileSaved = false;
        console.error('Account created, but the Firebase display name could not be saved:', error);
      }

      let verificationDelivery: VerificationDelivery = 'failed';
      try {
        verificationDelivery = await sendVerificationEmail(cred.user);
      } catch (error) {
        console.error('Account created, but the verification email could not be sent:', error);
      }

      setUser(null);
      setFirebaseUser(null);
      setRole('customer');
      try {
        await authApi.signOut(auth);
      } catch (error) {
        // The account and verification result are still valid; onAuthStateChanged
        // will reconcile local state if sign-out cannot complete immediately.
        console.error('Account created, but the temporary registration session could not be cleared:', error);
      }

      return { verificationDelivery, profileSaved };
    } finally {
      authOperationInProgress.current = false;
      setIsLoading(false);
    }
  };

  const authenticateWithGoogle = async (acceptanceMethod?: PolicyAcceptanceMethod) => {
    const { authApi, auth } = await getFirebaseServices();
    setIsLoading(true);
    if (!acceptanceMethod) setPolicyAcceptanceRequired(false);
    authOperationInProgress.current = true;
    try {
      const provider = new authApi.GoogleAuthProvider();
      const cred = await authApi.signInWithPopup(auth, provider);
      if (acceptanceMethod) {
        try {
          await persistPolicyAcceptance(await cred.user.getIdToken(), acceptanceMethod);
        } catch (cause) {
          await authApi.signOut(auth).catch(() => undefined);
          await syncServerSession(null).catch((error: unknown) => logProfileBootstrapFailure('session', error));
          setUser(null);
          setFirebaseUser(null);
          setRole('customer');
          throw Object.assign(new Error('Your Google account was created, but we could not save the policy acknowledgement. Sign in with this account, then review both policies and acknowledge them to complete setup.'), {
            code: 'auth/policy-acceptance-save-failed',
            cause,
          });
        }
      }

      let profile: UserProfile;
      try {
        profile = await loadAuthenticatedProfile(cred.user);
      } catch (cause) {
        if ((cause as { code?: string })?.code === 'auth/policy-acceptance-required') {
          setUser(null);
          setFirebaseUser(cred.user);
          setRole('customer');
          setPolicyAcceptanceRequired(true);
          throw cause;
        }
        await authApi.signOut(auth).catch(() => undefined);
        await syncServerSession(null).catch((error: unknown) => logProfileBootstrapFailure('session', error));
        const sessionFailure = (cause as { code?: string })?.code === 'auth/session-creation-failed';
        const error = new Error(sessionFailure
          ? 'Google sign-in succeeded, but we could not establish your secure session. Please try again.'
          : 'Google sign-in succeeded, but we could not load your user profile. Please try again.') as Error & { code: string; cause?: unknown };
        error.code = sessionFailure ? 'auth/session-creation-failed' : 'auth/profile-initialization-failed';
        error.cause = getProfileFailureCategory(cause, 'profile-failed');
        throw error;
      }

      setUser(profile);
      setRole(profile.role);
      setPolicyAcceptanceRequired(false);
      return profile.role;
    } finally {
      authOperationInProgress.current = false;
      setIsLoading(false);
    }
  };

  const loginWithGoogle = () => authenticateWithGoogle();

  const registerWithGoogle = (policiesAcknowledged: boolean) => {
    assertPolicyAcknowledged(policiesAcknowledged);
    return authenticateWithGoogle('google');
  };

  const completePolicyAcceptance = async (policiesAcknowledged: boolean): Promise<UserRole> => {
    assertPolicyAcknowledged(policiesAcknowledged);
    const { auth } = await getFirebaseServices();
    const pendingUser = firebaseUser || auth.currentUser;
    if (!pendingUser) {
      throw Object.assign(new Error('Sign in again to complete policy acknowledgement.'), {
        code: 'auth/policy-recovery-session-missing',
      });
    }

    setIsLoading(true);
    authOperationInProgress.current = true;
    try {
      const tokenResult = await pendingUser.getIdTokenResult();
      const firebaseClaims = tokenResult.claims.firebase as { sign_in_provider?: string } | undefined;
      const provider = firebaseClaims?.sign_in_provider;
      const method: PolicyAcceptanceMethod | null = provider === 'google.com'
        ? 'google'
        : provider === 'password'
          ? 'email_password'
          : null;
      if (!method) {
        throw new Error('This sign-in method cannot complete policy acknowledgement. Please contact Casaio.');
      }

      await persistPolicyAcceptance(await pendingUser.getIdToken(), method);
      const profile = await loadAuthenticatedProfile(pendingUser);
      setFirebaseUser(pendingUser);
      setUser(profile);
      setRole(profile.role);
      setPolicyAcceptanceRequired(false);
      return profile.role;
    } catch (error) {
      setPolicyAcceptanceRequired(true);
      throw error;
    } finally {
      authOperationInProgress.current = false;
      setIsLoading(false);
    }
  };

  const logout = async () => {
    const { authApi, auth } = await getFirebaseServices();
    setIsLoading(true);
    try {
      await authApi.signOut(auth);
      setUser(null);
      setFirebaseUser(null);
      setRole('customer');
      setPolicyAcceptanceRequired(false);
      // A regional preference belongs to the signed-in session. Clear it so
      // the next signed-out visitor starts with Casaio's default USD display.
      if (typeof window !== 'undefined') {
        window.localStorage.setItem('casaio-region', 'US');
      }
      await syncServerSession(null);
    } finally {
      setIsLoading(false);
    }
  };

  const resetPassword = async (email: string) => {
    const { authApi, auth } = await getFirebaseServices();
    await authApi.sendPasswordResetEmail(auth, email.trim(), getActionCodeSettings('/login'));
  };

  const resendVerificationEmail = async (email: string, password: string): Promise<VerificationDelivery> => {
    const { authApi, auth } = await getFirebaseServices();
    authOperationInProgress.current = true;
    let signedInForResend = false;
    try {
      const credential = await authApi.signInWithEmailAndPassword(auth, email.trim(), password);
      signedInForResend = true;
      if (credential.user.emailVerified) {
        throw Object.assign(new Error('This email is already verified. You can sign in now.'), {
          code: 'auth/email-already-verified',
        });
      }
      return await sendVerificationEmail(credential.user);
    } finally {
      try {
        if (signedInForResend && auth.currentUser) await authApi.signOut(auth);
      } finally {
        authOperationInProgress.current = false;
      }
    }
  };

  const refreshSession = async () => {
    if (firebaseUser) {
      const profile = await loadAuthenticatedProfile(firebaseUser);
      setUser(profile);
      setRole(profile.role);
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        firebaseUser,
        role,
        isLoading,
        isAuthenticated: !!user,
        policyAcceptanceRequired,
        loginWithEmail,
        registerWithEmail,
        loginWithGoogle,
        registerWithGoogle,
        completePolicyAcceptance,
        logout,
        resetPassword,
        resendVerificationEmail,
        refreshSession,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
