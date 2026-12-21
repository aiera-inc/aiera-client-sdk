import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DocumentNode } from 'graphql';
import { TextDecoder } from 'util';
import { fromPromise, fromValue } from 'wonka';

import { defaultTokenAuthConfig } from '@aiera/client-sdk/api/auth';
import { getQueryNames } from '@aiera/client-sdk/api/client';
import { Provider } from '@aiera/client-sdk/components/Provider';
import { getMockedClient, getMockedRealtime, MockProvider } from '@aiera/client-sdk/testUtils';
import { ChatSessionStatus } from '@aiera/client-sdk/types';
import { setCurrentAccount, useAuthContext } from '@aiera/client-sdk/lib/auth';
import type { Config } from '@aiera/client-sdk/lib/config';
import { useMessageBus } from '@aiera/client-sdk/lib/msg';
import * as utils from '@aiera/client-sdk/lib/utils';
import type { Realtime } from '@aiera/client-sdk/lib/realtime';
import { Auth } from '@aiera/client-sdk/modules/Auth';
import { AieraChat } from '..';
import { useChatStore } from '../store';
import { buildChatChannelName, parseAblyUserId } from './ably';

type AuthCallback = (params: unknown, callback: (error: string | null, token: MockToken | null) => void) => void;
type MockToken = { clientId: string; nonce: string; ttl: number };

interface MockRealtime {
    auth: { clientId?: string };
    channels: { get: jest.Mock };
    close: jest.Mock;
    requestToken: () => Promise<MockToken>;
}

const mockRealtimeClients: MockRealtime[] = [];

// Fake Ably client: gets its first token through authCallback, then sets auth.clientId and reports "connected"
jest.mock('ably', () => ({
    Realtime: jest.fn(({ authCallback }: { authCallback: AuthCallback }) => {
        const listeners: Record<string, Array<() => void>> = {};
        const channels: Record<string, unknown> = {};
        const addListener = (event: string, listener: () => void) => {
            listeners[event] = [...(listeners[event] || []), listener];
        };
        const client = {
            auth: {} as { clientId?: string },
            channels: {
                get: jest.fn(
                    (name: string) =>
                        (channels[name] = channels[name] || {
                            name,
                            attach: jest.fn().mockResolvedValue(undefined),
                            detach: jest.fn().mockResolvedValue(undefined),
                            history: jest.fn().mockResolvedValue({ items: [] }),
                            subscribe: jest.fn(),
                            unsubscribe: jest.fn(),
                        })
                ),
            },
            close: jest.fn(),
            connection: { on: addListener, once: addListener, state: 'connecting' },
            requestToken: () =>
                new Promise<MockToken>((resolve, reject) =>
                    authCallback({}, (error, token) => (token ? resolve(token) : reject(new Error(String(error)))))
                ),
        };
        void client
            .requestToken()
            .then((token) => {
                client.auth.clientId = token.clientId;
                client.connection.state = 'connected';
                (listeners.connected || []).forEach((listener) => listener());
            })
            .catch(() => undefined);
        mockRealtimeClients.push(client);
        return client;
    }),
}));

