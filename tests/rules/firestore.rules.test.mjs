/**
 * Testes das regras de segurança do Firestore (rodam no emulador local).
 * Cada teste reproduz um ataque encontrado na auditoria de 28/12/2026
 * e confirma que agora ele é BLOQUEADO — e que o uso legítimo continua funcionando.
 *
 *   npm run test:rules
 */
import { readFileSync } from 'node:fs';
import { test, before, after, beforeEach } from 'node:test';
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} from '@firebase/rules-unit-testing';
import {
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  query,
  where,
  serverTimestamp,
  writeBatch,
} from 'firebase/firestore';

let env;
const NOW = '2026-12-28T12:00:00.000Z';
const ALL = {
  viewMembers: true, editMembers: true, viewFinance: true, createFinance: true,
  approveAccountability: true, manageCongregations: true, manageDepartments: true,
  manageRoles: true, manageEvents: true, viewReports: true, viewAudit: true, manageUsers: true,
};
const NONE = Object.fromEntries(Object.keys(ALL).map((k) => [k, false]));
const TREAS = { ...NONE, viewFinance: true, createFinance: true, viewReports: true };
const SECRET = { ...NONE, viewMembers: true, editMembers: true, manageEvents: true };
const SUP = { ...NONE, viewMembers: true, viewFinance: true, approveAccountability: true, viewReports: true };

const profile = (o) => ({
  name: o.name, email: o.email, role: o.role, permissions: o.permissions,
  active: true, createdAt: NOW, updatedAt: NOW,
  ...(o.congregationId ? { congregationId: o.congregationId } : {}),
  ...(o.supervisedCongregationIds ? { supervisedCongregationIds: o.supervisedCongregationIds } : {}),
});

const cong = (name, code) => ({ name, code, status: 'ativa', createdAt: NOW, updatedAt: NOW });
const tx = (o = {}) => ({
  type: 'despesa', category: 'Manutenção', description: 'Conserto', amount: 50,
  date: '2026-12-10', month: 12, year: 2026, createdByUid: 'tes', createdByName: 'Tesoureiro A',
  congregationId: 'congA', reversed: false, receiptUrl: 'data:image/png;base64,AAAA',
  createdAt: NOW, updatedAt: NOW, ...o,
});
const hist = (status, uid, name) => ({ status, userUid: uid, userName: name, timestamp: NOW, note: 'x' });

before(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-ecclesiagest',
    firestore: { rules: readFileSync('firestore.rules', 'utf8'), host: '127.0.0.1', port: 8080 },
  });
});
after(async () => env && env.cleanup());

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'institutions/main'), {
      name: 'Igreja Teste', primaryColor: '#1565C0', darkColor: '#0D2B4F',
      initializedByUid: 'admin', createdAt: NOW, updatedAt: NOW,
    });
    await setDoc(doc(db, 'users/admin'), profile({ name: 'Admin Sede', email: 'admin@igreja.org', role: 'administrador_geral', permissions: ALL }));
    await setDoc(doc(db, 'users/tes'), profile({ name: 'Tesoureiro A', email: 'tes@igreja.org', role: 'tesoureiro', permissions: TREAS, congregationId: 'congA' }));
    await setDoc(doc(db, 'users/sec'), profile({ name: 'Secretário A', email: 'sec@igreja.org', role: 'secretario', permissions: SECRET, congregationId: 'congA' }));
    await setDoc(doc(db, 'users/sup'), profile({ name: 'Supervisor A', email: 'sup@igreja.org', role: 'supervisor', permissions: SUP, supervisedCongregationIds: ['congA'] }));
    await setDoc(doc(db, 'users/lid'), profile({ name: 'Líder A', email: 'lid@igreja.org', role: 'lider_departamento', permissions: { ...NONE }, congregationId: 'congA' }));
    await setDoc(doc(db, 'congregations/congA'), cong('Congregação A', 'A01'));
    await setDoc(doc(db, 'congregations/congB'), cong('Congregação B', 'B01'));
    await setDoc(doc(db, 'transactions/t1'), tx());
    await setDoc(doc(db, 'members/m1'), {
      name: 'Membro Um', congregationId: 'congA', status: 'Ativo', createdAt: NOW, updatedAt: NOW,
    });
    await setDoc(doc(db, 'userInvites/convidado@igreja.org'), profile({
      name: 'Convidado', email: 'convidado@igreja.org', role: 'lider_departamento', permissions: NONE, congregationId: 'congA',
    }));
  });
});

const as = (uid, token = {}) => env.authenticatedContext(uid, { email_verified: true, ...token }).firestore();

// ---------- C1: autopromoção ----------
test('C1: conta nova NÃO consegue se criar como administrador', async () => {
  const db = as('estranho', { email: 'estranho@x.com' });
  await assertFails(setDoc(doc(db, 'users/estranho'), profile({ name: 'Estranho', email: 'estranho@x.com', role: 'administrador_geral', permissions: ALL })));
});

