import { initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider } from 'firebase/auth';
import { getFirestore } from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);

// Sem cache persistente do Firestore: dados de membros e financeiro
// não ficam gravados em claro no disco do computador.
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
export const googleAuthProvider = new GoogleAuthProvider();

/** Verdadeiro quando o app roda dentro do programa desktop (Electron). */
export const isDesktopApp =
  typeof window !== 'undefined' && Boolean((window as any).ecclesiaDesktop);

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

function friendlyMessage(error: unknown, operationType: OperationType): string {
  const code = (error as { code?: string })?.code || '';
  if (code === 'permission-denied') {
    return operationType === OperationType.LIST || operationType === OperationType.GET
      ? 'Você não tem permissão para visualizar estes dados.'
      : 'Operação não permitida para o seu perfil ou para o período (prestação já enviada/fechada).';
  }
  if (code === 'unavailable' || code === 'deadline-exceeded') {
    return 'Sem conexão com o servidor. Verifique a internet e tente novamente.';
  }
  if (code === 'not-found') return 'Registro não encontrado.';
  if (code === 'already-exists') return 'Este registro já existe.';
  if (code === 'resource-exhausted') return 'Limite de uso atingido. Tente novamente mais tarde.';
  return 'Não foi possível concluir a operação. Tente novamente.';
}

/**
 * Trata erro do Firestore: detalhes técnicos vão só para o console
 * (sem e-mail/uid na tela) e o usuário recebe uma mensagem clara.
 */
export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  console.error('Firestore:', operationType, path, error);
  throw new Error(friendlyMessage(error, operationType));
}
