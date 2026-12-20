import { describe, expect, it } from 'vitest';

import api from '@/api';
import { getRadarRules } from '@/api/radar/rules/utils';
import { matchRadar } from '@/magpie/radar';

describe('api/radar/rules/one', () => {
    it('returns radar rules for a known domain', async () => {
        const rules = await getRadarRules();
        const domain = Object.keys(rules)[0];
        expect(domain).toBeDefined();

        const response = await api.request(`/radar/rules/${domain}`);
        expect(response.status).toBe(200);
        const data = await response.json();
        expect(data).toEqual(rules[domain]);
    });

    it('returns an empty body for an unknown domain', async () => {
        const response = await api.request('/radar/rules/unknown.invalid');
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(text).toBe('');
    });
});

describe('api/radar/rules/docs', () => {
    it('links docs to the route namespace page', async () => {
        const rules = await getRadarRules();
        expect(rules['github.com']['.'][0].docs).toBe('https://docs.rsshub.app/routes/github');
    });
});

describe('api/radar/rules/substack', () => {
    it('exposes route-recognizer-compatible Substack @handle radar rules', async () => {
        const response = await api.request('/radar/rules/substack.com');
        expect(response.status).toBe(200);

        const substackRules = await response.json();
        const rootRules = substackRules['.'];
        expect(rootRules).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    source: ['/:user', '/:user/posts'],
                    target: '/substack/subscribe/:user',
                }),
                expect.objectContaining({
                    source: ['/:user', '/:user/notes', '/:user/note/:noteId'],
                    target: '/substack/notes/:user',
                }),
            ])
        );

        expect(matchRadar(new URL('https://substack.com/@1234475826'), rootRules).map((m) => m.path)).toEqual(expect.arrayContaining(['/substack/subscribe/@1234475826', '/substack/notes/@1234475826']));
        expect(matchRadar(new URL('https://substack.com/@1234475826/posts'), rootRules).map((m) => m.path)).toEqual(['/substack/subscribe/@1234475826']);
        expect(matchRadar(new URL('https://substack.com/@1234475826/notes'), rootRules).map((m) => m.path)).toEqual(['/substack/notes/@1234475826']);
        expect(matchRadar(new URL('https://substack.com/@1234475826/note/c-204619822'), rootRules).map((m) => m.path)).toEqual(['/substack/notes/@1234475826']);
    });
});