// ---------- C2: e-mails fixos ----------
test('C2: e-mail antigo "fixo" sem perfil NÃO é Sede', async () => {
  const db = as('fake', { email: 'suaigreja@gmail.com', email_verified: false });
  await assertFails(getDocs(collection(db, 'congregations')));
  await assertFails(setDoc(doc(db, 'users/fake'), profile({ name: 'Fake', email: 'suaigreja@gmail.com', role: 'administrador_geral', permissions: ALL })));
});

// ---------- C3: convites ----------
test('C3: convite exige e-mail verificado', async () => {
  const db = as('conv', { email: 'convidado@igreja.org', email_verified: false });
  await assertFails(setDoc(doc(db, 'users/conv'), { ...profile({ name: 'Convidado', email: 'convidado@igreja.org', role: 'lider_departamento', permissions: NONE, congregationId: 'congA' }), uid: 'conv' }));
});
test('C3: convidado NÃO pode trocar o próprio papel ao resgatar', async () => {
  const db = as('conv', { email: 'convidado@igreja.org' });
  await assertFails(setDoc(doc(db, 'users/conv'), { ...profile({ name: 'Convidado', email: 'convidado@igreja.org', role: 'administrador_geral', permissions: ALL, congregationId: 'congA' }), uid: 'conv' }));
});
test('C3: resgate legítimo do convite funciona', async () => {
  const db = as('conv', { email: 'convidado@igreja.org' });
  const b = writeBatch(db);
  b.set(doc(db, 'users/conv'), { ...profile({ name: 'Convidado', email: 'convidado@igreja.org', role: 'lider_departamento', permissions: NONE, congregationId: 'congA' }), uid: 'conv' });
  b.delete(doc(db, 'userInvites/convidado@igreja.org'));
  await assertSucceeds(b.commit());
});
test('Sede não altera o próprio papel/permissões; usuário comum não lista usuários', async () => {
  await assertFails(updateDoc(doc(as('admin'), 'users/admin'), { role: 'presidente_geral' }));
  await assertFails(getDocs(collection(as('tes'), 'users')));
});

// ---------- A2: financeiro ----------
test('A2: lançamento NÃO pode ser apagado (nem pela Sede)', async () => {
  await assertFails(deleteDoc(doc(as('admin'), 'transactions/t1')));
});
test('A2: valor NÃO pode ser alterado depois de lançado', async () => {
  await assertFails(updateDoc(doc(as('tes'), 'transactions/t1'), { amount: 5000, updatedAt: NOW }));
});
test('A2: estorno com motivo funciona; desfazer estorno não', async () => {
  const db = as('tes');
  await assertSucceeds(updateDoc(doc(db, 'transactions/t1'), {
    reversed: true, reversalReason: 'Lançado em duplicidade', reversedByName: 'Tesoureiro A', reversedAt: NOW, updatedAt: NOW,
  }));
  await assertFails(updateDoc(doc(db, 'transactions/t1'), { reversed: false, updatedAt: NOW }));
});
test('A2: lançamento legítimo funciona; nome do autor forjado não', async () => {
  const db = as('tes');
  await assertSucceeds(setDoc(doc(db, 'transactions/t2'), tx({ amount: 80 })));
  await assertFails(setDoc(doc(db, 'transactions/t3'), tx({ createdByName: 'Pastor Fulano' })));
  await assertFails(setDoc(doc(db, 'transactions/t4'), tx({ month: 11 })));
});
test('M3: comprovante só aceita imagem/PDF embutido (sem link externo)', async () => {
  await assertFails(setDoc(doc(as('tes'), 'transactions/t5'), tx({ receiptUrl: 'https://rastreador.exemplo/pixel.png' })));
});
test('M1: líder sem permissão financeira NÃO lê lançamentos', async () => {
  await assertFails(getDoc(doc(as('lid'), 'transactions/t1')));
  await assertFails(getDocs(query(collection(as('lid'), 'transactions'), where('congregationId', '==', 'congA'))));
  await assertSucceeds(getDocs(query(collection(as('tes'), 'transactions'), where('congregationId', '==', 'congA'))));
});

