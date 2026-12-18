import { renderHook } from '@testing-library/react';
import React, { ReactNode } from 'react';
import { AuthProvider, onAccountChange, setCurrentAccount, useAuthContext } from '.';

interface ComponentProps {
    children: ReactNode;
}

describe('realtime', () => {
    test('returns undefined with no provider', () => {
        const { result } = renderHook(() => useAuthContext());
        expect(result.current.logout).toBeUndefined();
    });

    test('returns logout funciton when provided', () => {
        const logout = jest.fn();

        const Wrapper = ({ children }: ComponentProps) => {
            return <AuthProvider logout={logout}>{children}</AuthProvider>;
        };
        const { result } = renderHook(() => useAuthContext(), { wrapper: Wrapper });
        expect(result.current.logout).toBe(logout);
    });
});

describe('account changes', () => {
    test('notifies on a different account and on every logout, until the listener is removed', () => {
        const listener = jest.fn();
        const removeListener = onAccountChange(listener);

        setCurrentAccount('a');
        expect(listener).toHaveBeenCalledTimes(1);
        setCurrentAccount('a');
        expect(listener).toHaveBeenCalledTimes(1);
        setCurrentAccount('b');
        expect(listener).toHaveBeenCalledTimes(2);
        setCurrentAccount(undefined);
        setCurrentAccount(undefined);
        expect(listener).toHaveBeenCalledTimes(4);

        removeListener();
        setCurrentAccount('a');
        expect(listener).toHaveBeenCalledTimes(4);
    });
});
