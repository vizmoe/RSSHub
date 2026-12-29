import type { Context } from 'hono';
import { Api } from 'teleproto';
import { ChannelPrivateError } from 'teleproto/errors/index.js';
import { returnBigInt } from 'teleproto/Helpers.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { config } from '@/config';
import { route as channelRoute } from '@/routes/telegram/channel';
import { handleMedia } from '@/routes/telegram/channel-media';
import handler from '@/routes/telegram/tglib/channel';
import { getClient } from '@/routes/telegram/tglib/client';
import { md5 } from '@/utils/hash';
import ofetch from '@/utils/ofetch';
import { getTelegramMessageLink, parseTelegramMessageId } from '@/utils/telegram-message';

vi.mock(import('@/routes/telegram/tglib/client'), async (importOriginal) => ({
    ...(await importOriginal()),
    getClient: vi.fn(),
}));
vi.mock('@/utils/cache', () => ({
    default: {
        get: vi.fn(),
        set: vi.fn(),
        tryGet: vi.fn(<T>(_key: string, fn: () => T) => fn()),
    },
}));
vi.mock('@/utils/ofetch', () => ({ default: vi.fn() }));

describe('telegram message link', () => {
    it('builds a canonical message URL', () => {
        expect(getTelegramMessageLink('awesomeRSSHub', 8255)).toBe('https://t.me/awesomeRSSHub/8255');
        expect(getTelegramMessageLink('@awesomeRSSHub', '8255')).toBe('https://t.me/awesomeRSSHub/8255');
    });

    it('parses message ids from data-post and t.me links', () => {
        expect(parseTelegramMessageId('awesomeRSSHub/8255')).toBe('8255');
        expect(parseTelegramMessageId('https://t.me/awesomeRSSHub/8255')).toBe('8255');
        expect(parseTelegramMessageId('https://t.me/s/awesomeRSSHub/8255')).toBe('8255');
        expect(parseTelegramMessageId('https://t.me/awesomeRSSHub/8255?single')).toBe('8255');
        expect(parseTelegramMessageId('https://t.me/awesomeRSSHub/8255#tg-me')).toBe('8255');
        expect(parseTelegramMessageId()).toBeUndefined();
        expect(parseTelegramMessageId('https://t.me/awesomeRSSHub')).toBeUndefined();
    });

    it('keeps canonical links and stable GUIDs in API channel feeds', async () => {
        const peer = new Api.InputPeerChannel({ channelId: returnBigInt(1), accessHash: returnBigInt(2) });
        const entity = new Api.Channel({ id: returnBigInt(1), title: 'RSSHub', photo: new Api.ChatPhotoEmpty(), date: 1_700_000_000 });
        const client = {
            getInputEntity: vi.fn().mockResolvedValue(peer),
            getEntity: vi.fn().mockResolvedValue(entity),
            getMessages: vi.fn().mockResolvedValue([
                { id: 8255, text: 'First message', message: 'First message', date: 1_700_000_001 },
                { id: 8254, text: 'Second message', message: 'Second message', date: 1_700_000_000 },
            ]),
        };
        vi.mocked(getClient).mockResolvedValue(client as unknown as Awaited<ReturnType<typeof getClient>>);
        const ctx = {
            req: {
                param: (name: string) => (name === 'username' ? 'awesomeRSSHub' : undefined),
                url: 'https://feeds.example/telegram/channel/awesomeRSSHub',
            },
        } as Context;

        const feed = await handler(ctx);

        expect(feed.item).toHaveLength(2);
        expect(feed.item[0]).toMatchObject({ link: 'https://t.me/awesomeRSSHub/8255', guid: 'https://t.me/awesomeRSSHub/8255' });
        expect(feed.item[1]).toMatchObject({ link: 'https://t.me/awesomeRSSHub/8254', guid: 'https://t.me/awesomeRSSHub/8254' });
        expect(feed.item[0].description).toContain('First message');
    });
});

const privateError = () => new ChannelPrivateError({ request: new Api.channels.GetChannels({ id: [] }) });
const photoMedia = (id: number) => new Api.MessageMediaPhoto({ photo: new Api.PhotoEmpty({ id: returnBigInt(id) }) });

const makeForwardedContext = (param: (name: string) => string | undefined, url: string, headers: Record<string, string>) => {
    const setHeader = vi.fn();
    const lowerHeaders = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    return {
        setHeader,
        ctx: {
            req: {
                param,
                url,
                header: (name: string) => lowerHeaders[name.toLowerCase()],
            },
            header: setHeader,
        } as unknown as Context,
    };
};