// ---------- A1: prestação de contas ----------
const report = (o = {}) => ({
  congregationId: 'congA', month: 12, year: 2026, status: 'Enviada',
  totalIncome: 0, totalExpense: 50, balance: -50,
  submittedByUid: 'tes', submittedByName: 'Tesoureiro A', submittedAt: NOW,
  history: [hist('Enviada', 'tes', 'Tesoureiro A')], createdAt: NOW, updatedAt: NOW, ...o,
});
test('A1: NÃO se cria prestação já "Recebida pela sede"', async () => {
  await assertFails(setDoc(doc(as('tes'), 'accountability/congA_2026_12'), report({
    status: 'Recebida pela sede', history: [hist('Recebida pela sede', 'tes', 'Tesoureiro A')],
  })));
});
test('A1: fluxo completo; quem enviou não aprova; mês fechado bloqueia lançamento', async () => {
  const tes = as('tes');
  await assertSucceeds(setDoc(doc(tes, 'accountability/congA_2026_12'), report()));
  // Autoaprovação bloqueada
  await assertFails(updateDoc(doc(tes, 'accountability/congA_2026_12'), {
    status: 'Aprovada pelo supervisor', reviewedByUid: 'tes', reviewedByName: 'Tesoureiro A', reviewedAt: NOW,
    justification: '', history: [hist('Enviada', 'tes', 'Tesoureiro A'), hist('Aprovada pelo supervisor', 'tes', 'Tesoureiro A')], updatedAt: NOW,
  }));
  // Mês enviado: não aceita lançamento novo nem alteração
  await assertFails(setDoc(doc(tes, 'transactions/t9'), tx()));
  // Supervisor aprova
  await assertSucceeds(updateDoc(doc(as('sup'), 'accountability/congA_2026_12'), {
    status: 'Aprovada pelo supervisor', reviewedByUid: 'sup', reviewedByName: 'Supervisor A', reviewedAt: NOW,
    justification: '', history: [hist('Enviada', 'tes', 'Tesoureiro A'), hist('Aprovada pelo supervisor', 'sup', 'Supervisor A')], updatedAt: NOW,
  }));
  // Tesoureiro não reabre prestação aprovada
  await assertFails(updateDoc(doc(tes, 'accountability/congA_2026_12'), {
    status: 'Enviada', history: [hist('Enviada', 'tes', 'Tesoureiro A'), hist('Aprovada pelo supervisor', 'sup', 'Supervisor A'), hist('Enviada', 'tes', 'Tesoureiro A')], updatedAt: NOW,
  }));
  // Sede recebe
  await assertSucceeds(updateDoc(doc(as('admin'), 'accountability/congA_2026_12'), {
    status: 'Recebida pela sede', reviewedByUid: 'admin', reviewedByName: 'Admin Sede', reviewedAt: NOW, justification: '',
    history: [hist('Enviada', 'tes', 'Tesoureiro A'), hist('Aprovada pelo supervisor', 'sup', 'Supervisor A'), hist('Recebida pela sede', 'admin', 'Admin Sede')], updatedAt: NOW,
  }));
  // Prestação não se apaga
  await assertFails(deleteDoc(doc(as('admin'), 'accountability/congA_2026_12')));
});

// ---------- A4: isolamento entre congregações ----------
test('A4: secretário NÃO move membro para congregação alheia', async () => {
  await assertFails(updateDoc(doc(as('sec'), 'members/m1'), { congregationId: 'congB', updatedAt: NOW }));
  await assertSucceeds(updateDoc(doc(as('sec'), 'members/m1'), { status: 'Afastado', updatedAt: NOW }));
});
test('A4: usuário da congregação A NÃO lê a congregação B', async () => {
  await assertFails(getDoc(doc(as('sec'), 'congregations/congB')));
  await assertSucceeds(getDoc(doc(as('sec'), 'congregations/congA')));
});
test('M7: supervisor muda contato, mas NÃO o código da congregação', async () => {
  await assertFails(updateDoc(doc(as('sup'), 'congregations/congA'), { code: 'ZZZ', updatedAt: NOW }));
  await assertSucceeds(updateDoc(doc(as('sup'), 'congregations/congA'), { phone: '69999990000', updatedAt: NOW }));
});

// ---------- A3: auditoria ----------
const log = (o = {}) => ({
  userId: 'tes', userName: 'Tesoureiro A', userEmail: 'tes@igreja.org', action: 'Teste', module: 'Financeiro',
  details: 'Registro de teste', createdAt: NOW, serverTime: serverTimestamp(), ...o,
});
test('A3: log em nome de outra pessoa é bloqueado; log legítimo passa', async () => {
  const db = as('tes');
  await assertFails(setDoc(doc(db, 'auditLogs/l1'), log({ userName: 'Pr. Fulano' })));
  await assertSucceeds(setDoc(doc(db, 'auditLogs/l2'), log()));
});
test('A3: log com data do cliente (sem hora do servidor) é bloqueado', async () => {
  await assertFails(setDoc(doc(as('tes'), 'auditLogs/l3'), log({ serverTime: '2020-01-01' })));
});
test('A3: conta sem perfil não grava log; log não se altera nem apaga', async () => {
  await assertFails(setDoc(doc(as('estranho', { email: 'e@x.com' }), 'auditLogs/l4'), log({ userId: 'estranho' })));
  await env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), 'auditLogs/l5'), { ...log(), serverTime: NOW }));
  await assertFails(updateDoc(doc(as('admin'), 'auditLogs/l5'), { details: 'apagado' }));
  await assertFails(deleteDoc(doc(as('admin'), 'auditLogs/l5')));
});