jest.mock('ably/react', () => ({
    AblyProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

jest.mock('./chats', () => {
    const chatSessions = { isLoading: false, sessions: [], updateSessionTitleLocally: jest.fn() };
    return { useChatSessions: () => chatSessions };
});

const mockSetMessages = jest.fn();
jest.mock('./messages', () => {
    const chatSession = {
        createChatMessagePrompt: jest.fn().mockResolvedValue({ id: 'prompt' }),
        isLoading: false,
        messages: [],
        setMessages: (update: unknown) => mockSetMessages(update) as unknown,
    };
    return { ...jest.requireActual<object>('./messages'), useChatSession: () => chatSession };
});

jest.mock('../components/Header', () => ({ Header: () => <div data-testid="header" /> }));
jest.mock('../components/Messages/Prompt', () => ({
    Prompt: ({ onSubmit }: { onSubmit: (prompt: string) => void }) => (
        <button onClick={() => onSubmit('follow-up')}>Send</button>
    ),
}));
jest.mock('../components/Messages/MessageFactory', () => ({ MessageFactory: () => null }));
jest.mock('../../Transcript', () => ({ Transcript: () => null }));
jest.mock('../panels/Menu', () => ({ Menu: () => null }));
jest.mock('../panels/Sources', () => ({ Sources: () => null }));

// jsdom doesn't have TextDecoder, which decodes the streamed messages
Object.assign(window, { TextDecoder });

const TTL = 3600000; // 1 hour, in milliseconds
let nonce = 0;

function tokenResponse(clientId: string) {
    return {
        data: {
            createAblyToken: {
                data: {
                    capability: '{}',
                    clientId,
                    keyName: 'key',
                    mac: 'mac',
                    nonce: `${nonce++}`,
                    timestamp: 1,
                    ttl: TTL,
                },
            },
        },
    };
}

// Each test uses its own sessionUserId, so the module creates a new Ably client instead of reusing the last one
function renderChat(sessionUserId: string, executeMutation: () => unknown) {
    const config = {
        assetPath: 'assets',
        gqlOptions: { clientOptions: { url: 'test' } },
        moduleName: 'AieraChat',
        platform: 'test',
        tracking: { userId: sessionUserId },
    } as unknown as Config;
    const client = getMockedClient({ executeMutation });
    const view = (
        <MockProvider client={client} config={config}>
            <AieraChat />
        </MockProvider>
    );
    return { client, rendered: render(view) };
}

async function waitForRealtime(): Promise<MockRealtime> {
    await waitFor(() => expect(mockRealtimeClients).toHaveLength(1));
    return mockRealtimeClients[0] as MockRealtime;
}

const requestedChannels = (realtime: MockRealtime) =>
    Array.from(new Set((realtime.channels.get.mock.calls as string[][]).map(([name]) => name))).sort();

// Assert on the module's log() calls, not on console: log() is silent when the shell points at the production API
const spyOnLog = () => jest.spyOn(utils, 'log').mockImplementation(() => undefined);

describe('parseAblyUserId', () => {
    test('returns the user ID from a valid clientId', () => {
        expect(parseAblyUserId('aiera-ably-client-42')).toBe('42');
    });

    test.each([
        'aiera-ably-client-',
        'aiera-ably-client-undefined',
        'aiera-ably-client-None',
        'aiera-ably-client--1',
        'aiera-ably-client-42-7',
        'aiera-ably-client-42 ',
        'aiera-ably-client-42\n',
        'x-aiera-ably-client-42',
        'other-client-42',
        '42',
        '*',
        '',
        null,
        undefined,
    ])('returns undefined for %p', (clientId) => {
        expect(parseAblyUserId(clientId)).toBeUndefined();
    });
});

describe('buildChatChannelName', () => {
    test('builds the per-user channel names', () => {
        expect(buildChatChannelName('42', '7')).toBe('user:42:chat:7');
        expect(buildChatChannelName('42', '7', 'messages')).toBe('user:42:chat:7:messages');
        expect(buildChatChannelName('42', '7', 'title')).toBe('user:42:chat:7:title');
    });
});

describe('chat channel subscriptions', () => {
    beforeEach(() => {
        mockRealtimeClients.length = 0;
        // The session is already selected when the component mounts, before there's an Ably client or token
        useChatStore.setState({ chatId: '7', chatStatus: ChatSessionStatus.Active });
    });

    afterEach(() => {
        jest.restoreAllMocks(); // Restores the log() spy even when an assertion fails
    });

    test('waits for the first token, then attaches to the per-user channels', async () => {
        let resolveToken: (response: unknown) => void = () => undefined;
        const pendingToken = new Promise((resolve) => (resolveToken = resolve));
        renderChat('race', () => fromPromise(pendingToken));

        const realtime = await waitForRealtime();
        expect(realtime.channels.get).not.toHaveBeenCalled();

        await act(async () => {
            resolveToken(tokenResponse('aiera-ably-client-42'));
            await pendingToken;
        });

        await waitFor(() => expect(requestedChannels(realtime)).toEqual(['user:42:chat:7', 'user:42:chat:7:title']));
        for (const name of requestedChannels(realtime)) {
            const channel = realtime.channels.get(name) as Record<string, jest.Mock>;
            await waitFor(() => expect(channel.subscribe).toHaveBeenCalled());
            expect(channel.history).toHaveBeenCalledWith({ limit: 1000, untilAttach: true });
        }
    });

    test('uses the new user ID after switching users', async () => {
        const first = renderChat('switch-a', () => fromPromise(Promise.resolve(tokenResponse('aiera-ably-client-42'))));
        const oldRealtime = await waitForRealtime();
        await waitFor(() => expect(requestedChannels(oldRealtime)).toContain('user:42:chat:7:title'));
        first.rendered.unmount();
        mockRealtimeClients.length = 0;

        renderChat('switch-b', () => fromPromise(Promise.resolve(tokenResponse('aiera-ably-client-43'))));
        const newRealtime = await waitForRealtime();
        await waitFor(() => expect(requestedChannels(newRealtime)).toEqual(['user:43:chat:7', 'user:43:chat:7:title']));
        expect(oldRealtime.close).toHaveBeenCalled();
    });

    test('logs an error and never subscribes when the clientId is unexpected', async () => {
        const logSpy = spyOnLog();
        renderChat('malformed', () => fromPromise(Promise.resolve(tokenResponse('aiera-ably-client-undefined'))));

        const realtime = await waitForRealtime();
        await waitFor(() => expect(screen.getByTestId('header')).toBeInTheDocument());

        expect(logSpy).toHaveBeenCalledWith(
            'Cannot subscribe to chat channels: missing or unexpected Ably clientId',
            'error'
        );
        expect(realtime.channels.get).not.toHaveBeenCalled();
    });

    test('treats ttl as milliseconds and renews through authCallback with a fresh token', async () => {
        const logSpy = spyOnLog();
        const { client } = renderChat('renewal', () =>
            fromPromise(Promise.resolve(tokenResponse('aiera-ably-client-42')))
        );
        const realtime = await waitForRealtime();
        await waitFor(() => expect(screen.getByTestId('header')).toBeInTheDocument());
        expect(client.executeMutation).toHaveBeenCalledTimes(1);
        expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('expires in 3540s'));

        // Ably calls authCallback again when the token is about to expire
        const renewed = await act(() => realtime.requestToken());

        expect(client.executeMutation).toHaveBeenCalledTimes(2);
        expect(renewed.ttl).toBe(TTL);
        expect(renewed.clientId).toBe('aiera-ably-client-42');
    });
});

describe('account changes', () => {
    const UID: Record<string, string> = { KEY_A: '42', KEY_B: '43' };
    const channelsFor = (apiKey: string, sessionId = '7') => [
        `user:${UID[apiKey] as string}:chat:${sessionId}`,
        `user:${UID[apiKey] as string}:chat:${sessionId}:title`,
    ];
    const originalFetch = window.fetch;
    let ablyTokenRequests: string[] = [];
    let holdAblyToken: Record<string, Promise<void>> = {};

    // Fake API: each API key is its own account, and the access token is the key
    const mockFetch = async (_url: string, options: { body: string; headers: Record<string, string> }) => {
        const { query, variables } = JSON.parse(options.body) as { query: string; variables: { apiKey?: string } };
        const account = (options.headers.Authorization || '').replace('Bearer ', '');
        let body: unknown = { errors: [{ message: 'Unauthorized', extensions: { code: 'UNAUTHORIZED' } }] };
        if (query.includes('loginWithPublicApiKey')) {
            const tokens = { accessToken: variables.apiKey, refreshToken: variables.apiKey };
            body = { data: { __typename: 'Mutation', loginWithPublicApiKey: { __typename: 'AuthTokens', ...tokens } } };
        } else if (account && query.includes('currentUser')) {
            const currentUser = { __typename: 'User', id: `user-${account}`, apiKeyPublic: account };
            body = { data: { __typename: 'Query', currentUser } };
        } else if (account && query.includes('createAblyToken')) {
            ablyTokenRequests.push(account);
            await holdAblyToken[account];
            const { data } = tokenResponse(`aiera-ably-client-${UID[account] as string}`).data.createAblyToken;
            const createAblyToken = { __typename: 'AblyResponse', data: { __typename: 'AblyData', ...data } };
            body = { data: { __typename: 'Mutation', createAblyToken } };
        }
        return {
            headers: { get: () => 'application/json' },
            json: () => Promise.resolve(body),
            status: 200,
            text: () => Promise.resolve(JSON.stringify(body)),
        };
    };

    const ApiKeyButtons = () => {
        const bus = useMessageBus();
        return (
            <>
                {Object.keys(UID).map((apiKey) => (
                    <button key={apiKey} onClick={() => bus.emit('authenticateWithApiKey', apiKey, 'in')}>
                        {apiKey}
                    </button>
                ))}
            </>
        );
    };

    const config = (tracking?: Config['tracking']): Config =>
        ({
            assetPath: 'assets',
            gqlOptions: { clientOptions: { url: 'https://api.test/graphql' } },
            moduleName: 'AieraChat',
            platform: 'test',
            tracking,
        } as unknown as Config);

    // The real Provider, GraphQL client and Auth module, as in src/web/modules/AieraChat
    const renderWithAuth = (tracking?: Config['tracking']) =>
        render(
            <Provider config={config(tracking)} realtime={getMockedRealtime() as unknown as Realtime}>
                <ApiKeyButtons />
                <Auth apiMode>
                    <AieraChat />
                </Auth>
            </Provider>
        );

    const waitForChannels = (index: number, names: string[]) =>
        waitFor(() => {
            expect(mockRealtimeClients).toHaveLength(index + 1);
            expect(requestedChannels(mockRealtimeClients[index] as MockRealtime)).toEqual(names);
        });

    beforeEach(async () => {
        window.fetch = mockFetch as unknown as typeof window.fetch;
        ablyTokenRequests = [];
        holdAblyToken = {};
        await defaultTokenAuthConfig.clearAuth();
        setCurrentAccount(undefined); // Close the client left by the previous test
        mockRealtimeClients.length = 0;
        mockSetMessages.mockClear();
        useChatStore.setState({ chatId: '7', chatStatus: ChatSessionStatus.Active });
    });

    afterEach(() => {
        window.fetch = originalFetch;
    });

    test.each([
        ['unset', undefined],
        ['the same', { userId: 'same-user' }],
    ])('uses the new account after a second API key, with tracking.userId %s', async (_, tracking) => {
        renderWithAuth(tracking);
        fireEvent.click(await screen.findByText('KEY_A'));
        await waitForChannels(0, channelsFor('KEY_A'));

        fireEvent.click(screen.getByText('KEY_B'));
        await waitForChannels(1, channelsFor('KEY_B'));

        expect(mockRealtimeClients[0]?.close).toHaveBeenCalledTimes(1);
        expect(mockRealtimeClients[1]?.close).not.toHaveBeenCalled();
        expect(ablyTokenRequests).toEqual(['KEY_A', 'KEY_B']);
    });

    test('uses the new account when a key arrives after chat started with saved tokens', async () => {
        await defaultTokenAuthConfig.writeAuth({ accessToken: 'KEY_A', refreshToken: 'KEY_A' });
        renderWithAuth();
        await waitForChannels(0, channelsFor('KEY_A'));

        fireEvent.click(screen.getByText('KEY_B'));
        await waitForChannels(1, channelsFor('KEY_B'));

        expect(mockRealtimeClients[0]?.close).toHaveBeenCalledTimes(1);
        expect(mockRealtimeClients[1]?.close).not.toHaveBeenCalled();
    });

    test('closes the client on logout, before anyone logs in again', async () => {
        const LogoutButton = () => <button onClick={useAuthContext().logout}>Logout</button>;
        await defaultTokenAuthConfig.writeAuth({ accessToken: 'KEY_A', refreshToken: 'KEY_A' });
        render(
            <Provider config={config()} realtime={getMockedRealtime() as unknown as Realtime}>
                <Auth apiMode>
                    <LogoutButton />
                    <AieraChat />
                </Auth>
            </Provider>
        );
        await waitForChannels(0, channelsFor('KEY_A'));

        fireEvent.click(screen.getByText('Logout'));

        await screen.findByText('Waiting for API key...');
        expect(mockRealtimeClients[0]?.close).toHaveBeenCalledTimes(1);
        expect(mockRealtimeClients).toHaveLength(1);
    });

    test('uses the new account when it changes without a logout, but keeps the client for the same account', async () => {
        const Authenticate = ({ account }: { account: string }) => {
            const bus = useMessageBus();
            const tokens = { accessToken: account, refreshToken: account };
            return <button onClick={() => bus.emit('authenticate', tokens, 'in')}>Tokens for {account}</button>;
        };
        let account = 'KEY_A';
        const client = getMockedClient({
            executeMutation: () =>
                fromPromise(Promise.resolve(tokenResponse(`aiera-ably-client-${UID[account] as string}`))),
            executeQuery: () => fromValue({ data: { currentUser: { id: `user-${account}`, apiKeyPublic: account } } }),
        });
        render(
            <MockProvider client={client} config={config()}>
                <Authenticate account="KEY_A" />
                <Authenticate account="KEY_B" />
                <Auth apiMode>
                    <AieraChat />
                </Auth>
            </MockProvider>
        );
        await waitForChannels(0, channelsFor('KEY_A'));

        await act(async () => {
            fireEvent.click(screen.getByText('Tokens for KEY_A'));
            await new Promise((resolve) => setTimeout(resolve, 150));
        });
        expect(mockRealtimeClients).toHaveLength(1);
        expect(mockRealtimeClients[0]?.close).not.toHaveBeenCalled();

        account = 'KEY_B';
        fireEvent.click(screen.getByText('Tokens for KEY_B'));
        await waitForChannels(1, channelsFor('KEY_B'));
        expect(mockRealtimeClients[0]?.close).toHaveBeenCalledTimes(1);
    });

    test("ignores the old account's token when it arrives after the account changed", async () => {
        let releaseToken: () => void = () => undefined;
        holdAblyToken.KEY_A = new Promise((resolve) => (releaseToken = resolve));
        await defaultTokenAuthConfig.writeAuth({ accessToken: 'KEY_A', refreshToken: 'KEY_A' });
        const { unmount } = renderWithAuth();
        await waitFor(() => expect(ablyTokenRequests).toEqual(['KEY_A']));

        // The new client must request its own token instead of waiting for the old account's
        fireEvent.click(screen.getByText('KEY_B'));
        await waitForChannels(1, channelsFor('KEY_B'));
        expect(ablyTokenRequests).toEqual(['KEY_A', 'KEY_B']);

        await act(async () => {
            releaseToken();
            await new Promise((resolve) => setTimeout(resolve, 50));
        });
        expect(requestedChannels(mockRealtimeClients[0] as MockRealtime)).toEqual([]);

        // The client for the new account is still the one in use
        unmount();
        renderWithAuth();
        await screen.findByTestId('header');
        expect(mockRealtimeClients).toHaveLength(2);
        expect(mockRealtimeClients[1]?.close).not.toHaveBeenCalled();
    });

    test("doesn't record the previous user's token when it arrives after tracking.userId changed", async () => {
        let resolveToken: (response: unknown) => void = () => undefined;
        const pendingToken = new Promise((resolve) => (resolveToken = resolve));
        const tokenForB = () => fromPromise(Promise.resolve(tokenResponse('aiera-ably-client-43')));
        const first = renderChat('late-a', () => fromPromise(pendingToken));
        await waitFor(() => expect(mockRealtimeClients).toHaveLength(1));
        first.rendered.unmount();

        const second = renderChat('late-b', tokenForB);
        await waitForChannels(1, channelsFor('KEY_B'));
        await act(async () => {
            resolveToken(tokenResponse('aiera-ably-client-42'));
            await new Promise((resolve) => setTimeout(resolve, 0));
        });
        second.rendered.unmount();

        renderChat('late-b', tokenForB);
        await screen.findByTestId('header');
        expect(mockRealtimeClients).toHaveLength(2);
    });

    test('reconnects a chat that stays mounted because the host passed its own GraphQL client', async () => {
        let account = 'KEY_A';
        const client = getMockedClient({
            executeMutation: ((request: { query: DocumentNode; variables: { apiKey: string } }) => {
                if (getQueryNames(request.query).includes('LoginWithPublicApiKey')) {
                    account = request.variables.apiKey;
                    return fromValue({
                        data: { loginWithPublicApiKey: { accessToken: account, refreshToken: account } },
                    });
                }
                return fromPromise(Promise.resolve(tokenResponse(`aiera-ably-client-${UID[account] as string}`)));
            }) as () => unknown,
            executeQuery: () => fromValue({ data: { currentUser: { id: `user-${account}`, apiKeyPublic: account } } }),
        });
        render(
            <MockProvider client={client} config={config()}>
                <ApiKeyButtons />
                <Auth apiMode>
                    <AieraChat />
                </Auth>
            </MockProvider>
        );
        await waitForChannels(0, channelsFor('KEY_A'));

        fireEvent.click(screen.getByText('KEY_B'));

        await waitFor(() => {
            const newest = mockRealtimeClients[mockRealtimeClients.length - 1] as MockRealtime;
            expect(requestedChannels(newest)).toEqual(channelsFor('KEY_B'));
        });
        const open = mockRealtimeClients.filter((realtime) => realtime.close.mock.calls.length === 0);
        expect(open).toEqual([mockRealtimeClients[mockRealtimeClients.length - 1]]);
    });

    test('keeps streaming on one client through a chat switch and a follow-up prompt', async () => {
        renderWithAuth();
        fireEvent.click(await screen.findByText('KEY_A'));
        await waitForChannels(0, channelsFor('KEY_A'));
        const realtime = mockRealtimeClients[0] as MockRealtime;

        act(() => useChatStore.setState({ chatId: '8' }));
        await waitForChannels(0, [...channelsFor('KEY_A'), ...channelsFor('KEY_A', '8')]);
        const channel = realtime.channels.get('user:42:chat:8') as Record<string, jest.Mock>;
        await waitFor(() => expect(channel.subscribe).toHaveBeenCalled());
        await act(() => new Promise((resolve) => setTimeout(resolve, 50))); // The chat switch resets on the next frame

        const stream = (content: string, created_at: string) => {
            const message = { blocks: [{ content, type: 'text' }], created_at, message_type: 'response' };
            const data = { content: window.btoa(JSON.stringify(message)), is_final: false };
            act(() => (channel.subscribe?.mock.calls as Array<[(m: unknown) => void]>)[0]?.[0]({ data }));
        };
        const streamedContent = () => {
            const update = (mockSetMessages.mock.calls as Array<[(m: unknown[]) => unknown]>).pop()?.[0];
            return JSON.stringify(update?.([]));
        };
        stream('first answer', '2026-12-17T00:00:01Z');
        expect(streamedContent()).toContain('first answer');

        await act(async () => {
            fireEvent.click(screen.getByText('Send'));
            await new Promise((resolve) => setTimeout(resolve, 50));
        });
        stream('second answer', '2026-12-17T00:00:02Z');
        expect(streamedContent()).toContain('second answer');

        expect(mockRealtimeClients).toHaveLength(1);
        expect(realtime.close).not.toHaveBeenCalled();
        expect(ablyTokenRequests).toEqual(['KEY_A']);
    });
});
