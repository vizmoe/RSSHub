/* oxlint-disable no-await-in-loop */
import type { Context } from 'hono';
import { Api } from 'teleproto';
import { HTMLParser } from 'teleproto/extensions/html.js';
import { returnBigInt } from 'teleproto/Helpers.js';
import { getDisplayName, getPeerId } from 'teleproto/Utils.js';

import { config } from '@/config';
import type { DataItem } from '@/types';
import cache from '@/utils/cache';
import { md5 } from '@/utils/hash';
import { getPublicOrigin } from '@/utils/public-origin';
import { getTelegramMessageLink } from '@/utils/telegram-message';
import { parseDate, toRFC822 } from '@/utils/time';

import { getClient, getDocument, getFilename, unwrapMedia } from './client';

export function getGeoLink(geo: Api.GeoPoint) {
    return `<a href="https://www.google.com/maps/search/?api=1&query=${geo.lat}%2C${geo.long}" target="_blank">Geo LatLon: ${geo.lat}, ${geo.long}</a>`;
}

async function getPollResults(client, message, m: Api.MessageMediaPoll) {
    const resultsUpdateResponse = await client.invoke(new Api.messages.GetPollResults({ peer: message.peerId, msgId: message.id }));
    let results: Api.PollResults;
    if (resultsUpdateResponse?.updates[0] instanceof Api.UpdateMessagePoll) {
        results = resultsUpdateResponse.updates[0].results;
    }
    const txt = `<h4>${m.poll.quiz ? 'Quiz' : 'Poll'}: ${m.poll.question.text}</h4>
        <div><ul>${m.poll.answers
            .filter((a) => a instanceof Api.PollAnswer)
            .map((a) => {
                let answerTxt = a.text.text;
                const result = results.results?.find((r) => r.option.buffer === a.option.buffer);
                if (result?.voters !== undefined && results.totalVoters) {
                    answerTxt = `<strong>${Math.round((result.voters / results.totalVoters) * 100)}%</strong>: ${answerTxt}`;
                }
                return `<li>${answerTxt}</li>`;
            })
            .join('')}</ul></div>
    `;
    return txt;
}

function withSearchParams(src: string, params: Record<string, string>) {
    const url = new URL(src);
    for (const [key, value] of Object.entries(params)) {
        url.searchParams.set(key, value);
    }
    return url.href;
}

function getMessageMediaUrl(ctx: Context, username: string, messageId: number) {
    const request = new URL(ctx.req.url);
    const channelPathIndex = request.pathname.lastIndexOf('/telegram/channel/');
    const prefix = ctx.req.header?.('x-forwarded-prefix') ?? (channelPathIndex === -1 ? '' : request.pathname.slice(0, channelPathIndex));
    const url = getPublicOrigin(ctx);
    url.pathname = `/telegram/media/${username}/${messageId}`;
    if (config.accessKey) {
        // The feed is cached and shared by every client allowed to read it, so it must not carry the requester's own
        // key or code; the access code of the media path itself is the same for all of them and only opens that path.
        // The reverse proxy strips the prefix before access control sees the path, so the code is computed without it.
        url.searchParams.set('code', md5(url.pathname + config.accessKey));
    }
    url.pathname = prefix.replace(/\/+$/, '') + url.pathname;
    return url.href;
}

function getSafeHttpUrl(raw?: string): string {
    if (!raw) {
        return '';
    }
    try {
        const parsed = new URL(raw);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : '';
    } catch {
        return '';
    }
}

function getDocumentLink(src: string, m: Api.TypeMessageMedia, doc: Api.Document) {
    const mime = doc.mimeType;

    if (mime.startsWith('image/')) {
        return `<img src="${src}" alt=""/>`;
    }
    if (mime.startsWith('video/')) {
        const vid = doc.attributes.find((t) => t instanceof Api.DocumentAttributeVideo) ?? { w: 1080, h: 720 };
        return `<video controls preload="metadata" poster="${withSearchParams(src, { thumb: '' })}" width="${vid.w / 2}" height="${vid.h / 2}"><source src="${src}" type="${mime}"></video>`;
    }
    if (mime.startsWith('audio/')) {
        return `<div>${getAudioTitle(m)}</div><div><audio src="${src}"></audio></div>`;
    }
    if (mime.startsWith('application/')) {
        let linkText = `${getFilename(m)} (${humanFileSize(doc.size.valueOf())})`;
        if (mime.endsWith('x-tgsticker')) {
            linkText = ''; // remove filename, it's only an animated sticker
        }
        if ((doc.thumbs?.length ?? 0) > 0) {
            linkText = `<div><img src="${withSearchParams(src, { thumb: '' })}" alt=""/></div><div>${linkText}</div>`;
        }
        return `<a href="${src}" target="_blank">${linkText}</a>`;
    }
    return '';
}