describe('Telegram API channel forwards', () => {
    const peer = new Api.InputPeerChannel({ channelId: returnBigInt(1), accessHash: returnBigInt(2) });
    const source = new Api.PeerChannel({ channelId: returnBigInt(3) });
    const entity = new Api.Channel({ id: returnBigInt(1), title: 'Public channel', photo: new Api.ChatPhotoEmpty(), date: 1_700_000_000 });
    const client = {
        getInputEntity: vi.fn(),
        getEntity: vi.fn(),
        getMessages: vi.fn(),
    };
    const ctx = {
        req: {
            param: (name: string) => (name === 'username' ? 'public_channel' : undefined),
            url: 'https://feeds.example/telegram/channel/public_channel',
            header: vi.fn(),
        },
    } as unknown as Context;

    function message(id: number, text: string, forwarded = false, photo = false) {
        return {
            id,
            text,
            message: text,
            date: 1_700_000_000 + id,
            ...(forwarded && { fwdFrom: { fromId: source } }),
            ...(photo && { media: new Api.MessageMediaPhoto({ photo: new Api.PhotoEmpty({ id: returnBigInt(id) }) }) }),
        };
    }

    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(getClient).mockResolvedValue(client as unknown as Awaited<ReturnType<typeof getClient>>);
        client.getInputEntity.mockResolvedValue(peer);
        client.getEntity.mockImplementation((input) => {
            if (input instanceof Api.InputPeerChannel) {
                return Promise.resolve(entity);
            }
            return Promise.reject(privateError());
        });
        client.getMessages.mockResolvedValue([message(100, 'Public forwarded message', true), message(99, 'Other public message')]);
    });

    it('keeps the public feed when a forwarded source is inaccessible', async () => {
        const feed = await handler(ctx);

        expect(feed.item).toHaveLength(2);
        expect(feed.item[0]).toMatchObject({ title: 'Public forwarded message', link: 'https://t.me/public_channel/100', author: 'Public channel' });
        expect(feed.item[0].description).toContain('Public forwarded message');
        expect(feed.item[1].description).toContain('Other public message');
        expect(client.getEntity).toHaveBeenCalledTimes(1);
    });

    it('keeps textless forwarded media as its own item', async () => {
        client.getMessages.mockResolvedValue([message(100, '', true, true), message(99, 'Other public message'), message(98, 'Earlier public message')]);

        const feed = await handler(ctx);

        expect(feed.item).toHaveLength(3);
        expect(feed.item[0].link).toBe('https://t.me/public_channel/100');
        expect(feed.item[0].description).toContain('https://feeds.example/telegram/media/public_channel/100');
        expect(feed.item[1].description).not.toContain('/telegram/media/');
    });

    it('still reports access failures for the subscribed channel itself', async () => {
        const error = privateError();
        client.getEntity.mockRejectedValueOnce(error);

        await expect(handler(ctx)).rejects.toBe(error);
        expect(client.getMessages).not.toHaveBeenCalled();
    });

    it.each([
        ['https://feeds.example/rss/telegram/channel/public_channel?key=secret&limit=5', undefined],
        ['https://feeds.example/telegram/channel/public_channel?code=signed&limit=5', '/rss/'],
    ])('keeps requester credentials out of media URLs and signs media paths when ACCESS_KEY is set (%s)', async (url, forwardedPrefix) => {
        client.getMessages.mockResolvedValue([message(100, 'Forwarded photo', true, true)]);
        const requestContext = {
            req: {
                param: ctx.req.param,
                url,
                header: () => forwardedPrefix,
            },
        } as unknown as Context;
        const previousAccessKey = config.accessKey;

        try {
            config.accessKey = '';
            const publicFeed = await handler(requestContext);

            expect(publicFeed.item[0]).toMatchObject({ link: 'https://t.me/public_channel/100', guid: 'https://t.me/public_channel/100' });
            expect(publicFeed.item[0].description).toContain('<img src="https://feeds.example/rss/telegram/media/public_channel/100"');
            expect(publicFeed.item[0].description).not.toContain('key=');
            expect(publicFeed.item[0].description).not.toContain('code=');
            expect(publicFeed.item[0].description).not.toContain('limit=');

            config.accessKey = 'instance-secret';
            const expectedCode = md5('/telegram/media/public_channel/100instance-secret');
            const protectedFeed = await handler(requestContext);

            expect(protectedFeed.item[0].description).toContain(`<img src="https://feeds.example/rss/telegram/media/public_channel/100?code=${expectedCode}"`);
            expect(protectedFeed.item[0].description).not.toContain('key=secret');
            expect(protectedFeed.item[0].description).not.toContain('code=signed');
        } finally {
            config.accessKey = previousAccessKey;
        }
    });

    it('honors X-Forwarded-Proto and X-Forwarded-Host for media URLs and falls back on malformed proxy headers', async () => {
        client.getMessages.mockResolvedValue([message(100, 'Forwarded photo', false, true)]);
        const previousAccessKey = config.accessKey;
        try {
            config.accessKey = 'instance-secret';
            const expectedCode = md5('/telegram/media/public_channel/100instance-secret');

            const cloudflared = makeForwardedContext(ctx.req.param, 'http://rsshub.viz.moe/telegram/channel/public_channel?key=secret', {
                'x-forwarded-proto': 'https',
            });
            const cloudflaredFeed = await handler(cloudflared.ctx);
            expect(cloudflaredFeed.item[0].description).toContain(`<img src="https://rsshub.viz.moe/telegram/media/public_channel/100?code=${expectedCode}"`);
            expect(cloudflared.setHeader).toHaveBeenCalledWith('Vary', 'X-Forwarded-Host, X-Forwarded-Proto', { append: true });

            const multiHop = makeForwardedContext(ctx.req.param, 'http://internal:1200/telegram/channel/public_channel', {
                'x-forwarded-proto': 'http, HTTPS',
                'x-forwarded-host': 'attacker.example, feeds.example',
                'x-forwarded-prefix': '/rss/',
            });
            const multiHopFeed = await handler(multiHop.ctx);
            expect(multiHopFeed.item[0].description).toContain(`<img src="https://feeds.example/rss/telegram/media/public_channel/100?code=${expectedCode}"`);

            const malformed = makeForwardedContext(ctx.req.param, 'http://rsshub.viz.moe/telegram/channel/public_channel', {
                'x-forwarded-proto': 'https',
                'x-forwarded-host': 'user:pass@evil.example',
            });
            const malformedFeed = await handler(malformed.ctx);
            expect(malformedFeed.item[0].description).toContain(`<img src="https://rsshub.viz.moe/telegram/media/public_channel/100?code=${expectedCode}"`);

            const pathInjected = makeForwardedContext(ctx.req.param, 'http://rsshub.viz.moe/telegram/channel/public_channel', {
                'x-forwarded-proto': 'https',
                'x-forwarded-host': 'evil.example/injected',
            });
            const pathInjectedFeed = await handler(pathInjected.ctx);
            expect(pathInjectedFeed.item[0].description).toContain(`<img src="https://rsshub.viz.moe/telegram/media/public_channel/100?code=${expectedCode}"`);
        } finally {
            config.accessKey = previousAccessKey;
        }
    });

    it('still reports failures while reading the subscribed channel history', async () => {
        const error = new Error('History unavailable');
        client.getMessages.mockRejectedValueOnce(error);

        await expect(handler(ctx)).rejects.toBe(error);
    });
});

