import React, { createContext, useContext, useMemo, ReactElement, ReactNode } from 'react';

interface AuthContext {
    logout?: () => void;
}

const Context = createContext<AuthContext>({});

export const AuthProvider = ({ children, logout }: { children: ReactNode; logout?: () => void }): ReactElement => {
    const authContext = useMemo(() => ({ logout }), [logout]);
    return <Context.Provider value={authContext}>{children}</Context.Provider>;
};

export const useAuthContext = (): AuthContext => {
    return useContext(Context);
};

let currentAccountId: string | undefined;
const accountChangeListeners = new Set<() => void>();

/**
 * Report the logged in account, or undefined on logout. Listeners run on every logout
 * and whenever the account is different from the last one reported.
 * @notExported
 */
export function setCurrentAccount(accountId: string | undefined): void {
    if (accountId && accountId === currentAccountId) return;
    currentAccountId = accountId;
    accountChangeListeners.forEach((listener) => listener());
}

/**
 * Listen for account changes, for state that outlives a component and belongs to one account.
 * Returns a function that removes the listener.
 * @notExported
 */
export function onAccountChange(listener: () => void): () => void {
    accountChangeListeners.add(listener);
    return () => {
        accountChangeListeners.delete(listener);
    };
}
