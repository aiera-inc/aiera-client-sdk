import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { fromPromise } from 'wonka';

import { getMockedClient, MockProvider } from '@aiera/client-sdk/testUtils';
import { ChatSessionStatus } from '@aiera/client-sdk/types';
import type { Config } from '@aiera/client-sdk/lib/config';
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

jest.mock('./messages', () => {
    const chatSession = { isLoading: false, messages: [], setMessages: jest.fn() };
    return {
        ChatMessageType: { PROMPT: 'prompt', RESPONSE: 'response', SOURCES: 'sources' },
        useChatSession: () => chatSession,
    };
});

jest.mock('../components/Header', () => ({ Header: () => <div data-testid="header" /> }));
jest.mock('../components/Messages/Prompt', () => ({ Prompt: () => null }));
jest.mock('../components/Messages/MessageFactory', () => ({ MessageFactory: () => null }));
jest.mock('../../Transcript', () => ({ Transcript: () => null }));
jest.mock('../panels/Menu', () => ({ Menu: () => null }));
jest.mock('../panels/Sources', () => ({ Sources: () => null }));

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
        const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        renderChat('malformed', () => fromPromise(Promise.resolve(tokenResponse('aiera-ably-client-undefined'))));

        const realtime = await waitForRealtime();
        await waitFor(() => expect(screen.getByTestId('header')).toBeInTheDocument());

        expect(consoleError).toHaveBeenCalledWith(
            'Cannot subscribe to chat channels: missing or unexpected Ably clientId'
        );
        expect(realtime.channels.get).not.toHaveBeenCalled();
        consoleError.mockRestore();
    });

    test('treats ttl as milliseconds and renews through authCallback with a fresh token', async () => {
        const consoleLog = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        const { client } = renderChat('renewal', () =>
            fromPromise(Promise.resolve(tokenResponse('aiera-ably-client-42')))
        );
        const realtime = await waitForRealtime();
        await waitFor(() => expect(screen.getByTestId('header')).toBeInTheDocument());
        expect(client.executeMutation).toHaveBeenCalledTimes(1);
        expect(consoleLog).toHaveBeenCalledWith(expect.stringContaining('expires in 3540s'));

        // Ably calls authCallback again when the token is about to expire
        const renewed = await act(() => realtime.requestToken());

        expect(client.executeMutation).toHaveBeenCalledTimes(2);
        expect(renewed.ttl).toBe(TTL);
        expect(renewed.clientId).toBe('aiera-ably-client-42');
        consoleLog.mockRestore();
    });
});