describe('Telegram API channel replies and quotes', () => {
    const peer = new Api.InputPeerChannel({ channelId: returnBigInt(1_188_515_781), accessHash: returnBigInt(2) });
    const entity = new Api.Channel({ id: returnBigInt(1_188_515_781), title: 'Reorx’s Forge', username: 'reorx_share', photo: new Api.ChatPhotoEmpty(), date: 1_700_000_000 });
    const client = {
        getInputEntity: vi.fn(),
        getEntity: vi.fn(),
        getMessages: vi.fn(),
        invoke: vi.fn(),
    };
    const ctx = {
        req: {
            param: (name: string) => (name === 'username' ? 'reorx_share' : undefined),
            url: 'https://feeds.example/telegram/channel/reorx_share',
            header: vi.fn(),
        },
    } as unknown as Context;

    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(getClient).mockResolvedValue(client as unknown as Awaited<ReturnType<typeof getClient>>);
        client.getInputEntity.mockResolvedValue(peer);
        client.getEntity.mockImplementation((input) => {
            if (input instanceof Api.InputPeerChannel) {
                return Promise.resolve(entity);
            }
            return Promise.reject(privateError());
        });
        client.invoke.mockResolvedValue({ updates: [] });
    });

    it('renders cross-channel quote replies with source author, public link, and formatted quote text', async () => {
        const quotedPeer = new Api.PeerChannel({ channelId: returnBigInt(1_491_346_846) });
        const quotedChannel = new Api.Channel({
            id: returnBigInt(1_491_346_846),
            title: '追尾游戏热点',
            username: 'Vwyxrd',
            photo: new Api.ChatPhotoEmpty(),
            date: 1_700_000_000,
        });
        const entities = new Map<string, Api.TypeChat>([['-1001491346846', quotedChannel]]);

        client.getMessages.mockResolvedValue([
            {
                id: 7299,
                text: '为什么不是《沉星之序》啊',
                message: '为什么不是《沉星之序》啊',
                date: 1_796_967_155,
                _entities: entities,
                replyTo: new Api.MessageReplyHeader({
                    quote: true,
                    replyToMsgId: 11081,
                    replyToPeerId: quotedPeer,
                    replyFrom: new Api.MessageFwdHeader({
                        fromId: quotedPeer,
                        date: 1_796_947_458,
                        channelPost: 11081,
                        postAuthor: 'Liao wh',
                    }),
                    quoteText: '最佳独立游戏：《挖掘者米娜》',
                    quoteEntities: [new Api.MessageEntityBold({ offset: 0, length: 6 })],
                }),
            },
        ]);

        const feed = await handler(ctx);

        expect(feed.item).toHaveLength(1);
        expect(feed.item[0].description).toContain('<div class="rsshub-quote"><blockquote>');
        expect(feed.item[0].description).toContain('<a href="https://t.me/Vwyxrd/11081"><b>追尾游戏热点</b>:</a>');
        expect(feed.item[0].description).toContain('<strong>最佳独立游戏</strong>：《挖掘者米娜》');
        expect(feed.item[0].description).toContain('<p>为什么不是《沉星之序》啊</p>');
        expect(feed.item[0]._extra).toEqual({
            links: [
                {
                    type: 'reply',
                    url: 'https://t.me/Vwyxrd/11081',
                },
            ],
        });
        expect(client.getEntity).toHaveBeenCalledTimes(1);
    });

    it('renders private or inaccessible cross-channel quotes without failing or emitting broken links', async () => {
        const privatePeer = new Api.PeerChannel({ channelId: returnBigInt(9_999_999) });
        const unknownPrivatePeer = new Api.PeerChannel({ channelId: returnBigInt(8_888_888) });
        const forbiddenChannel = new Api.ChannelForbidden({
            id: returnBigInt(9_999_999),
            accessHash: returnBigInt(5),
            title: 'Private Channel',
        });

        client.getMessages.mockResolvedValue([
            {
                id: 7305,
                text: 'Comment on forbidden channel',
                message: 'Comment on forbidden channel',
                date: 1_796_967_200,
                _entities: new Map<string, Api.TypeChat>([['-1009999999', forbiddenChannel]]),
                replyTo: new Api.MessageReplyHeader({
                    quote: true,
                    replyToMsgId: 42,
                    replyToPeerId: privatePeer,
                    quoteText: 'Quoted from forbidden channel',
                }),
            },
            {
                id: 7304,
                text: 'Comment on unknown private peer',
                message: 'Comment on unknown private peer',
                date: 1_796_967_190,
                replyTo: new Api.MessageReplyHeader({
                    quote: true,
                    replyToMsgId: 7,
                    replyToPeerId: unknownPrivatePeer,
                    replyFrom: new Api.MessageFwdHeader({
                        fromName: 'Hidden Author',
                        date: 1_796_940_000,
                    }),
                    quoteText: 'Quoted from hidden author',
                }),
            },
        ]);

        const feed = await handler(ctx);

        expect(feed.item).toHaveLength(2);
        expect(feed.item[0].description).toContain('<b>Private Channel</b>:');
        expect(feed.item[0].description).toContain('Quoted from forbidden channel');
        expect(feed.item[0].description).not.toContain('t.me//');
        expect(feed.item[0]._extra).toBeUndefined();

        expect(feed.item[1].description).toContain('<b>Hidden Author</b>:');
        expect(feed.item[1].description).toContain('Quoted from hidden author');
        expect(feed.item[1]._extra).toBeUndefined();
    });

    it('renders same-channel replies for in-batch messages, polls, albums, and older out-of-batch messages', async () => {
        const pollMedia = new Api.MessageMediaPoll({
            poll: new Api.Poll({
                id: returnBigInt(55),
                question: new Api.TextWithEntities({ text: '大家有去使用每月赠送的 API 额度吗？', entities: [] }),
                answers: [],
                hash: returnBigInt(0),
            }),
            results: new Api.PollResults({}),
        });

        const albumGroupId = returnBigInt(9001);
        client.getMessages
            .mockResolvedValueOnce([
                {
                    id: 7298,
                    text: '',
                    message: '',
                    date: 1_796_960_101,
                    groupedId: albumGroupId,
                    media: photoMedia(7298),
                },
                {
                    id: 7297,
                    text: 'https://www.bilibili.com/video/BV1jjC7zqEcL/',
                    message: 'https://www.bilibili.com/video/BV1jjC7zqEcL/',
                    date: 1_796_960_100,
                    groupedId: albumGroupId,
                    media: photoMedia(7297),
                    replyTo: new Api.MessageReplyHeader({
                        replyToMsgId: 7290,
                    }),
                },
                {
                    id: 7290,
                    text: '听一曲《鸟之诗》悼念麻枝准，唉',
                    message: '听一曲《鸟之诗》悼念麻枝准，唉',
                    date: 1_796_950_000,
                },
                {
                    id: 7286,
                    text: '开始使用 pi 了',
                    message: '开始使用 pi 了',
                    date: 1_796_940_000,
                    replyTo: new Api.MessageReplyHeader({
                        replyToMsgId: 7285,
                    }),
                },
                {
                    id: 7285,
                    text: '',
                    message: '',
                    date: 1_796_939_000,
                    media: pollMedia,
                },
                {
                    id: 7263,
                    text: '鉴于很满意，我又买了一个',
                    message: '鉴于很满意，我又买了一个',
                    date: 1_796_900_000,
                    replyTo: new Api.MessageReplyHeader({
                        replyToMsgId: 7247,
                    }),
                },
            ])
            .mockResolvedValueOnce([
                {
                    id: 7247,
                    text: 'Google One 有正经的黑五促销，亲测有效',
                    message: 'Google One 有正经的黑五促销，亲测有效',
                    date: 1_796_800_000,
                },
            ]);

        const feed = await handler(ctx);

        expect(client.getMessages).toHaveBeenCalledTimes(2);
        expect(client.getMessages).toHaveBeenNthCalledWith(2, client.getMessages.mock.calls[0][0], { ids: [7247] });
        expect(feed.item).toHaveLength(5);

        // Album item 7297+7298 replying to in-batch 7290
        expect(feed.item[0].link).toBe('https://t.me/reorx_share/7297');
        expect(feed.item[0].description).toContain('<a href="https://t.me/reorx_share/7290"><b>Reorx’s Forge</b>:</a>');
        expect(feed.item[0].description).toContain('听一曲《鸟之诗》悼念麻枝准，唉');

        // 7290 itself has no quote block (album reply did not leak)
        expect(feed.item[1].link).toBe('https://t.me/reorx_share/7290');
        expect(feed.item[1].description).not.toContain('rsshub-quote');

        // 7286 replying to in-batch poll 7285
        expect(feed.item[2].link).toBe('https://t.me/reorx_share/7286');
        expect(feed.item[2].description).toContain('<a href="https://t.me/reorx_share/7285"><b>Reorx’s Forge</b>:</a>');
        expect(feed.item[2].description).toContain('大家有去使用每月赠送的 API 额度吗？');

        // 7263 replying to out-of-batch 7247
        expect(feed.item[4].link).toBe('https://t.me/reorx_share/7263');
        expect(feed.item[4].description).toContain('<a href="https://t.me/reorx_share/7247"><b>Reorx’s Forge</b>:</a>');
        expect(feed.item[4].description).toContain('Google One 有正经的黑五促销，亲测有效');
    });

    it('renders story replies, external non-quote replies, and replies to sibling-captioned albums', async () => {
        const externalPeer = new Api.PeerChannel({ channelId: returnBigInt(2_222_222) });
        const externalChannel = new Api.Channel({
            id: returnBigInt(2_222_222),
            title: 'External News',
            usernames: [new Api.Username({ username: 'ext_news', active: true })],
            photo: new Api.ChatPhotoEmpty(),
            date: 1_700_000_000,
        });
        const entities = new Map<string, Api.TypeChat>([['-1002222222', externalChannel]]);
        const externalReplyPhoto = photoMedia(501);
        const siblingAlbumGroupId = returnBigInt(4444);

        client.getMessages
            .mockResolvedValueOnce([
                {
                    id: 7403,
                    text: 'Replying to story',
                    message: 'Replying to story',
                    date: 1_797_000_003,
                    _entities: entities,
                    replyTo: new Api.MessageReplyStoryHeader({
                        peer: externalPeer,
                        storyId: 99,
                    }),
                },
                {
                    id: 7402,
                    text: 'Replying to full external post',
                    message: 'Replying to full external post',
                    date: 1_797_000_002,
                    _entities: entities,
                    replyTo: new Api.MessageReplyHeader({
                        replyToMsgId: 501,
                        replyToPeerId: externalPeer,
                        replyMedia: externalReplyPhoto,
                    }),
                },
                {
                    id: 7401,
                    text: 'Replying to album image without direct caption',
                    message: 'Replying to album image without direct caption',
                    date: 1_797_000_001,
                    replyTo: new Api.MessageReplyHeader({
                        replyToMsgId: 7399,
                    }),
                },
                {
                    id: 7399,
                    text: '',
                    message: '',
                    date: 1_796_999_999,
                    groupedId: siblingAlbumGroupId,
                    media: photoMedia(7399),
                },
                {
                    id: 7398,
                    text: 'Album sibling caption',
                    message: 'Album sibling caption',
                    date: 1_796_999_998,
                    groupedId: siblingAlbumGroupId,
                    media: photoMedia(7398),
                },
            ])
            .mockRejectedValueOnce(privateError());

        const feed = await handler(ctx);

        expect(feed.item).toHaveLength(4);
        // Story reply
        expect(feed.item[0].description).toContain('<a href="https://t.me/ext_news/s/99"><b>External News</b>:</a>');
        expect(feed.item[0].description).toContain('<p>[Story]</p>');

        // External non-quote reply falls back to replyMedia summary when external getMessages fails
        expect(feed.item[1].description).toContain('<a href="https://t.me/ext_news/501"><b>External News</b>:</a>');
        expect(feed.item[1].description).toContain('<p>[Photo]</p>');

        // Reply to album item 7399 resolves sibling 7398's caption
        expect(feed.item[2].description).toContain('<a href="https://t.me/reorx_share/7399"><b>Reorx’s Forge</b>:</a>');
        expect(feed.item[2].description).toContain('<p>Album sibling caption</p>');
    });
});