function renderWebPagePreview(src: string, m: Api.MessageMediaWebPage): string {
    if (!(m.webpage instanceof Api.WebPage)) {
        return '';
    }
    const { webpage } = m;
    const safeUrl = getSafeHttpUrl(webpage.url);
    const siteName = webpage.siteName?.trim() || webpage.author?.trim() || '';
    const title = webpage.title?.trim() || '';
    const description = webpage.description?.trim() || '';

    let mediaHtml = '';
    const doc = getDocument(m);
    if (doc) {
        mediaHtml = getDocumentLink(src, m, doc);
    } else if (webpage.photo instanceof Api.Photo) {
        mediaHtml = `<img src="${src}" alt=""/>`;
    }

    if (!siteName && !title && !description && !mediaHtml) {
        return '';
    }

    let headerHtml = '';
    if (siteName && title) {
        headerHtml += `<b>${escapeHtml(siteName)}</b><br/>`;
        headerHtml += safeUrl ? `<b><a href="${escapeHtml(safeUrl)}">${escapeHtml(title)}</a></b><br/>` : `<b>${escapeHtml(title)}</b><br/>`;
    } else if (title) {
        headerHtml += safeUrl ? `<b><a href="${escapeHtml(safeUrl)}">${escapeHtml(title)}</a></b><br/>` : `<b>${escapeHtml(title)}</b><br/>`;
    } else if (siteName) {
        headerHtml += safeUrl ? `<b><a href="${escapeHtml(safeUrl)}">${escapeHtml(siteName)}</a></b><br/>` : `<b>${escapeHtml(siteName)}</b><br/>`;
    }
    const descriptionHtml = description ? `<p>${escapeHtml(description).replaceAll('\n', '<br/>')}</p>` : '';

    return `<blockquote>${headerHtml}${descriptionHtml}${mediaHtml}</blockquote>`;
}

export function getMediaLink(src: string, m: Api.TypeMessageMedia) {
    if (m instanceof Api.MessageMediaWebPage) {
        return renderWebPagePreview(src, m);
    }
    if (m instanceof Api.MessageMediaPhoto) {
        return `<img src="${src}" alt=""/>`;
    }
    const doc = getDocument(m);
    if (doc) {
        const docLink = getDocumentLink(src, m, doc);
        if (docLink) {
            return docLink;
        }
    }
    if ((m instanceof Api.MessageMediaGeo || m instanceof Api.MessageMediaGeoLive) && m.geo instanceof Api.GeoPoint) {
        return getGeoLink(m.geo);
    }
    if (m instanceof Api.MessageMediaContact) {
        return `Contact: <a href="tel:${m.phoneNumber}" target="_blank">${m.firstName} ${m.lastName} ${m.phoneNumber}</a>`;
        // TODO: download vCard as media ?
    }
    if (m instanceof Api.MessageMediaInvoice) {
        let description = m.description;
        if (m.photo?.url) {
            description = `<img src="${m.photo?.url}" /><br />${description}`;
        }
        return `<h4>${m.test ? 'TEST ' : ''}Invoice: ${m.title}</h4><div>${description}</div>`;
    }

    return m.className;
}

function humanFileSize(size: number) {
    const i = size === 0 ? 0 : Math.floor(Math.log(size) / Math.log(1024));
    return (size / Math.pow(1024, i)).toFixed(2) + ' ' + ['B', 'kB', 'MB', 'GB', 'TB'][i];
}

function getAudioTitle(x: Api.TypeMessageMedia) {
    if (x instanceof Api.MessageMediaDocument && x.document instanceof Api.Document) {
        const attr = x.document.attributes.find((x) => x instanceof Api.DocumentAttributeAudio);
        if (attr) {
            return `${attr.performer} - ${attr.title} (${humanDuration(attr.duration)})`;
        }
    }
    return getFilename(x);
}

