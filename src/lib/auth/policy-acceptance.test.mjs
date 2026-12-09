import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  assertPolicyAcknowledged,
  CURRENT_POLICY_VERSIONS,
  POLICY_ACKNOWLEDGEMENT_DEFAULT,
} from './policy-acceptance.ts';

test('registration policy acknowledgement defaults to unchecked', async () => {
  assert.equal(POLICY_ACKNOWLEDGEMENT_DEFAULT, false);
  const registrationPage = await readFile(resolve('src/app/(auth)/register/page.tsx'), 'utf8');
  assert.match(registrationPage, /useState\(POLICY_ACKNOWLEDGEMENT_DEFAULT\)/);
});

test('unchecked policy acknowledgement is rejected and checked acknowledgement passes', () => {
  assert.throws(() => assertPolicyAcknowledged(false), { code: 'auth/policy-acceptance-required' });
  assert.doesNotThrow(() => assertPolicyAcknowledged(true));
});

test('email and Google registration both pass through the same checked acknowledgement', async () => {
  const registrationPage = await readFile(resolve('src/app/(auth)/register/page.tsx'), 'utf8');
  const authContext = await readFile(resolve('src/context/AuthContext.tsx'), 'utf8');

  assert.match(registrationPage, /registerWithEmail\(email, password, displayName, agreeTerms\)/);
  assert.match(registrationPage, /registerWithGoogle\(agreeTerms\)/);
  assert.match(authContext, /const registerWithEmail = async \([\s\S]*?assertPolicyAcknowledged\(policiesAcknowledged\);/);
  assert.match(authContext, /const registerWithGoogle = \(policiesAcknowledged: boolean\) => \{\s*assertPolicyAcknowledged\(policiesAcknowledged\);/);
  assert.match(authContext, /persistPolicyAcceptance\(await cred\.user\.getIdToken\(\), 'email_password'\)/);
  assert.match(authContext, /persistPolicyAcceptance\(await cred\.user\.getIdToken\(\), acceptanceMethod\)/);
  assert.match(registrationPage, /href="\/terms"/);
  assert.match(registrationPage, /href="\/privacy"/);
});

test('a newly created account can recover after acceptance persistence fails', async () => {
  const authContext = await readFile(resolve('src/context/AuthContext.tsx'), 'utf8');
  const registrationPage = await readFile(resolve('src/app/(auth)/register/page.tsx'), 'utf8');
  const loginPage = await readFile(resolve('src/app/(auth)/login/page.tsx'), 'utf8');
  const emailRegistration = authContext.split('const registerWithEmail = async')[1].split('const authenticateWithGoogle')[0];

  assert.ok(emailRegistration.indexOf('createUserWithEmailAndPassword') < emailRegistration.indexOf('persistPolicyAcceptance'));
  assert.match(emailRegistration, /authApi\.signOut\(auth\)/);
  assert.doesNotMatch(emailRegistration, /deleteUser\(/);
  assert.match(registrationPage, /Your account was created, but we could not save the policy acknowledgement\. Sign in with this account/);
  assert.match(loginPage, /Complete policy acknowledgement/);
  assert.match(loginPage, /completePolicyAcceptance\(true\)/);
});

test('current accepted revisions correspond to the visible policy page revisions', async () => {
  assert.equal(CURRENT_POLICY_VERSIONS.terms, '2026-12-02');
  assert.equal(CURRENT_POLICY_VERSIONS.privacy, '2026-12-02');
  const terms = await readFile(resolve('src/app/(shop)/terms/page.tsx'), 'utf8');
  const privacy = await readFile(resolve('src/app/(shop)/privacy/page.tsx'), 'utf8');
  assert.match(terms, /CURRENT_POLICY_VERSIONS\.terms/);
  assert.match(privacy, /CURRENT_POLICY_VERSIONS\.privacy/);
});

test('ordinary Google login remains independent of registration acknowledgement', async () => {
  const authContext = await readFile(resolve('src/context/AuthContext.tsx'), 'utf8');
  const loginPage = await readFile(resolve('src/app/(auth)/login/page.tsx'), 'utf8');
  assert.match(authContext, /const loginWithGoogle = \(\) => authenticateWithGoogle\(\);/);
  assert.match(loginPage, /loginWithGoogle\(\)/);
  assert.doesNotMatch(loginPage, /assertPolicyAcknowledged/);

  const emailLoginImplementation = authContext.split('const loginWithEmail = async')[1].split('const registerWithEmail = async')[0];
  assert.doesNotMatch(emailLoginImplementation, /persistPolicyAcceptance/);
  assert.match(emailLoginImplementation, /auth\/policy-acceptance-required/);
});