describe('Telegram web preview channel replies and quotes', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('sanitizes malformed cross-channel quote links and resolves same-page poll replies', async () => {
        vi.mocked(ofetch).mockResolvedValue(`
            <div class="tgme_channel_info_header_title">Reorx’s Forge</div>
            <div class="tgme_channel_info_description">Channel description</div>
            <section class="tgme_channel_history">
                <div class="tgme_widget_message_wrap">
                    <div class="tgme_widget_message" data-post="reorx_share/7285">
                        <div class="tgme_widget_message_bubble">
                            <div class="tgme_widget_message_poll">
                                <div class="tgme_widget_message_poll_question">大家有去使用每月赠送的 API 额度吗？</div>
                                <div class="tgme_widget_message_poll_type">Anonymous Poll</div>
                                <div class="tgme_widget_message_poll_option">
                                    <div class="tgme_widget_message_poll_option_percent">50%</div>
                                    <div class="tgme_widget_message_poll_option_text">有</div>
                                </div>
                            </div>
                            <a class="tgme_widget_message_date" href="https://t.me/reorx_share/7285">
                                <time datetime="2026-12-05T03:23:08+00:00">03:23</time>
                            </a>
                        </div>
                    </div>
                </div>
                <div class="tgme_widget_message_wrap">
                    <div class="tgme_widget_message" data-post="reorx_share/7286">
                        <div class="tgme_widget_message_bubble">
                            <a class="tgme_widget_message_reply" href="https://t.me/reorx_share/7285">
                                <div class="tgme_widget_message_author">
                                    <span class="tgme_widget_message_author_name">Reorx’s Forge</span>
                                </div>
                                <div class="tgme_widget_message_text js-message_reply_text"></div>
                            </a>
                            <div class="tgme_widget_message_text js-message_text">开始使用 pi 了</div>
                            <a class="tgme_widget_message_date" href="https://t.me/reorx_share/7286">
                                <time datetime="2026-12-05T04:00:00+00:00">04:00</time>
                            </a>
                        </div>
                    </div>
                </div>
                <div class="tgme_widget_message_wrap">
                    <div class="tgme_widget_message" data-post="reorx_share/7299">
                        <div class="tgme_widget_message_bubble">
                            <a class="tgme_widget_message_reply tgme_widget_message_reply_quote" href="https://t.me//11081">
                                <div class="tgme_widget_message_author">
                                    <span class="tgme_widget_message_author_name"></span>
                                </div>
                                <div class="tgme_widget_message_text js-message_reply_text">最佳独立游戏：《挖掘者米娜》</div>
                            </a>
                            <div class="tgme_widget_message_text js-message_text">为什么不是《沉星之序》啊</div>
                            <a class="tgme_widget_message_date" href="https://t.me/reorx_share/7299">
                                <time datetime="2026-12-11T05:32:35+00:00">05:32</time>
                            </a>
                        </div>
                    </div>
                </div>
            </section>
        `);

        const webCtx = {
            req: {
                param: (name: string) => {
                    if (name === 'username') {
                        return 'reorx_share';
                    }
                    if (name === 'routeParams') {
                        return 'showReplyTo=1';
                    }
                    return;
                },
            },
        } as unknown as Context;

        const feed = await (channelRoute.handler as (ctx: Context) => Promise<any>)(webCtx);

        expect(feed.item).toHaveLength(3);
        // Item 0 is 7299 (reversed chronological order)
        expect(feed.item[0].link).toBe('https://t.me/reorx_share/7299');
        expect(feed.item[0].description).toContain('最佳独立游戏：《挖掘者米娜》');
        expect(feed.item[0].description).not.toContain('https://t.me//11081');
        expect(feed.item[0].description).not.toContain('<b></b>:');
        expect(feed.item[0]._extra).toBeUndefined();

        // Item 1 is 7286 replying to poll 7285
        expect(feed.item[1].link).toBe('https://t.me/reorx_share/7286');
        expect(feed.item[1].description).toContain('大家有去使用每月赠送的 API 额度吗？');
        expect(feed.item[1].description).not.toContain('<p></p>');
    });
});