function humanDuration(seconds: number) {
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const remainingSeconds = seconds % 60;

    // Format time components with leading zeros if necessary
    const paddedMinutes = String(minutes).padStart(2, '0');
    const paddedSeconds = String(remainingSeconds).padStart(2, '0');

    // Construct the time string conditionally
    if (hours > 0) {
        return `${hours}:${paddedMinutes}:${paddedSeconds}`; // Show hours, minutes, and seconds
    }
    if (minutes > 0) {
        return `${minutes}:${paddedSeconds}`; // Show minutes and seconds
    }
    return `0:${paddedSeconds}`; // Show only seconds
}

type TelegramEntityLike = Api.TypeChat | Api.TypeUser;

type TelegramMessageLike = Pick<Api.Message, 'id' | 'date' | 'message' | 'text'> &
    Partial<Pick<Api.Message, 'entities' | 'fwdFrom' | 'forward' | 'groupedId' | 'media' | 'peerId' | 'replyMarkup' | 'replyTo' | 'sender'>> & {
        _entities?: Map<string, TelegramEntityLike>;
    };

type ReplyQuote = {
    html: string;
    link: string;
};

function escapeHtml(text: string) {
    return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function formatMessageHtml(text: string, entities?: Api.TypeMessageEntity[]) {
    return HTMLParser.unparse(text, entities).replaceAll('\n', '<br/>');
}

function getEntityTitle(target?: TelegramEntityLike): string {
    if (!target) {
        return '';
    }
    const displayName = getDisplayName(target);
    if (displayName) {
        return displayName;
    }
    if ('title' in target && typeof target.title === 'string') {
        return target.title;
    }
    return '';
}

function getEntityUsername(target?: TelegramEntityLike): string | undefined {
    if (!target) {
        return;
    }
    if ('username' in target && typeof target.username === 'string' && target.username) {
        return target.username;
    }
    if (!('usernames' in target) || !Array.isArray(target.usernames)) {
        return;
    }
    const active = target.usernames.find((entry) => entry.active && entry.username);
    if (active) {
        return active.username;
    }
    const fallback = target.usernames.find((entry) => entry.username);
    return fallback?.username;
}

function safeGetPeerKey(targetPeer: Api.TypePeer): string | undefined {
    try {
        return getPeerId(targetPeer);
    } catch {
        return;
    }
}

function summarizeReplyMedia(media?: Api.TypeMessageMedia): string {
    if (!media) {
        return '';
    }
    if (media instanceof Api.MessageMediaPoll) {
        const label = media.poll.quiz ? 'Quiz' : 'Poll';
        const question = formatMessageHtml(media.poll.question.text, media.poll.question.entities);
        return question ? `[${label}] ${question}` : `[${label}]`;
    }
    if (media instanceof Api.MessageMediaPhoto) {
        return '[Photo]';
    }
    if (media instanceof Api.MessageMediaWebPage) {
        if (media.webpage instanceof Api.WebPage) {
            const label = media.webpage.title || media.webpage.url;
            return label ? escapeHtml(label) : '';
        }
        return '';
    }
    if (media instanceof Api.MessageMediaGeo || media instanceof Api.MessageMediaGeoLive) {
        return '[Location]';
    }
    if (media instanceof Api.MessageMediaContact) {
        const fullName = [media.firstName, media.lastName].filter(Boolean).join(' ');
        return fullName ? `[Contact] ${escapeHtml(fullName)}` : '[Contact]';
    }
    if (media instanceof Api.MessageMediaStory) {
        return '[Story]';
    }
    if (media instanceof Api.MessageMediaDice) {
        return escapeHtml(media.emoticon);
    }
    const doc = getDocument(media);
    if (doc) {
        const stickerAttr = doc.attributes.find((attr) => attr instanceof Api.DocumentAttributeSticker);
        if (stickerAttr) {
            return stickerAttr.alt ? `[Sticker] ${escapeHtml(stickerAttr.alt)}` : '[Sticker]';
        }
        if (doc.attributes.some((attr) => attr instanceof Api.DocumentAttributeAnimated) || doc.mimeType === 'image/gif') {
            return '[GIF]';
        }
        const videoAttr = doc.attributes.find((attr) => attr instanceof Api.DocumentAttributeVideo);
        if (videoAttr || doc.mimeType.startsWith('video/')) {
            return videoAttr?.roundMessage ? '[Video Message]' : '[Video]';
        }
        const audioAttr = doc.attributes.find((attr) => attr instanceof Api.DocumentAttributeAudio);
        if (audioAttr || doc.mimeType.startsWith('audio/')) {
            return audioAttr?.voice ? '[Voice]' : `[Music] ${escapeHtml(getAudioTitle(media))}`;
        }
        return `[Document] ${escapeHtml(getFilename(media))}`;
    }
    return '';
}

function renderReplyQuote(author: string, link: string, bodyHtml: string): ReplyQuote {
    if (!author && !link && !bodyHtml) {
        return { html: '', link: '' };
    }
    const escapedAuthor = author ? escapeHtml(author) : '';
    const bodyParagraph = bodyHtml ? `<p>${bodyHtml}</p>` : '';
    let headerParagraph = '';
    if (escapedAuthor) {
        const suffix = bodyParagraph ? ':' : '';
        headerParagraph = link ? `<p><a href="${link}"><b>${escapedAuthor}</b>${suffix}</a></p>` : `<p><b>${escapedAuthor}</b>${suffix}</p>`;
    } else if (link) {
        headerParagraph = `<p><a href="${link}">${escapeHtml(link)}</a></p>`;
    }
    return {
        html: `<div class="rsshub-quote"><blockquote>${headerParagraph}${bodyParagraph}</blockquote></div>`,
        link,
    };
}

export default async function handler(ctx: Context) {
    ctx.header?.('Vary', 'X-Forwarded-Host, X-Forwarded-Proto', { append: true });
    const client = await getClient();
    const username = ctx.req.param('username');

    let peerCache = await cache.get(`telegram:inputEntity:${username}`);
    if (!peerCache) {
        const p = await client.getInputEntity(username!);
        peerCache = JSON.stringify(p.toJSON());
        // The channel ID and access hash do not change, and contacts.ResolveUsername is heavily rate limited
        await cache.set(`telegram:inputEntity:${username}`, peerCache, 30 * 24 * 60 * 60);
    }
    const peerData = JSON.parse(peerCache, (k, v) => (k === 'channelId' || k === 'accessHash' ? returnBigInt(v) : v));
    const peer = new Api.InputPeerChannel(peerData);

    const entity = await client.getEntity(peer);

    let attachments: string[] = [];
    let captions: string[] = [];
    let linkPreviews: string[] = [];
    let titleText = '';
    let groupReplyTo: Api.TypeMessageReplyHeader | undefined;
    const messages = (await client.getMessages(peer, { limit: 50 })) as TelegramMessageLike[];

    const messagesById = new Map<number, TelegramMessageLike>();
    const groupedCaptionById = new Map<string, { message: string; entities?: Api.TypeMessageEntity[] }>();
    const entitiesMap = new Map<string, TelegramEntityLike>();

    const registerMessage = (msg?: TelegramMessageLike) => {
        if (!msg || typeof msg.id !== 'number') {
            return;
        }
        messagesById.set(msg.id, msg);
        if (msg.groupedId && msg.message) {
            groupedCaptionById.set(msg.groupedId.toString(), { message: msg.message, entities: msg.entities });
        }
        if (msg._entities) {
            for (const [key, value] of msg._entities.entries()) {
                entitiesMap.set(key, value);
            }
        }
    };

    for (const msg of messages) {
        registerMessage(msg);
    }

    const missingSameChannelReplyIds = [
        ...new Set(
            messages
                .map((msg) => msg.replyTo)
                .filter((replyTo): replyTo is Api.MessageReplyHeader => Boolean(replyTo instanceof Api.MessageReplyHeader && !replyTo.replyToPeerId && !replyTo.replyFrom && !replyTo.quoteText && replyTo.replyToMsgId))
                .map((replyTo) => replyTo.replyToMsgId!)
                .filter((replyId) => !messagesById.has(replyId))
        ),
    ];

    if (missingSameChannelReplyIds.length > 0) {
        try {
            const extraMessages = (await client.getMessages(peer, { ids: missingSameChannelReplyIds })) as TelegramMessageLike[];
            for (const extraMsg of extraMessages) {
                registerMessage(extraMsg);
            }
        } catch {
            // Keep the feed readable if older reply targets cannot be fetched.
        }
    }

    const resolvedPeers = new Map<string, TelegramEntityLike | undefined>();
    const resolvePeerEntity = async (targetPeer?: Api.TypePeer): Promise<TelegramEntityLike | undefined> => {
        if (!targetPeer) {
            return;
        }
        const key = safeGetPeerKey(targetPeer);
        if (key && entitiesMap.has(key)) {
            return entitiesMap.get(key);
        }
        if (key && resolvedPeers.has(key)) {
            return resolvedPeers.get(key);
        }
        try {
            const resolved = await client.getEntity(targetPeer);
            if (key) {
                resolvedPeers.set(key, resolved);
            }
            return resolved;
        } catch {
            if (key) {
                resolvedPeers.set(key, undefined);
            }
            return;
        }
    };

    const externalMessageHtmlCache = new Map<string, string>();
    const resolveReplyQuote = async (replyTo?: Api.TypeMessageReplyHeader): Promise<ReplyQuote> => {
        if (!replyTo) {
            return { html: '', link: '' };
        }
        if (replyTo instanceof Api.MessageReplyStoryHeader) {
            const storyPeer = await resolvePeerEntity(replyTo.peer);
            const storyAuthor = getEntityTitle(storyPeer);
            const storyUsername = getEntityUsername(storyPeer);
            const storyLink = storyUsername ? `https://t.me/${storyUsername.replace(/^@/, '')}/s/${replyTo.storyId}` : '';
            return renderReplyQuote(storyAuthor, storyLink, '[Story]');
        }
        if (!(replyTo instanceof Api.MessageReplyHeader)) {
            return { html: '', link: '' };
        }

        const isExternal = Boolean(replyTo.replyToPeerId || replyTo.replyFrom);
        if (isExternal) {
            const fwdHeader = replyTo.replyFrom instanceof Api.MessageFwdHeader ? replyTo.replyFrom : undefined;
            const externalPeer = replyTo.replyToPeerId ?? fwdHeader?.fromId;
            const externalEntity = await resolvePeerEntity(externalPeer);
            const replyAuthor = getEntityTitle(externalEntity) || fwdHeader?.fromName || '';
            const externalUsername = getEntityUsername(externalEntity);
            const externalMsgId = replyTo.replyToMsgId ?? fwdHeader?.channelPost;
            const replyLink = externalUsername && externalMsgId ? getTelegramMessageLink(externalUsername, externalMsgId) : '';

            let bodyHtml = replyTo.quoteText ? formatMessageHtml(replyTo.quoteText, replyTo.quoteEntities) : '';
            if (!bodyHtml && externalEntity && !(externalEntity instanceof Api.ChannelForbidden || externalEntity instanceof Api.ChatForbidden) && externalMsgId) {
                const cacheKey = `${safeGetPeerKey(externalPeer!) ?? externalUsername ?? 'peer'}:${externalMsgId}`;
                if (!externalMessageHtmlCache.has(cacheKey)) {
                    const cachedHtml = await cache.tryGet<string>(`telegram:replyHtml:${cacheKey}`, async () => {
                        try {
                            const fetched = (await client.getMessages(externalEntity, { ids: [externalMsgId] })) as TelegramMessageLike[];
                            const extMsg = fetched?.[0];
                            if (extMsg?.message) {
                                return formatMessageHtml(extMsg.message, extMsg.entities);
                            }
                            if (extMsg?.media) {
                                return summarizeReplyMedia(extMsg.media);
                            }
                        } catch {
                            // Ignore inaccessible external messages and fall back to replyMedia.
                        }
                        return '';
                    });
                    externalMessageHtmlCache.set(cacheKey, cachedHtml ?? '');
                }
                bodyHtml = externalMessageHtmlCache.get(cacheKey) ?? '';
            }
            if (!bodyHtml && replyTo.replyMedia) {
                bodyHtml = summarizeReplyMedia(replyTo.replyMedia);
            }
            return renderReplyQuote(replyAuthor, replyLink, bodyHtml);
        }

        const replyMsgId = replyTo.replyToMsgId;
        const targetMsg = replyMsgId ? messagesById.get(replyMsgId) : undefined;
        const replyAuthor = getEntityTitle(targetMsg?.sender ?? entity);
        const replyLink = replyMsgId ? getTelegramMessageLink(username!, replyMsgId) : '';

        let bodyHtml = '';
        if (replyTo.quoteText) {
            bodyHtml = formatMessageHtml(replyTo.quoteText, replyTo.quoteEntities);
        } else if (targetMsg?.message) {
            bodyHtml = formatMessageHtml(targetMsg.message, targetMsg.entities);
        } else if (targetMsg?.groupedId) {
            const groupedCaption = groupedCaptionById.get(targetMsg.groupedId.toString());
            if (groupedCaption) {
                bodyHtml = formatMessageHtml(groupedCaption.message, groupedCaption.entities);
            }
        }
        if (!bodyHtml) {
            bodyHtml = summarizeReplyMedia(targetMsg?.media ?? replyTo.replyMedia);
        }
        return renderReplyQuote(replyAuthor, replyLink, bodyHtml);
    };

    const item: DataItem[] = [];
    for (const [index, message] of messages.entries()) {
        if (message.replyTo) {
            groupReplyTo = message.replyTo;
        }
        const parts: string[] = [];
        const media = await unwrapMedia(message.media, message.peerId);
        if (message.media instanceof Api.MessageMediaStory && media) {
            // if successfully loaded the story
            const storyFrom = await client.getEntity(message.media.peer);
            parts.push(`<p>Story From: ${getDisplayName(storyFrom)}</p>`);
        }
        if (media) {
            if (media instanceof Api.MessageMediaPoll) {
                parts.push(await getPollResults(client, message, media));
            } else if (media instanceof Api.MessageMediaWebPage) {
                const src = getMessageMediaUrl(ctx, username!, message.id);
                const preview = renderWebPagePreview(src, media);
                if (preview) {
                    linkPreviews.unshift(preview);
                }
            } else {
                const src = getMessageMediaUrl(ctx, username!, message.id);
                parts.push(getMediaLink(src, media));
            }
        }
        if (message.replyMarkup instanceof Api.ReplyInlineMarkup) {
            for (const buttonRow of message.replyMarkup.rows) {
                for (const button of buttonRow.buttons) {
                    if (button.type instanceof Api.InlineButtonTypeUrl) {
                        parts.push(`<div><a href="${button.type.url}" target="_blank">${button.text}</a></div>`);
                    }
                }
            }
        }
        attachments.unshift(...parts);
        // any message of an album may have a caption; messages come newest first, so this keeps album order and the earliest caption sets the title
        if (message.message) {
            captions.unshift(`<p>${HTMLParser.unparse(message.message, message.entities).replaceAll('\n', '<br/>')}</p>`);
            titleText = message.text;
        }
        if (message.groupedId && messages[index + 1]?.groupedId?.eq(message.groupedId)) {
            continue;
        }
        if (message.fwdFrom) {
            const fwdFrom = message.forward?.chat ?? message.forward?.sender;
            const fwdFromName = fwdFrom ? getDisplayName(fwdFrom) : message.fwdFrom.fromName;
            if (fwdFromName) {
                attachments.unshift(`<p>Forwarded From: ${fwdFromName}</p>`);
            }
        }
        const activeReplyTo = message.replyTo ?? groupReplyTo;
        groupReplyTo = undefined;
        const replyQuote = await resolveReplyQuote(activeReplyTo);

        let description = replyQuote.html + attachments.join('<br/>\n');
        attachments = []; // emitting these, buffer other ones

        // some senders repeat the same caption on every message of an album
        description += [...new Set(captions)].join('');
        captions = [];

        description += [...new Set(linkPreviews)].join('');
        linkPreviews = [];

        const pubDate = message.date === undefined ? undefined : parseDate(message.date * 1000);
        const title = titleText.split('\n', 1)[0] || (pubDate ? toRFC822(pubDate) : '');
        titleText = '';
        const link = getTelegramMessageLink(username!, message.id);
        item.push({
            title,
            description,
            pubDate,
            link,
            guid: link,
            author: getDisplayName(message.sender ?? entity),
            ...(replyQuote.link && {
                _extra: {
                    links: [
                        {
                            type: 'reply',
                            url: replyQuote.link,
                        },
                    ],
                },
            }),
        });
    }

    return {
        title: getDisplayName(entity),
        link: `https://t.me/${username}`,
        item,
        allowEmpty: ctx.req.param('id') === 'allow_empty',
        description: `@${username} on Telegram`,
    };
}
