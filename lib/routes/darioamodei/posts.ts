import { load } from 'cheerio';
import type { Context } from 'hono';
import pMap from 'p-map';

import type { Data, DataItem, Route } from '@/types';
import { ViewType } from '@/types';
import cache from '@/utils/cache';
import ofetch from '@/utils/ofetch';
import { getRouteLimit } from '@/utils/route-limit';
import { parseDate } from '@/utils/time';

const baseUrl = 'https://darioamodei.com';

export const route: Route = {
    path: '/posts',
    categories: ['blog'],
    view: ViewType.Articles,
    example: '/darioamodei/posts',
    parameters: {},
    features: {
        requireConfig: false,
        requirePuppeteer: false,
        antiCrawler: false,
        supportBT: false,
        supportPodcast: false,
        supportScihub: false,
        supportRadar: true,
    },
    radar: [
        {
            source: ['darioamodei.com/', 'darioamodei.com/essay/:slug', 'darioamodei.com/post/:slug'],
            target: '/posts',
        },
    ],
    name: 'Essays & Posts',
    maintainers: ['vizmoe'],
    handler,
    url: 'darioamodei.com',
    description: 'Full-text essays and short posts from darioamodei.com, including footnotes.',
};

function parseArticleHtml(html: string, articleUrl: string) {
    const $ = load(html);
    const article = $('article > div').first();
    const container = article.length ? article : $('article').first();

    if (!container.length || !container.find('#main-content').text().trim()) {
        throw new Error(`Article content is missing at ${articleUrl}; the site layout may have changed.`);
    }

    const published = container.find('time[datetime]').first().attr('datetime');
    const image = $('meta[property="og:image"]').attr('content');

    // Drop duplicate title/date chrome, hover-only footnote popovers, and page footer controls
    container.find('h1, p:has(time), [class*="__tooltip"][aria-hidden="true"], [class*="__backToTop"], footer, nav, script, style').remove();

    container.find('a[href]').each((_, el) => {
        const $el = $(el);
        const href = $el.attr('href');
        if (!href || href.startsWith('#') || href.startsWith('http://') || href.startsWith('https://') || href.startsWith('mailto:') || href.startsWith('tel:')) {
            return;
        }
        $el.attr('href', new URL(href, articleUrl).href);
    });

    container.find('img[src]').each((_, el) => {
        const $img = $(el);
        const src = $img.attr('src');
        if (!src) {
            return;
        }
        const resolved = new URL(src, articleUrl);
        if (resolved.pathname === '/_next/image') {
            const upstreamUrl = resolved.searchParams.get('url');
            if (upstreamUrl) {
                $img.attr('src', new URL(upstreamUrl, articleUrl).href).removeAttr('srcset sizes data-nimg');
                return;
            }
        }
        if (!src.startsWith('http://') && !src.startsWith('https://') && !src.startsWith('data:')) {
            $img.attr('src', resolved.href);
        }
    });

    return {
        description: container.html() ?? undefined,
        pubDate: published ? parseDate(published) : undefined,
        image,
    };
}

async function handler(ctx: Context): Promise<Data> {
    const html = await ofetch<string>(`${baseUrl}/`);
    const $ = load(html);
    // Keep at least a 20-entry pool so cross-section chronological sorting precedes common `limit` slicing
    const poolLimit = Math.max(getRouteLimit(ctx, 20), 20);

    const seen = new Set<string>();
    const list = $('a[href^="/essay/"], a[href^="/post/"]')
        .toArray()
        .flatMap((element): DataItem[] => {
            const $link = $(element);
            const href = $link.attr('href');
            const title = $link.text();
            if (!href || !title) {
                return [];
            }

            const link = new URL(href, baseUrl).href;
            if (seen.has(link)) {
                return [];
            }
            seen.add(link);

            const section = $link.closest('section').find('h1, h2, h3').first().text().trim();

            return [
                {
                    title,
                    link,
                    author: 'Dario Amodei',
                    ...(section && { category: [section] }),
                },
            ];
        })
        .slice(0, poolLimit);

    const item = await pMap(
        list,
        (entry) =>
            cache.tryGet(entry.link!, async () => {
                const detailHtml = await ofetch<string>(entry.link!);
                const detail = parseArticleHtml(detailHtml, entry.link!);
                return {
                    ...entry,
                    ...detail,
                } satisfies DataItem;
            }),
        { concurrency: 5 }
    );

    return {
        title: $('title').text() || 'Dario Amodei',
        description: $('meta[name="description"]').attr('content'),
        link: `${baseUrl}/`,
        language: 'en',
        author: 'Dario Amodei',
        image: $('meta[property="og:image"]').attr('content'),
        item,
    };
}