const makeWebPagePhoto = (id: number) =>
    new Api.Photo({
        id: returnBigInt(id),
        accessHash: returnBigInt(id + 1),
        fileReference: Buffer.from([1, 2, 3]),
        date: 1_700_000_000,
        sizes: [],
        dcId: 2,
    });

const makeWebPageVideo = (id: number) =>
    new Api.Document({
        id: returnBigInt(id),
        accessHash: returnBigInt(id + 1),
        fileReference: Buffer.from([4, 5, 6]),
        date: 1_700_000_000,
        mimeType: 'video/mp4',
        size: returnBigInt(1024),
        dcId: 2,
        attributes: [new Api.DocumentAttributeVideo({ duration: 5, w: 640, h: 360 })],
    });

const makeWebPageMedia = (webpage: Api.TypeWebPage) => new Api.MessageMediaWebPage({ webpage });

const makeWebPage = (id: number, props: Omit<ConstructorParameters<typeof Api.WebPage>[0], 'id' | 'hash'>) =>
    new Api.WebPage({
        id: returnBigInt(id),
        hash: id,
        ...props,
    });

describe('Telegram API channel link previews', () => {
    const peer = new Api.InputPeerChannel({ channelId: returnBigInt(1_188_515_781), accessHash: returnBigInt(2) });
    const entity = new Api.Channel({ id: returnBigInt(1_188_515_781), title: 'Reorx’s Forge', username: 'reorx_share', photo: new Api.ChatPhotoEmpty(), date: 1_700_000_000 });
    const client = {
        getInputEntity: vi.fn(),
        getEntity: vi.fn(),
        getMessages: vi.fn(),
        downloadMedia: vi.fn(),
    };

    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(getClient).mockResolvedValue(client as unknown as Awaited<ReturnType<typeof getClient>>);
        client.getInputEntity.mockResolvedValue(peer);
        client.getEntity.mockResolvedValue(entity);
    });

    it('renders webpage previews with photos, documents, and text-only metadata after the message caption', async () => {
        const previousAccessKey = config.accessKey;
        config.accessKey = 'instance-secret';
        const { ctx } = makeForwardedContext((name: string) => (name === 'username' ? 'reorx_share' : undefined), 'http://rsshub.viz.moe/telegram/channel/reorx_share', {
            'x-forwarded-proto': 'https',
        });

        const photoPreview = makeWebPage(10, {
            url: 'https://vibench.dev/blog/what-agents-bring-you',
            displayUrl: 'vibench.dev/blog/what-agents-bring-you',
            siteName: 'Vibench',
            title: 'What Agents Bring You',
            description: 'Line 1\nLine 2',
            photo: makeWebPagePhoto(7410),
        });
        const videoPreview = makeWebPage(9, {
            url: 'https://example.com/demo',
            displayUrl: 'example.com/demo',
            siteName: 'Example Video',
            title: 'Demo clip',
            description: 'Short clip',
            document: makeWebPageVideo(7409),
        });
        const textPreview = makeWebPage(8, {
            url: 'https://tinyhost.space/mini-lingling',
            displayUrl: 'tinyhost.space/mini-lingling',
            siteName: 'tinyhost.space',
            title: 'mini-lingling',
            description: '15 键口袋琴陪练',
        });

        client.getMessages.mockResolvedValue([
            {
                id: 7410,
                text: 'https://vibench.dev/blog/what-agents-bring-you',
                message: 'https://vibench.dev/blog/what-agents-bring-you',
                date: 1_797_000_010,
                media: makeWebPageMedia(photoPreview),
            },
            {
                id: 7409,
                text: 'https://example.com/demo',
                message: 'https://example.com/demo',
                date: 1_797_000_009,
                media: makeWebPageMedia(videoPreview),
            },
            {
                id: 7408,
                text: 'https://tinyhost.space/mini-lingling/',
                message: 'https://tinyhost.space/mini-lingling/',
                date: 1_797_000_008,
                media: makeWebPageMedia(textPreview),
            },
        ]);

        try {
            const feed = await handler(ctx);
            expect(feed.item).toHaveLength(3);

            const photoItem = feed.item[0].description!;
            const photoCode = md5('/telegram/media/reorx_share/7410instance-secret');
            expect(photoItem).toContain('<blockquote><b>Vibench</b><br/><b><a href="https://vibench.dev/blog/what-agents-bring-you">What Agents Bring You</a></b><br/><p>Line 1<br/>Line 2</p>');
            expect(photoItem).toContain(`<img src="https://rsshub.viz.moe/telegram/media/reorx_share/7410?code=${photoCode}" alt=""/></blockquote>`);
            expect(photoItem.indexOf('<p>https://vibench.dev/blog/what-agents-bring-you</p>')).toBeLessThan(photoItem.indexOf('<blockquote>'));

            const videoItem = feed.item[1].description!;
            const videoCode = md5('/telegram/media/reorx_share/7409instance-secret');
            expect(videoItem).toContain('<blockquote><b>Example Video</b><br/><b><a href="https://example.com/demo">Demo clip</a></b><br/><p>Short clip</p><video');
            expect(videoItem).toContain(`https://rsshub.viz.moe/telegram/media/reorx_share/7409?code=${videoCode}`);

            const textOnlyItem = feed.item[2].description!;
            expect(textOnlyItem).toContain('<blockquote><b>tinyhost.space</b><br/><b><a href="https://tinyhost.space/mini-lingling">mini-lingling</a></b><br/><p>15 键口袋琴陪练</p></blockquote>');
            expect(textOnlyItem).not.toContain('<img');
        } finally {
            config.accessKey = previousAccessKey;
        }
    });

    it('escapes HTML, rejects unsafe webpage URLs, links siteName when title is absent, and skips empty or pending webpages', async () => {
        const { ctx } = makeForwardedContext((name: string) => (name === 'username' ? 'reorx_share' : undefined), 'https://feeds.example/telegram/channel/reorx_share', {});

        const unsafePreview = makeWebPage(20, {
            url: 'javascript:alert(1)',
            displayUrl: 'javascript:alert(1)',
            siteName: 'Site & <Co>',
            title: 'Title "quoted" <script>',
            description: 'Desc <b>raw</b>',
        });
        const siteOnlyPreview = makeWebPage(19, {
            url: 'https://x.com/user/status/1',
            displayUrl: 'x.com/user/status/1',
            siteName: 'X (formerly Twitter)',
            description: 'Post body',
        });
        const emptyPreview = new Api.WebPageEmpty({ id: returnBigInt(18) });
        const pendingPreview = new Api.WebPagePending({ id: returnBigInt(17), date: 1_797_000_017 });
        const bareUrlPreview = makeWebPage(16, {
            url: 'https://example.com',
            displayUrl: 'example.com',
        });

        client.getMessages.mockResolvedValue([
            {
                id: 7420,
                text: 'Unsafe preview',
                message: 'Unsafe preview',
                date: 1_797_000_020,
                media: makeWebPageMedia(unsafePreview),
            },
            {
                id: 7419,
                text: 'Site only',
                message: 'Site only',
                date: 1_797_000_019,
                media: makeWebPageMedia(siteOnlyPreview),
            },
            {
                id: 7418,
                text: 'Empty webpage',
                message: 'Empty webpage',
                date: 1_797_000_018,
                media: makeWebPageMedia(emptyPreview),
            },
            {
                id: 7417,
                text: 'Pending webpage',
                message: 'Pending webpage',
                date: 1_797_000_017,
                media: makeWebPageMedia(pendingPreview),
            },
            {
                id: 7416,
                text: 'Bare URL webpage',
                message: 'Bare URL webpage',
                date: 1_797_000_016,
                media: makeWebPageMedia(bareUrlPreview),
            },
        ]);

        const feed = await handler(ctx);
        expect(feed.item).toHaveLength(5);

        expect(feed.item[0].description).toContain('<b>Site &amp; &lt;Co&gt;</b>');
        expect(feed.item[0].description).toContain('<b>Title &quot;quoted&quot; &lt;script&gt;</b>');
        expect(feed.item[0].description).toContain('<p>Desc &lt;b&gt;raw&lt;/b&gt;</p>');
        expect(feed.item[0].description).not.toContain('javascript:');

        expect(feed.item[1].description).toContain('<blockquote><b><a href="https://x.com/user/status/1">X (formerly Twitter)</a></b><br/><p>Post body</p></blockquote>');

        expect(feed.item[2].description).not.toContain('<blockquote>');
        expect(feed.item[3].description).not.toContain('<blockquote>');
        expect(feed.item[4].description).not.toContain('<blockquote>');
    });

    it('serves webpage preview photos via handleMedia and returns 415 for webpages without media', async () => {
        const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
        const photo = makeWebPagePhoto(7430);
        const emptyDoc = new Api.DocumentEmpty({ id: returnBigInt(0) });
        client.downloadMedia.mockResolvedValueOnce(jpeg);

        const mediaWithPhoto = makeWebPageMedia(
            makeWebPage(30, {
                url: 'https://vibench.dev/blog/what-agents-bring-you',
                displayUrl: 'vibench.dev/blog/what-agents-bring-you',
                photo,
                document: emptyDoc,
            })
        );

        const textResponse = vi.fn((body: string, status: number) => new Response(body, { status }));
        const mediaCtx = { text: textResponse } as unknown as Context;

        const response = await handleMedia(mediaWithPhoto, client as unknown as Parameters<typeof handleMedia>[1], mediaCtx);
        expect(response.status).toBe(200);
        expect(response.headers.get('Content-Type')).toBe('image/jpeg');
        expect(Buffer.from(await response.arrayBuffer())).toEqual(jpeg);
        expect(client.downloadMedia).toHaveBeenCalledTimes(1);
        expect(client.downloadMedia.mock.calls[0][0]).toBeInstanceOf(Api.MessageMediaPhoto);
        expect((client.downloadMedia.mock.calls[0][0] as Api.MessageMediaPhoto).photo).toBe(photo);

        const emptyWebPage = makeWebPageMedia(new Api.WebPageEmpty({ id: returnBigInt(31) }));
        const unsupportedResponse = await handleMedia(emptyWebPage, client as unknown as Parameters<typeof handleMedia>[1], mediaCtx);
        expect(unsupportedResponse.status).toBe(415);
    });
});
