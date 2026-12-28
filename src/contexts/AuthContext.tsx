import React, { createContext, useContext, useEffect, useState, useCallback, useRef } from 'react';
import {
  User,
  onAuthStateChanged,
  signInWithPopup,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  updateProfile,
  signOut,
  sendEmailVerification,
  reload,
} from 'firebase/auth';
import { auth, googleAuthProvider, isDesktopApp } from '../lib/firebase.ts';
import {
  Institution,
  UserProfile,
  UserPermissions,
} from '../types/index.ts';
import {
  getInstitution,
  getUserProfileByUid,
  claimUserInviteIfExists,
  recordAuditLog,
} from '../services/firestoreService.ts';

interface AuthContextValue {
  firebaseUser: User | null;
  userProfile: UserProfile | null;
  institution: Institution | null;
  isInitialized: boolean | null; // null = loading
  loading: boolean;
  signingIn: boolean;
  authError: string | null;
  signInWithGoogle: () => Promise<void>;
  signInWithEmail: (email: string, password: string) => Promise<void>;
  registerWithEmail: (email: string, password: string, name?: string) => Promise<void>;
  logout: () => Promise<void>;
  resendVerificationEmail: () => Promise<void>;
  checkEmailVerified: () => Promise<void>;
  isDesktop: boolean;
  refreshState: () => Promise<void>;
  isSedeAdmin: boolean;
  hasPermission: (perm: keyof UserPermissions) => boolean;
  canAccessCongregation: (congId: string) => boolean;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const [institution, setInstitution] = useState<Institution | null>(null);
  const [isInitialized, setIsInitialized] = useState<boolean | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [signingIn, setSigningIn] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const loggedSessionUidRef = useRef<string | null>(null);

  const loadContextData = useCallback(async (user: User | null) => {
    setLoading(true);
    setAuthError(null);
    try {
      if (!user || !auth.currentUser) {
        setUserProfile(null);
        setInstitution(null);
        setIsInitialized(null);
        setLoading(false);
        return;
      }

      const inst = await getInstitution();
      setInstitution(inst);
      setIsInitialized(inst !== null);

      let profile = await getUserProfileByUid(user.uid);
      // Convite só pode ser resgatado com o e-mail confirmado (evita que outra
      // pessoa crie uma conta com o e-mail do convidado e tome o perfil).
      if (!profile && user.email && user.emailVerified) {
        profile = await claimUserInviteIfExists(user.uid, user.email);
      }

      // Segurança: ninguém vira administrador sozinho. Sem perfil e sem convite
      // válido, o acesso fica bloqueado até a Sede cadastrar/convidar a pessoa.
      if (!profile && inst !== null) {
        if (!user.emailVerified) {
          setAuthError(
            'Confirme o seu e-mail antes de entrar: abra o link que enviamos para a sua caixa de entrada e depois clique em "Já confirmei".'
          );
        } else {
          setAuthError(
            'Acesso não autorizado: não há convite ativo para este e-mail. Peça à Sede Geral para cadastrar você no sistema.'
          );
        }
      }

      setUserProfile(profile);

      if (profile && loggedSessionUidRef.current !== user.uid) {
        loggedSessionUidRef.current = user.uid;
        await recordAuditLog(
          {
            uid: user.uid,
            name: profile.name,
            email: profile.email,
          },
          'Login no Sistema',
          'Autenticação',
          `Usuário "${profile.name}" (${profile.role}) acessou o sistema.`
        );
      }
    } catch (err: any) {
      console.error('Erro ao carregar sessão:', err);
      setAuthError(
        err?.message || 'Não foi possível verificar as credenciais de acesso.'
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (user) => {
      setFirebaseUser(user);
      loadContextData(user);
    });
    return () => unsub();
  }, [loadContextData]);

  const signInWithGoogle = async () => {
    if (signingIn) return;
    setSigningIn(true);
    setAuthError(null);
    if (isDesktopApp) {
      setAuthError(
        'No programa desktop o acesso é feito com e-mail e senha. Se a sua conta foi criada com o Google, use "Esqueci a senha" para definir uma senha.'
      );
      setSigningIn(false);
      return;
    }
    try {
      await signInWithPopup(auth, googleAuthProvider);
    } catch (err: any) {
      if (
        err?.code === 'auth/cancelled-popup-request' ||
        err?.code === 'auth/popup-closed-by-user'
      ) {
        return;
      }
      console.error('Erro no login Google:', err);
      setAuthError('Falha ao autenticar com o Google. Tente novamente.');
    } finally {
      setSigningIn(false);
    }
  };

  const signInWithEmail = async (email: string, password: string) => {
    if (signingIn) return;
    setSigningIn(true);
    setAuthError(null);
    try {
      await signInWithEmailAndPassword(auth, email.trim(), password);
    } catch (err: any) {
      if (err?.code === 'auth/operation-not-allowed') {
        setAuthError(
          'O login por E-mail/Senha ainda não foi ativado no Console do Firebase. Ative-o em Authentication > Sign-in method ou utilize o botão "Entrar com Conta Google" acima.'
        );
      } else if (
        err?.code === 'auth/invalid-credential' ||
        err?.code === 'auth/user-not-found' ||
        err?.code === 'auth/wrong-password'
      ) {
        setAuthError(
          'E-mail ou senha inválidos, ou conta ainda não criada. Se for seu primeiro acesso com este e-mail, use a aba "Criar Conta".'
        );
      } else {
        setAuthError('Falha ao autenticar com e-mail e senha.');
      }
    } finally {
      setSigningIn(false);
    }
  };

  const registerWithEmail = async (
    email: string,
    password: string,
    name?: string
  ) => {
    if (signingIn) return;
    setSigningIn(true);
    setAuthError(null);
    try {
      const cred = await createUserWithEmailAndPassword(
        auth,
        email.trim(),
        password
      );
      if (name && name.trim()) {
        await updateProfile(cred.user, { displayName: name.trim() });
      }
      await sendEmailVerification(cred.user);
    } catch (err: any) {
      if (err?.code === 'auth/operation-not-allowed') {
        setAuthError(
          'O login por E-mail/Senha ainda não foi ativado no Console do Firebase. Ative-o em Authentication > Sign-in method ou utilize o botão "Entrar com Conta Google" acima.'
        );
      } else if (err?.code === 'auth/email-already-in-use') {
        setAuthError(
          'Este e-mail já possui uma conta. Selecione "Entrar" para acessar.'
        );
      } else if (err?.code === 'auth/weak-password') {
        setAuthError('A senha deve ter pelo menos 6 caracteres.');
      } else {
        setAuthError('Falha ao criar conta.');
      }
    } finally {
      setSigningIn(false);
    }
  };

  const logout = async () => {
    const currentUser = auth.currentUser;
    const currentProfile = userProfile;
    if (currentUser && currentProfile) {
      try {
        await recordAuditLog(
          {
            uid: currentUser.uid,
            name: currentProfile.name,
            email: currentProfile.email,
          },
          'Logout do Sistema',
          'Autenticação',
          `Usuário "${currentProfile.name}" encerrou a sessão.`
        );
      } catch {
        // Ignore audit error on sign-out
      }
    }
    loggedSessionUidRef.current = null;
    setUserProfile(null);
    setInstitution(null);
    setIsInitialized(null);
    await signOut(auth);
    // No desktop, apaga também os dados de sessão guardados no disco.
    try {
      await window.ecclesiaDesktop?.clearSession?.();
    } catch {
      // sem efeito fora do desktop
    }
  };

  const resendVerificationEmail = async () => {
    if (!auth.currentUser) return;
    await sendEmailVerification(auth.currentUser);
  };

  const checkEmailVerified = async () => {
    if (!auth.currentUser) return;
    await reload(auth.currentUser);
    // Força um token novo, que já carrega email_verified = true para as regras.
    await auth.currentUser.getIdToken(true);
    setFirebaseUser(auth.currentUser);
    await loadContextData(auth.currentUser);
  };

  // Encerra a sessão após 30 minutos sem uso (computadores compartilhados).
  useEffect(() => {
    if (!firebaseUser) return;
    const LIMIT_MS = 30 * 60 * 1000;
    let timer = window.setTimeout(() => logoutRef.current(), LIMIT_MS);
    const reset = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => logoutRef.current(), LIMIT_MS);
    };
    const events = ['mousemove', 'keydown', 'mousedown', 'wheel', 'touchstart'];
    events.forEach((e) => window.addEventListener(e, reset, { passive: true }));
    return () => {
      window.clearTimeout(timer);
      events.forEach((e) => window.removeEventListener(e, reset));
    };
  }, [firebaseUser]);

  const logoutRef = useRef(logout);
  logoutRef.current = logout;

  const refreshState = async () => {
    await loadContextData(firebaseUser);
  };

  const isSedeAdmin = Boolean(
    userProfile &&
      userProfile.active &&
      (userProfile.role === 'administrador_geral' ||
        userProfile.role === 'presidente_geral')
  );

  const hasPermission = (perm: keyof UserPermissions): boolean => {
    if (!userProfile || !userProfile.active) return false;
    if (isSedeAdmin) return true;
    return Boolean(userProfile.permissions?.[perm]);
  };

  const canAccessCongregation = (congId: string): boolean => {
    if (!userProfile || !userProfile.active) return false;
    if (isSedeAdmin) return true;
    if (userProfile.role === 'supervisor') {
      return (userProfile.supervisedCongregationIds || []).includes(congId);
    }
    return userProfile.congregationId === congId;
  };

  return (
    <AuthContext.Provider
      value={{
        firebaseUser,
        userProfile,
        institution,
        isInitialized,
        loading,
        signingIn,
        authError,
        signInWithGoogle,
        signInWithEmail,
        registerWithEmail,
        logout,
        resendVerificationEmail,
        checkEmailVerified,
        isDesktop: isDesktopApp,
        refreshState,
        isSedeAdmin,
        hasPermission,
        canAccessCongregation,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth deve ser utilizado dentro de AuthProvider.');
  }
  return ctx;
}
